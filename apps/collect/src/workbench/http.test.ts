import { describe, expect, test } from "bun:test";
import { httpRequest, isHttpClientError } from "./http.ts";

describe("workbench/http", () => {
	test("sends JSON requests, parses JSON or text bodies, and throws typed HttpClientError on failure", async () => {
		let captured: { url: string; init?: RequestInit } | undefined;
		const ok = await httpRequest(
			{
				apiBase: "http://127.0.0.1:7042",
				timeoutMs: 5000,
				headers: { "x-test": "1" },
				fetchImpl: async (url, init) => {
					captured = { url, init };
					return Response.json({ ok: true });
				},
			},
			"POST",
			"/api/test",
			{ a: 1 },
		);
		expect(ok).toEqual({ ok: true });
		expect(captured?.url).toBe("http://127.0.0.1:7042/api/test");
		expect((captured?.init?.headers as Record<string, string>)["x-test"]).toBe(
			"1",
		);

		const empty = await httpRequest(
			{
				apiBase: "http://127.0.0.1:7042",
				timeoutMs: 5000,
				fetchImpl: async () => new Response("", { status: 204 }),
			},
			"GET",
			"/api/empty",
		);
		expect(empty).toBeNull();

		try {
			await httpRequest(
				{
					apiBase: "http://127.0.0.1:7042",
					timeoutMs: 5000,
					fetchImpl: async () => new Response("plain failure", { status: 502 }),
				},
				"GET",
				"/api/fail",
			);
			expect.unreachable();
		} catch (error) {
			expect(isHttpClientError(error)).toBe(true);
			if (isHttpClientError(error)) {
				expect(error.status).toBe(502);
				expect(error.body).toBe("plain failure");
			}
		}
		expect(isHttpClientError(new Error("boom"))).toBe(false);
		expect(isHttpClientError(null)).toBe(false);
	});
});
