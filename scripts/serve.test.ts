import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCollectionClient } from "../apps/collect/src/workbench/client.ts";
import { createMemoryBunD1 } from "../packages/db/src/bun-d1.ts";
import workerApp from "../packages/worker/src/index.ts";
import {
	buildChildEnv,
	createLoopbackTransport,
	loadLocalWorkerEnv,
	parseDevVars,
	startLocalServer,
} from "./serve.ts";

describe("scripts/serve LoopbackTransport & local Bun runtime", () => {
	test("LoopbackTransport injects loopback Host and completes full collector lifecycle", async () => {
		const mem = createMemoryBunD1();
		const env = loadLocalWorkerEnv({
			db: mem.db,
			mode: "test",
			processEnv: {},
		});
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

	test("startLocalServer serves API, static assets, SPA fallback, 404 on missing assets, and SSE", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-serve-test-"));
		const assetsDir = path.join(dir, "dist");
		const dbPath = path.join(dir, "app.sqlite");
		const runningAssets = path.join(assetsDir, "assets");
		await Bun.write(path.join(assetsDir, "index.html"), "<html>ok</html>");
		await Bun.write(path.join(runningAssets, "main-abc.js"), "console.log(1)");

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
