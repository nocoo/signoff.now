import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WorkerHealth } from "./dev-worker-health";
import { formatWorkerLog } from "./dev-worker-log";

const root = fileURLToPath(new URL("../", import.meta.url));
const workerDir = fileURLToPath(new URL("../packages/worker", import.meta.url));
const cfBin = fileURLToPath(
	new URL("../node_modules/.bin/cf", import.meta.url),
);
const shutdown = new AbortController();
let child: ChildProcess | undefined;

function signalChild(signal: NodeJS.Signals) {
	if (!child?.pid) return;
	try {
		process.kill(-child.pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

async function stopChild() {
	signalChild("SIGTERM");
	await delay(1000);
	signalChild("SIGKILL");
	child = undefined;
}

function startChild() {
	const worker = spawn(
		cfBin,
		["dev", "--", "--host", "127.0.0.1", "--port", "37042", "--strictPort"],
		{
			cwd: workerDir,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, SIGNOFF_ASSETS_DIR: `${root}apps/web/dist` },
		},
	);
	child = worker;
	for (const [input, output] of [
		[worker.stdout, process.stdout],
		[worker.stderr, process.stderr],
	] as const) {
		createInterface({ input }).on("line", (line) => {
			output.write(`${formatWorkerLog(line)}\n`);
		});
	}
	child.once("error", (error) => {
		console.error("Local Worker failed to start:", error.message);
		process.exitCode = 1;
		shutdown.abort();
	});
	return new WorkerHealth(Date.now());
}

async function healthy(): Promise<boolean> {
	try {
		const response = await fetch("http://127.0.0.1:37042/api/live", {
			signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]),
		});
		const data = (await response.json()) as { service?: string; ok?: boolean };
		return response.ok && data.service === "signoff" && data.ok === true;
	} catch {
		return false;
	}
}

async function main() {
	const port = createServer();
	await new Promise<void>((resolve, reject) => {
		port.once("error", reject);
		port.listen(37042, "127.0.0.1", resolve);
	});
	await new Promise<void>((resolve, reject) =>
		port.close((error) => (error ? reject(error) : resolve())),
	);
	for (const signal of ["SIGINT", "SIGTERM"] as const)
		process.once(signal, () => shutdown.abort());
	let health = startChild();
	try {
		while (!shutdown.signal.aborted) {
			await delay(15000, undefined, { signal: shutdown.signal });
			const available = await healthy();
			if (shutdown.signal.aborted) break;
			if (health.check(Date.now(), available) === "restart") {
				console.error(
					"Local API failed three health checks; restarting its Worker.",
				);
				await stopChild();
				if (!shutdown.signal.aborted) health = startChild();
			}
		}
	} catch (error) {
		if (!shutdown.signal.aborted) throw error;
	} finally {
		await stopChild();
	}
}

await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
