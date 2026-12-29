import type { Context } from "hono";
import { version } from "../../../../package.json";
import type { AppEnv } from "../types.js";

const LIVE_TIMEOUT_MS = 2_000;
const LIVE_HEADERS = {
	"Content-Type": "application/json; charset=utf-8",
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"X-Robots-Tag": "noindex",
};

// Limits handler wait time against a shared deadline; does not cancel in-flight D1 queries.
async function withDeadline<T>(
	promise: Promise<T>,
	deadline: number,
): Promise<T> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		throw new Error("live_timeout");
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("live_timeout")), remaining);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

function logLiveError(code: string, detail: string): void {
	// eslint-disable-next-line no-console
	console.error(code, detail);
}

export function createLiveRoute(timeoutMs = LIVE_TIMEOUT_MS) {
	return async function handleLive(c: Context<AppEnv>) {
		const deadline = Date.now() + timeoutMs;
		let connected = false;

		if (!c.env?.DB) {
			logLiveError("live_check_missing_binding", "DB");
		} else {
			try {
				const row = await withDeadline(
					c.env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>(),
					deadline,
				);
				if (row?.ok !== 1) {
					throw new Error("unexpected_result");
				}
				connected = true;
			} catch (err) {
				logLiveError(
					"live_check_db_failed",
					err instanceof Error ? err.message : String(err),
				);
			}
		}

		return c.body(
			JSON.stringify({
				ok: connected,
				service: "signoff",
				status: connected ? "ok" : "down",
				version,
				database: { connected },
				checks: { db: connected ? "ok" : "error" },
			}),
			connected ? 200 : 503,
			LIVE_HEADERS,
		);
	};
}

export const liveRoute = createLiveRoute();
