import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import {
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_D1_DATABASE_ID } from "../packages/worker/cloudflare.config.ts";

// Every run owns its assets, database, ports and child process group.
// No daily .cloudflare state, production credentials or provider network is used.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "packages/worker");
const cfBin = path.join(root, "node_modules/.bin/cf");
const directory = await realpath(
	await mkdtemp(path.join(tmpdir(), "signoff-e2e-")),
);
const runId = crypto.randomUUID();
const marker = path.join(directory, "owner.json");
await writeFile(
	marker,
	JSON.stringify({ runId, uid: process.getuid?.(), directory }),
);
const env: NodeJS.ProcessEnv = {
	...process.env,
	NODE_ENV: "test",
	CI: "1",
};
delete env.CLOUDFLARE_API_TOKEN;
delete env.CLOUDFLARE_API_KEY;
const bun = process.execPath;
const workerLog = path.join(directory, "worker.log");
let worker: ChildProcess | undefined;
let stopped = false;
async function freePort() {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("No test port allocated");
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
	return address.port;
}
async function command(
	args: string[],
	cwd = root,
	extraEnv: Record<string, string> = {},
	executable = bun,
) {
	const child = spawn(executable, args, {
		cwd,
		env: { ...env, ...extraEnv },
		stdio: ["ignore", "inherit", "inherit"],
	});
	const code = await new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (value) => resolve(value ?? 1));
	});
	if (code)
		throw new Error(
			`E2E command failed (${code}): ${args.slice(0, 3).join(" ")}`,
		);
}
async function cleanup() {
	if (stopped) return;
	stopped = true;
	if (worker?.pid) {
		try {
			process.kill(-worker.pid, "SIGTERM");
		} catch {
			/* Already stopped. */
		}
		await Promise.race([
			new Promise((resolve) => worker?.once("exit", resolve)),
			Bun.sleep(1000),
		]);
		try {
			process.kill(-worker.pid, "SIGKILL");
		} catch {
			/* Process group exited. */
		}
	}
	await mkdir(path.join(root, "test-results"), { recursive: true });
	try {
		await copyFile(workerLog, path.join(root, "test-results/e2e-worker.log"));
	} catch {
		/* Failed before startup. */
	}
	const ownership = JSON.parse(await readFile(marker, "utf8"));
	if (
		ownership.runId !== runId ||
		ownership.directory !== directory ||
		ownership.uid !== process.getuid?.() ||
		(await stat(directory)).uid !== process.getuid?.()
	)
		throw new Error("Refusing to remove unowned E2E state");
	await rm(directory, { recursive: true });
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		void cleanup().finally(() => process.exit(130));
	});

try {
	const port = await freePort();
	const base = `http://127.0.0.1:${port}`;
	const prebuiltAssets = path.join(root, "apps/web/dist");
	const assetsDir = path.join(directory, "assets");
	const stateDir = path.join(directory, "state");
	const prepareAssets = async () => {
		if (
			process.env.SIGNOFF_SKIP_BUILD === "true" &&
			existsSync(path.join(prebuiltAssets, "index.html"))
		) {
			await cp(prebuiltAssets, assetsDir, {
				recursive: true,
			});
			return;
		}
		await command(
			[
				path.join(root, "node_modules/.bin/vite"),
				"build",
				"--outDir",
				assetsDir,
			],
			path.join(root, "apps/web"),
		);
	};
	const prepareD1 = async () => {
		await command(
			[
				"d1",
				"migrations",
				"apply",
				E2E_D1_DATABASE_ID,
				"--mode",
				"test",
				"--local",
				"--persist-to",
				stateDir,
				"--dir",
				"../db/migrations",
			],
			workerDir,
			{},
			cfBin,
		);
		const seedSql = await readFile(
			path.join(root, "tests/e2e/sample-project.sql"),
			"utf8",
		);
		await command(
			[
				"d1",
				"raw",
				E2E_D1_DATABASE_ID,
				"--mode",
				"test",
				"--local",
				"--persist-to",
				stateDir,
				"--sql",
				seedSql,
			],
			workerDir,
			{},
			cfBin,
		);
	};
	await Promise.all([prepareAssets(), prepareD1()]);
	const output = createWriteStream(workerLog);
	worker = spawn(
		cfBin,
		[
			"dev",
			"--mode",
			"test",
			"--",
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"--strictPort",
		],
		{
			cwd: workerDir,
			env: {
				...env,
				SIGNOFF_CF_PERSIST_PATH: stateDir,
				SIGNOFF_ASSETS_DIR: assetsDir,
			},
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	worker.stdout?.pipe(output);
	worker.stderr?.pipe(output);
	let ready = false;
	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		try {
			if (
				(await fetch(`${base}/api/live`, { signal: AbortSignal.timeout(1000) }))
					.ok
			) {
				ready = true;
				break;
			}
		} catch {
			/* Waiting for owned Worker startup. */
		}
		if (worker.exitCode !== null) break;
		await Bun.sleep(250);
	}
	if (!ready)
		throw new Error(
			`Disposable Worker failed to start: ${await readFile(workerLog, "utf8")}`,
		);
	// Extra arguments select specs or tests, e.g. `bun run test:e2e -- -g watch`.
	const extraArgs = [...process.argv.slice(2)];
	const envShard = process.env.SIGNOFF_E2E_SHARD?.trim();
	const hasCliShard = extraArgs.some(
		(arg) => arg === "--shard" || arg.startsWith("--shard="),
	);
	if (envShard && !hasCliShard) {
		extraArgs.push(`--shard=${envShard}`);
	}
	const sharded = hasCliShard || Boolean(envShard);
	await command(["x", "playwright", "test", ...extraArgs], root, {
		SIGNOFF_E2E_API_BASE: base,
		SIGNOFF_E2E_MARKER: marker,
		SIGNOFF_E2E_RUN_ID: runId,
		SIGNOFF_E2E_BUN: bun,
		SIGNOFF_E2E_SHARDED: sharded ? "1" : "",
		SIGNOFF_E2E_WAIT_MONITORING: !sharded && extraArgs.length === 0 ? "1" : "",
	});
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	await cleanup();
}
