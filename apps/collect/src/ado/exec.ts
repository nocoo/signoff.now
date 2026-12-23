/** Real process spawn — excluded from unit coverage. Runs under Bun and Node. */
import { spawn } from "node:child_process";

export type ExecResult = { exitCode: number; stdout: string; stderr: string };

export type ExecOptions = {
	signal?: AbortSignal;
};

export type ExecFn = (
	cmd: string,
	args: string[],
	opts?: ExecOptions,
) => Promise<ExecResult>;

function createAbortError(): Error {
	const err = new Error("Command aborted");
	err.name = "AbortError";
	return err;
}

export const defaultExec: ExecFn = (cmd, args, opts): Promise<ExecResult> =>
	new Promise((resolve, reject) => {
		const signal = opts?.signal;
		if (signal?.aborted) {
			reject(createAbortError());
			return;
		}
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = undefined;
			}
			signal?.removeEventListener("abort", onAbort);
		};

		const onAbort = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				/* Child already exited. */
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					/* Child already exited. */
				}
			}, 500);
			killTimer.unref?.();
		};

		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(signal?.aborted ? createAbortError() : err);
		});
		child.once("close", (exitCode) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (signal?.aborted) {
				reject(createAbortError());
				return;
			}
			resolve({ exitCode: exitCode ?? 1, stdout, stderr });
		});
	});
