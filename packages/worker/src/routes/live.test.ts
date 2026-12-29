import { describe, expect, test, vi } from "bun:test";
import { Hono } from "hono";
import { version } from "../../../../package.json";
import type { AppEnv } from "../types.js";
import { createLiveRoute, liveRoute } from "./live.js";

function expectLiveHeaders(res: Response) {
	expect(res.headers.get("content-type")).toBe(
		"application/json; charset=utf-8",
	);
	expect(res.headers.get("cache-control")).toBe("no-store");
	expect(res.headers.get("x-robots-tag")).toBe("noindex");
	expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("liveRoute", () => {
	function request(
		first: () => Promise<{ ok: number } | null>,
		handler = liveRoute,
	) {
		const app = new Hono<AppEnv>();
		app.get("/api/live", handler);
		return app.request(
			"http://x/api/live",
			{},
			{
				DB: { prepare: () => ({ first }) } as unknown as D1Database,
			},
		);
	}

	test("reports the deployed version and a real database check without caching or 200 logging", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await request(async () => ({ ok: 1 }));
			expect(res.status).toBe(200);
			expectLiveHeaders(res);
			const text = await res.text();
			expect(text.length).toBeLessThanOrEqual(4096);
			expect(JSON.parse(text)).toEqual({
				ok: true,
				service: "signoff",
				status: "ok",
				version,
				database: { connected: true },
				checks: { db: "ok" },
			});
			expect(logSpy).not.toHaveBeenCalled();
			expect(infoSpy).not.toHaveBeenCalled();
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			logSpy.mockRestore();
			infoSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	test("returns 503 down when DB binding is missing", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const app = new Hono<AppEnv>();
			app.get("/api/live", liveRoute);
			const res = await app.request("http://x/api/live", {}, {});
			expect(res.status).toBe(503);
			expectLiveHeaders(res);
			expect(await res.json()).toEqual({
				ok: false,
				service: "signoff",
				status: "down",
				version,
				database: { connected: false },
				checks: { db: "error" },
			});
			expect(errorSpy).toHaveBeenCalledWith("live_check_missing_binding", "DB");
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("does not call an empty database result healthy", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await request(async () => null);
			expect(res.status).toBe(503);
			expectLiveHeaders(res);
			expect(await res.json()).toMatchObject({
				status: "down",
				checks: { db: "error" },
			});
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("reports database failure without exposing diagnostics or caching", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await request(async () => {
				throw new Error("private-database-diagnostics");
			});
			expect(res.status).toBe(503);
			expectLiveHeaders(res);
			const text = await res.text();
			expect(text).not.toContain("private-database-diagnostics");
			expect(JSON.parse(text)).toEqual({
				ok: false,
				service: "signoff",
				status: "down",
				version,
				database: { connected: false },
				checks: { db: "error" },
			});
			expect(errorSpy).toHaveBeenCalledWith(
				"live_check_db_failed",
				"private-database-diagnostics",
			);
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("returns 503 down when database query exceeds deadline", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const never = () => new Promise<never>(() => {});
			const timedOut = await request(never, createLiveRoute(15));
			expect(timedOut.status).toBe(503);
			expectLiveHeaders(timedOut);
			expect(await timedOut.json()).toMatchObject({
				ok: false,
				status: "down",
				checks: { db: "error" },
			});

			const expired = await request(never, createLiveRoute(0));
			expect(expired.status).toBe(503);
			expect(errorSpy).toHaveBeenCalledWith(
				"live_check_db_failed",
				"live_timeout",
			);
		} finally {
			errorSpy.mockRestore();
		}
	});
});
