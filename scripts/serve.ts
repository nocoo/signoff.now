import { existsSync, readFileSync, statSync, watch } from "node:fs";
import path from "node:path";
import { createAdoClient } from "../apps/collect/src/ado/client.ts";
import { defaultExec, type ExecFn } from "../apps/collect/src/ado/exec.ts";
import { createRuntimeLogger } from "../apps/collect/src/runtime-log.ts";
import { createCollectionClient } from "../apps/collect/src/workbench/client.ts";
import { measuredAdoFetch } from "../apps/collect/src/workbench/network.ts";
import { watchCollections } from "../apps/collect/src/workbench/run.ts";
import { assertSafeOutDir } from "../apps/web/build.ts";
import workerApp from "../packages/worker/src/index.ts";
import type { Bindings } from "../packages/worker/src/types.ts";
import { DEFAULT_LOCAL_DB_PATH, openLocalDbForWrite } from "./local-db.ts";

const rootDir = path.resolve(import.meta.dir, "..");
export { DEFAULT_LOCAL_DB_PATH };
export const DEFAULT_ASSETS_DIR = path.join(rootDir, "apps/web/dist");
export const DEFAULT_DEV_VARS_PATH = path.join(
	rootDir,
	"packages/worker/.dev.vars",
);
export const TEST_AI_ENCRYPTION_KEY = btoa("e".repeat(32));

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const ALLOWED_LISTEN_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const NO_SPA_FALLBACK_EXTENSIONS = new Set([
	".js",
	".mjs",
	".cjs",
	".css",
	".map",
	".json",
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".svg",
	".ico",
	".woff",
	".woff2",
	".ttf",
	".wasm",
	".txt",
	".xml",
	".html",
]);

export function validateListenHost(hostname: string): string {
	const trimmed = hostname.trim();
	if (!ALLOWED_LISTEN_HOSTS.has(trimmed)) {
		throw new Error(
			`Local SignOff server must bind to a loopback host (127.0.0.1, ::1, or localhost), got: ${hostname}`,
		);
	}
	return trimmed;
}

export function parseDevVars(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (key) out[key] = value;
	}
	return out;
}

export function readDevVarsFile(
	devVarsPath = DEFAULT_DEV_VARS_PATH,
): Record<string, string> {
	if (!existsSync(devVarsPath)) return {};
	return parseDevVars(readFileSync(devVarsPath, "utf8"));
}

export function loadLocalWorkerEnv(opts: {
	db: D1Database;
	mode: "prod" | "dev" | "test";
	devVarsPath?: string;
	processEnv?: NodeJS.ProcessEnv;
}): Bindings {
	if (opts.mode === "test") {
		return {
			DB: opts.db,
			SIGNOFF_LOCAL_TRUST: "1",
			SIGNOFF_DEMO_MODE: "1",
			SIGNOFF_AI_ENCRYPTION_KEY: TEST_AI_ENCRYPTION_KEY,
		};
	}
	const procEnv = opts.processEnv ?? process.env;
	const devVars = readDevVarsFile(opts.devVarsPath);
	const aiKey =
		devVars.SIGNOFF_AI_ENCRYPTION_KEY ?? procEnv.SIGNOFF_AI_ENCRYPTION_KEY;
	return {
		DB: opts.db,
		SIGNOFF_LOCAL_TRUST: "1",
		SIGNOFF_DEMO_MODE: "1",
		...(aiKey ? { SIGNOFF_AI_ENCRYPTION_KEY: aiKey } : {}),
	};
}

export function buildChildEnv(
	sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const allowed = [
		"PATH",
		"HOME",
		"TMPDIR",
		"USER",
		"LANG",
		"LC_ALL",
		"TERM",
		"BUN_INSTALL",
		"NO_COLOR",
	];
	const clean: Record<string, string> = {};
	for (const key of allowed) {
		const value = sourceEnv[key];
		if (value !== undefined) clean[key] = value;
	}
	return clean;
}

export function validateLoopbackOrigin(origin: string): URL {
	const url = new URL(origin);
	if (
		!["http:", "https:"].includes(url.protocol) ||
		!LOOPBACK_HOSTS.has(url.hostname) ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	) {
		throw new Error(
			`LoopbackTransport requires a bare loopback origin, got: ${origin}`,
		);
	}
	return url;
}

/**
 * In-process fetch transport for the embedded local collector only.
 * Synthesizes the loopback `Host` header that Hono's `hasLocalTrust()` requires
 * and refuses any non-loopback target so remote connectors can never route here.
 */
export function createLoopbackTransport(
	app: { fetch: (req: Request, env: Bindings) => Response | Promise<Response> },
	env: Bindings,
	origin: string,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
	const allowed = validateLoopbackOrigin(origin);
	return async (input, init) => {
		const rawUrl =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		const target = new URL(rawUrl);
		if (target.origin !== allowed.origin) {
			throw new Error(
				`LoopbackTransport refused non-local target origin: ${target.origin}`,
			);
		}
		const baseReq = input instanceof Request ? input : undefined;
		const headers = new Headers(baseReq?.headers);
		if (init?.headers) {
			if (init.headers instanceof Headers) {
				init.headers.forEach((value, key) => {
					headers.set(key, value);
				});
			} else if (Array.isArray(init.headers)) {
				for (const [key, value] of init.headers) {
					if (key !== undefined && value !== undefined) {
						headers.set(key, value);
					}
				}
			} else {
				for (const [key, value] of Object.entries(init.headers)) {
					if (value !== undefined) headers.set(key, String(value));
				}
			}
		}
		headers.set("host", allowed.host);
		const req = new Request(target.toString(), {
			method: init?.method ?? baseReq?.method ?? "GET",
			headers,
			body: init?.body ?? (baseReq ? baseReq.body : undefined),
			signal: init?.signal ?? baseReq?.signal,
		});
		return await app.fetch(req, env);
	};
}

function hasHiddenSegment(relPath: string): boolean {
	return relPath
		.split("/")
		.some((seg) => seg.length > 0 && seg.startsWith("."));
}

export function serveStaticAsset(
	req: Request,
	assetsDir: string,
): Response | null {
	if (req.method !== "GET" && req.method !== "HEAD") return null;
	const url = new URL(req.url);
	let pathname: string;
	try {
		pathname = decodeURIComponent(url.pathname);
	} catch {
		return new Response("Bad Request", { status: 400 });
	}
	if (pathname.startsWith("/api/") || pathname === "/api") return null;

	const resolvedRoot = path.resolve(assetsDir);
	const relPath =
		pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
	if (hasHiddenSegment(relPath)) {
		return new Response("Not Found", { status: 404 });
	}
	const candidate = path.resolve(resolvedRoot, relPath);
	if (
		candidate !== resolvedRoot &&
		!candidate.startsWith(`${resolvedRoot}${path.sep}`)
	) {
		return new Response("Not Found", { status: 404 });
	}

	const candidateStat = statSync(candidate, { throwIfNoEntry: false });
	if (candidateStat?.isFile() && !relPath.endsWith("/")) {
		const file = Bun.file(candidate);
		const isHashedAsset = pathname.startsWith("/assets/");
		return new Response(req.method === "HEAD" ? null : file, {
			headers: {
				"Content-Type": file.type || "application/octet-stream",
				"Cache-Control": isHashedAsset
					? "public, max-age=31536000, immutable"
					: "no-cache",
			},
		});
	}

	const ext = path.extname(pathname).toLowerCase();
	if (
		pathname === "/assets" ||
		pathname.startsWith("/assets/") ||
		candidateStat?.isDirectory() ||
		(ext && NO_SPA_FALLBACK_EXTENSIONS.has(ext))
	) {
		return new Response("Not Found", { status: 404 });
	}

	const indexPath = path.join(resolvedRoot, "index.html");
	const indexStat = statSync(indexPath, { throwIfNoEntry: false });
	if (!indexStat?.isFile()) {
		return new Response("Frontend assets not built. Run: bun run build:web", {
			status: 503,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	}
	const indexFile = Bun.file(indexPath);
	return new Response(req.method === "HEAD" ? null : indexFile, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-cache",
		},
	});
}

type SseBroker = {
	response: () => Response;
	broadcast: (event: string, data: string) => void;
	closeAll: () => void;
};

export function createSseBroker(): SseBroker {
	const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const encoder = new TextEncoder();

	const send = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		chunk: string,
	) => {
		try {
			controller.enqueue(encoder.encode(chunk));
		} catch {
			clients.delete(controller);
		}
	};

	const pingTimer = setInterval(() => {
		for (const client of clients) send(client, ": ping\n\n");
	}, 25_000);
	pingTimer.unref?.();

	return {
		response() {
			let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					ctrl = controller;
					clients.add(controller);
					send(controller, ": connected\n\n");
				},
				cancel() {
					if (ctrl) clients.delete(ctrl);
				},
			});
			return new Response(stream, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
				},
			});
		},
		broadcast(event, data) {
			const payload = `event: ${event}\ndata: ${data}\n\n`;
			for (const client of clients) send(client, payload);
		},
		closeAll() {
			clearInterval(pingTimer);
			for (const client of clients) {
				try {
					client.close();
				} catch {
					/* Stream already closed. */
				}
			}
			clients.clear();
		},
	};
}

type DevWatcherHandle = {
	stop: () => Promise<void>;
	triggerBuild: () => Promise<void>;
};

export function startDevRebuildWatcher(
	assetsDir: string,
	sse: SseBroker,
	signal: AbortSignal,
	spawnBuild?: () => Bun.Subprocess,
): DevWatcherHandle {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let pending = false;
	let activeProc: Bun.Subprocess | null = null;
	let activeBuildPromise: Promise<void> | null = null;

	const runBuild = async () => {
		if (signal.aborted) return;
		if (running) {
			pending = true;
			return;
		}
		running = true;
		const work = (async () => {
			try {
				const proc = spawnBuild
					? spawnBuild()
					: Bun.spawn(
							[
								process.execPath,
								"run",
								path.join(rootDir, "apps/web/build.ts"),
								"--dev",
								"--no-clean",
								"--out-dir",
								assetsDir,
							],
							{
								cwd: rootDir,
								env: buildChildEnv(),
								stdout: "inherit",
								stderr: "inherit",
							},
						);
				activeProc = proc;
				const code = await proc.exited;
				if (code === 0 && !signal.aborted) {
					sse.broadcast("reload", String(Date.now()));
				}
			} finally {
				activeProc = null;
				running = false;
				if (pending && !signal.aborted) {
					pending = false;
					void runBuild();
				}
			}
		})();
		activeBuildPromise = work;
		await work;
		if (activeBuildPromise === work) activeBuildPromise = null;
	};

	const schedule = () => {
		if (signal.aborted) return;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			void runBuild();
		}, 80);
	};

	const watchPaths = [
		path.join(rootDir, "apps/web/src"),
		path.join(rootDir, "apps/web/public"),
		path.join(rootDir, "apps/web/index.html"),
	].filter((p) => existsSync(p));

	const watchers = watchPaths.map((target) =>
		watch(target, { recursive: !target.endsWith(".html") }, () => schedule()),
	);

	return {
		triggerBuild: runBuild,
		async stop() {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			pending = false;
			for (const w of watchers) w.close();
			if (activeProc) {
				try {
					activeProc.kill("SIGTERM");
				} catch {
					/* Child already exited. */
				}
			}
			if (activeBuildPromise) {
				await Promise.allSettled([activeBuildPromise]);
			}
		},
	};
}

export type LocalServerOptions = {
	mode: "prod" | "dev" | "test";
	hostname?: string;
	port?: number;
	dbPath?: string;
	assetsDir?: string;
	collector?: boolean;
	devVarsPath?: string;
	migrate?: boolean;
	allowFresh?: boolean;
	legacySourceDir?: string;
	processEnv?: NodeJS.ProcessEnv;
	collectorExec?: ExecFn;
	collectorFetch?: (
		input: string | URL | Request,
		init?: RequestInit,
	) => Promise<Response>;
	app?: {
		fetch: (req: Request, env: Bindings) => Response | Promise<Response>;
	};
};

export type RunningLocalServer = {
	origin: string;
	port: number;
	stop: () => Promise<void>;
};

export async function startLocalServer(
	opts: LocalServerOptions,
): Promise<RunningLocalServer> {
	const hostname = validateListenHost(opts.hostname ?? "127.0.0.1");
	const port = opts.port ?? 7042;
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`Invalid listen port: ${port}`);
	}
	const assetsDir = path.resolve(opts.assetsDir ?? DEFAULT_ASSETS_DIR);
	const enableCollector = opts.mode !== "test" && Boolean(opts.collector);

	const { handle: d1 } = openLocalDbForWrite({
		dbPath: opts.dbPath,
		mode: opts.mode,
		migrate: opts.migrate ?? true,
		allowFresh: opts.allowFresh,
		legacySourceDir: opts.legacySourceDir,
		processEnv: opts.processEnv,
	});

	const env = loadLocalWorkerEnv({
		db: d1.db,
		mode: opts.mode,
		devVarsPath: opts.devVarsPath,
		processEnv: opts.processEnv,
	});
	const app = opts.app ?? workerApp;

	const shutdown = new AbortController();
	const sse = opts.mode === "dev" ? createSseBroker() : null;
	const inFlight = new Set<Promise<Response>>();
	let stopping = false;

	let server: ReturnType<typeof Bun.serve>;
	try {
		server = Bun.serve({
			hostname,
			port,
			idleTimeout: 60,
			fetch(req) {
				const url = new URL(req.url);
				if (stopping) {
					return new Response("Service shutting down", { status: 503 });
				}
				if (sse && url.pathname === "/__dev/reload") {
					return sse.response();
				}
				const work = (async (): Promise<Response> => {
					try {
						if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
							return await app.fetch(req, env);
						}
						const asset = serveStaticAsset(req, assetsDir);
						if (asset) return asset;
						return await app.fetch(req, env);
					} catch {
						return new Response("Internal Server Error", {
							status: 500,
							headers: { "Content-Type": "text/plain; charset=utf-8" },
						});
					}
				})();
				const tracked = work.finally(() => {
					inFlight.delete(tracked);
				});
				inFlight.add(tracked);
				return tracked;
			},
		});
	} catch (err) {
		d1.close();
		throw err;
	}

	const boundHost = hostname === "::1" ? "[::1]" : hostname;
	const boundPort = server.port ?? port;
	const origin = `http://${boundHost}:${boundPort}`;

	const devWatcher =
		opts.mode === "dev" && sse
			? startDevRebuildWatcher(assetsDir, sse, shutdown.signal)
			: null;

	let collectorDone: Promise<void> | null = null;
	if (enableCollector) {
		const log = createRuntimeLogger();
		const transport = createLoopbackTransport(app, env, origin);
		const api = createCollectionClient({
			apiBase: origin,
			fetchImpl: transport,
		});
		const baseFetch = opts.collectorFetch ?? fetch;
		const abortableFetch = (
			input: string | URL | Request,
			init?: RequestInit,
		): Promise<Response> => {
			const signal = init?.signal
				? AbortSignal.any([init.signal, shutdown.signal])
				: shutdown.signal;
			return baseFetch(input, { ...init, signal });
		};
		let ado: ReturnType<typeof createAdoClient> | undefined;
		collectorDone = watchCollections({
			api,
			makeAdo: () =>
				(ado ??= createAdoClient({
					exec: opts.collectorExec ?? defaultExec,
					fetchFn: measuredAdoFetch(
						abortableFetch,
						api.recordNetwork,
						log.warn,
					),
					signal: shutdown.signal,
				})),
			log,
			signal: shutdown.signal,
		}).catch((error: unknown) => {
			if (!shutdown.signal.aborted) {
				console.error(
					"Embedded collector stopped unexpectedly:",
					error instanceof Error ? error.message : error,
				);
			}
		});
	}

	let stopPromise: Promise<void> | null = null;
	return {
		origin,
		port: boundPort,
		stop() {
			if (stopPromise) return stopPromise;
			stopPromise = (async () => {
				stopping = true;
				shutdown.abort();
				sse?.closeAll();
				await devWatcher?.stop();
				await server.stop(false);
				if (inFlight.size > 0) {
					await Promise.allSettled([...inFlight]);
				}
				if (collectorDone) {
					await collectorDone;
				}
				d1.close();
			})();
			return stopPromise;
		},
	};
}

export function parseCliArgs(argv: string[]): LocalServerOptions {
	const opts: LocalServerOptions = { mode: "prod", collector: false };
	const requireValue = (flag: string, value: string | undefined): string => {
		if (!value || !value.trim() || value.startsWith("-")) {
			throw new Error(`${flag} requires a value`);
		}
		return value;
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dev") opts.mode = "dev";
		else if (arg === "--prod") opts.mode = "prod";
		else if (arg === "--test") {
			opts.mode = "test";
			opts.collector = false;
		} else if (arg === "--collector") opts.collector = true;
		else if (arg === "--no-collector") opts.collector = false;
		else if (arg === "--fresh") opts.allowFresh = true;
		else if (arg === "--host") opts.hostname = requireValue(arg, argv[++i]);
		else if (arg === "--port") {
			const raw = requireValue(arg, argv[++i]);
			const parsed = Number(raw);
			if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
				throw new Error(`Invalid --port value: ${raw}`);
			}
			opts.port = parsed;
		} else if (arg === "--db") opts.dbPath = requireValue(arg, argv[++i]);
		else if (arg === "--assets") opts.assetsDir = requireValue(arg, argv[++i]);
	}
	return opts;
}

if (import.meta.main) {
	const opts = parseCliArgs(process.argv.slice(2));
	validateListenHost(opts.hostname ?? "127.0.0.1");
	if (opts.mode === "dev") {
		const safeAssets = assertSafeOutDir(
			opts.assetsDir ?? DEFAULT_ASSETS_DIR,
			true,
		);
		const proc = Bun.spawnSync(
			[
				process.execPath,
				"run",
				path.join(rootDir, "apps/web/build.ts"),
				"--dev",
				"--clean",
				"--out-dir",
				safeAssets,
			],
			{
				cwd: rootDir,
				env: buildChildEnv(),
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		if (proc.exitCode !== 0) process.exit(proc.exitCode || 1);
	}
	const running = await startLocalServer(opts);
	console.log(
		`SignOff (${opts.mode}${opts.collector ? "+collector" : ""}) listening on ${running.origin} (Caddy: https://signoff.dev.hexly.ai)`,
	);
	const handleSignal = () => {
		void running.stop().finally(() => process.exit(0));
	};
	process.once("SIGINT", handleSignal);
	process.once("SIGTERM", handleSignal);
}
