import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCollectionClient } from "../apps/collect/src/workbench/client.ts";
import { createMemoryBunD1 } from "../packages/db/src/bun-d1.ts";
import workerApp from "../packages/worker/src/index.ts";
import {
	buildChildEnv,
	createLoopbackTransport,
	createSseBroker,
	DEFAULT_LOCAL_DB_PATH,
	loadLocalWorkerEnv,
	parseCliArgs,
	parseDevVars,
	serveStaticAsset,
	startDevRebuildWatcher,
	startLocalServer,
	TEST_AI_ENCRYPTION_KEY,
	validateListenHost,
} from "./serve.ts";

describe("scripts/serve LoopbackTransport & local Bun runtime", () => {
	test("LoopbackTransport injects loopback Host and completes full collector lifecycle", async () => {
		const mem = createMemoryBunD1();
		const env = loadLocalWorkerEnv({
			db: mem.db,
			mode: "test",
			processEnv: { SIGNOFF_AI_ENCRYPTION_KEY: "should-be-ignored" },
		});
		expect(env.SIGNOFF_AI_ENCRYPTION_KEY).toBe(TEST_AI_ENCRYPTION_KEY);
		const origin = "http://127.0.0.1:7042";
		const transport = createLoopbackTransport(workerApp, env, origin);
		const api = createCollectionClient({
			apiBase: origin,
			fetchImpl: transport,
		});
		try {
			await expect(
				transport("https://signoff-ingest.hexly.ai/api/collector/claim"),
			).rejects.toThrow("refused non-local target origin");

			await api.heartbeat("ready", "ok");
			await api.schedule("list", "discover");
			const emptyClaim = await api.claim("details", undefined, "checks");
			expect(emptyClaim).toBeNull();

			const project = await api.createProject({
				provider: "ado",
				name: "Core",
				organization: "demo-org",
				projectKey: "Core",
				repositories: ["api"],
				description: "",
				owner: "alice",
				enabled: true,
			});
			await api.enqueue(project);

			const claim = await api.claim("list", undefined, "discover");
			expect(claim).not.toBeNull();
			const repo = { id: "repo-1", name: "api", defaultBranch: "main" };
			await api.repositories(claim!, [repo]);
			await api.upload(claim!, []);
			await api.publish(claim!, repo.id, "complete", 0, "ok");
			await api.complete(claim!);

			const avatars = await api.claimAvatars();
			expect(Array.isArray(avatars)).toBe(true);

			await api.tickAi();
		} finally {
			mem.close();
		}
	});

	test("validates loopback listen host, CLI args, and --test mode isolation without opening listeners", async () => {
		expect(() => validateListenHost("0.0.0.0")).toThrow(/loopback host/);
		expect(() => validateListenHost("example.com")).toThrow(/loopback host/);
		expect(validateListenHost("127.0.0.1")).toBe("127.0.0.1");
		expect(validateListenHost("::1")).toBe("::1");
		expect(validateListenHost("localhost")).toBe("localhost");

		expect(() => parseCliArgs(["--host"])).toThrow(/requires a value/);
		expect(() => parseCliArgs(["--port", "abc"])).toThrow(/Invalid --port/);
		expect(() => parseCliArgs(["--db", "--dev"])).toThrow(/requires a value/);

		await expect(
			startLocalServer({
				mode: "prod",
				hostname: "0.0.0.0",
				port: 0,
				dbPath: ":memory:",
			}),
		).rejects.toThrow(/loopback host/);

		await expect(
			startLocalServer({
				mode: "test",
				port: 0,
				dbPath: DEFAULT_LOCAL_DB_PATH,
			}),
		).rejects.toThrow(/daily local database/);

		const customDaily = path.join(tmpdir(), "signoff-custom-daily.sqlite");
		await expect(
			startLocalServer({
				mode: "test",
				port: 0,
				dbPath: customDaily,
				processEnv: { SIGNOFF_LOCAL_DB_PATH: customDaily },
			}),
		).rejects.toThrow(/daily local database/);

		// --test without --db defaults to genuine :memory: handle (no on-disk file created).
		const memServer = await startLocalServer({
			mode: "test",
			port: 0,
		});
		try {
			const res = await fetch(`${memServer.origin}/api/live`);
			expect(res.status).toBe(200);
		} finally {
			await memServer.stop();
		}
	});

	test("buildChildEnv strips server secrets and loadLocalWorkerEnv honors .dev.vars", () => {
		const clean = buildChildEnv({
			PATH: "/usr/bin",
			SIGNOFF_AI_ENCRYPTION_KEY: "secret-key",
			CF_ACCESS_CLIENT_SECRET: "cf-secret",
		});
		expect(clean.PATH).toBe("/usr/bin");
		expect(clean.SIGNOFF_AI_ENCRYPTION_KEY).toBeUndefined();
		expect(clean.CF_ACCESS_CLIENT_SECRET).toBeUndefined();

		expect(parseDevVars('# comment\nFOO="bar"\nBAZ=qux\n')).toEqual({
			FOO: "bar",
			BAZ: "qux",
		});
	});

	test("startLocalServer serves API, static files, SPA fallback, 404 on directories/dotfiles/missing assets, and SSE", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-serve-test-"));
		const assetsDir = path.join(dir, "dist");
		const dbPath = path.join(dir, "app.sqlite");
		const runningAssets = path.join(assetsDir, "assets");
		mkdirSync(path.join(assetsDir, "learn"), { recursive: true });
		await Bun.write(path.join(assetsDir, "index.html"), "<html>ok</html>");
		await Bun.write(path.join(runningAssets, "main-abc.js"), "console.log(1)");
		await Bun.write(path.join(assetsDir, ".signoff-web-dist"), "{}");

		// Directories and hidden files must return 404 for both GET and HEAD.
		for (const method of ["GET", "HEAD"] as const) {
			for (const p of ["/assets", "/learn", "/.signoff-web-dist"]) {
				const res = serveStaticAsset(
					new Request(`http://127.0.0.1:7042${p}`, { method }),
					assetsDir,
				);
				expect(res?.status).toBe(404);
			}
		}

		const server = await startLocalServer({
			mode: "dev",
			hostname: "127.0.0.1",
			port: 0,
			dbPath,
			assetsDir,
			collector: false,
		});
		try {
			const live = await fetch(`${server.origin}/api/live`);
			expect(live.status).toBe(200);
			const body = (await live.json()) as { ok: boolean; service: string };
			expect(body.ok).toBe(true);
			expect(body.service).toBe("signoff");

			const js = await fetch(`${server.origin}/assets/main-abc.js`);
			expect(js.status).toBe(200);
			expect(js.headers.get("cache-control")).toContain("immutable");

			const missingJs = await fetch(`${server.origin}/assets/missing.js`);
			expect(missingJs.status).toBe(404);

			const dirRes = await fetch(`${server.origin}/assets`);
			expect(dirRes.status).toBe(404);

			const missingApi = await fetch(`${server.origin}/api/does-not-exist`);
			expect(missingApi.status).toBe(404);

			const spa = await fetch(`${server.origin}/prs/123`);
			expect(spa.status).toBe(200);
			expect(await spa.text()).toBe("<html>ok</html>");

			const ac = new AbortController();
			const sseRes = await fetch(`${server.origin}/__dev/reload`, {
				signal: ac.signal,
			});
			expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
			const reader = sseRes.body!.getReader();
			const first = await reader.read();
			expect(new TextDecoder().decode(first.value)).toContain(": connected");
			ac.abort();
		} finally {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("graceful stop drains in-flight DB handler (>2s), shares stop promise, and terminates active DEV build", async () => {
		let handlerStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			handlerStarted = resolve;
		});
		let dbWorkedAfterDelay = false;

		const slowServer = await startLocalServer({
			mode: "test",
			port: 0,
			dbPath: ":memory:",
			app: {
				async fetch(_req, env) {
					handlerStarted();
					await Bun.sleep(2200);
					// Must still be able to query D1 cleanly because stop() waits for in-flight work before closing SQLite.
					const row = await env.DB.prepare("SELECT 42 AS n").first<{
						n: number;
					}>();
					dbWorkedAfterDelay = row?.n === 42;
					return new Response("drained");
				},
			},
		});

		const reqPromise = fetch(`${slowServer.origin}/api/slow`);
		await startedPromise;
		// Repeated stop() calls share the same draining promise.
		const stopA = slowServer.stop();
		const stopB = slowServer.stop();
		expect(stopA).toBe(stopB);
		const res = await reqPromise;
		await stopA;
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("drained");
		expect(dbWorkedAfterDelay).toBe(true);

		// Stopping DEV watcher kills and awaits any active child build process.
		const ac = new AbortController();
		const sse = createSseBroker();
		let childExited = false;
		const watcher = startDevRebuildWatcher(
			path.join(tmpdir(), "signoff-unused-assets"),
			sse,
			ac.signal,
			() => {
				const proc = Bun.spawn(["sleep", "30"], {
					stdout: "ignore",
					stderr: "ignore",
				});
				void proc.exited.then(() => {
					childExited = true;
				});
				return proc;
			},
		);
		const buildPromise = watcher.triggerBuild();
		await Bun.sleep(50);
		ac.abort();
		await watcher.stop();
		await buildPromise;
		sse.closeAll();
		expect(childExited).toBe(true);
	});

	test("throwing request handler causes zero unhandledRejection events and server still stops cleanly", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		const srv = await startLocalServer({
			mode: "test",
			port: 0,
			dbPath: ":memory:",
			app: {
				async fetch(req) {
					if (new URL(req.url).pathname === "/api/boom") {
						throw new Error("boom handler");
					}
					return new Response("ok");
				},
			},
		});
		try {
			const boom = await fetch(`${srv.origin}/api/boom`);
			expect(boom.status).toBe(500);
			const ok = await fetch(`${srv.origin}/api/ok`);
			expect(ok.status).toBe(200);
			await Bun.sleep(50);
			expect(unhandled).toEqual([]);
		} finally {
			await srv.stop();
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("stop cancels a suspended embedded collector az subprocess and drains without hanging", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-collector-stop-"));
		const dbPath = path.join(dir, "app.sqlite");
		let execStarted!: () => void;
		const execStartedPromise = new Promise<void>((resolve) => {
			execStarted = resolve;
		});
		let execAborted = false;

		const srv = await startLocalServer({
			mode: "prod",
			port: 0,
			dbPath,
			allowFresh: true,
			collector: true,
			collectorFetch: async (input) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.toString()
							: input.url;
				if (url === "https://dev.azure.com/org/_apis/connectionData") {
					return new Response("", {
						status: 200,
						headers: {
							"x-vss-resourcetenant": "11111111-1111-4111-8111-111111111111",
						},
					});
				}
				throw new Error(`Unexpected external fetch in unit test: ${url}`);
			},
			collectorExec: (_cmd, _args, execOpts) =>
				new Promise((_resolve, reject) => {
					execStarted();
					const onAbort = () => {
						execAborted = true;
						const err = new Error("Command aborted");
						err.name = "AbortError";
						reject(err);
					};
					if (execOpts?.signal?.aborted) {
						onAbort();
						return;
					}
					execOpts?.signal?.addEventListener("abort", onAbort, { once: true });
				}),
		});

		try {
			const api = createCollectionClient({ apiBase: srv.origin });
			const proj = await api.createProject({
				provider: "ado",
				name: "Drain",
				organization: "org",
				projectKey: "Drain",
				repositories: ["api"],
				description: "",
				owner: "alice",
				enabled: true,
			});
			await api.enqueue(proj);

			await Promise.race([
				execStartedPromise,
				Bun.sleep(5000).then(() => {
					throw new Error("Collector did not invoke az exec within 5s");
				}),
			]);

			const t0 = performance.now();
			await srv.stop();
			expect(execAborted).toBe(true);
			expect(performance.now() - t0).toBeLessThan(3000);
		} finally {
			await srv.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("loadLocalWorkerEnv reads .dev.vars key before process env", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-devvars-"));
		const devVarsPath = path.join(dir, ".dev.vars");
		const mem = createMemoryBunD1();
		try {
			writeFileSync(devVarsPath, 'SIGNOFF_AI_ENCRYPTION_KEY="from-dev-vars"\n');
			const env = loadLocalWorkerEnv({
				db: mem.db,
				mode: "prod",
				devVarsPath,
				processEnv: { SIGNOFF_AI_ENCRYPTION_KEY: "from-proc" },
			});
			expect(env.SIGNOFF_AI_ENCRYPTION_KEY).toBe("from-dev-vars");
			expect(env.SIGNOFF_LOCAL_TRUST).toBe("1");
		} finally {
			mem.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
