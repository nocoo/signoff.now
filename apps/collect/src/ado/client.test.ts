import { describe, expect, test } from "bun:test";
import type { ExecFn } from "./exec.ts";
import {
	ADO_API_VERSION,
	AdoError,
	adoUrl,
	createAdoClient,
	type FetchFn,
} from "./client.ts";

const TOKEN_JSON = JSON.stringify({
	accessToken: "tok-1",
	expires_on: Math.floor(Date.now() / 1000) + 3600,
});

const okExec: ExecFn = async () => ({
	exitCode: 0,
	stdout: TOKEN_JSON,
	stderr: "",
});

function headers(map: Record<string, string> = {}) {
	return { get: (n: string) => map[n.toLowerCase()] ?? null };
}

type Reply = {
	status: number;
	body?: string;
	headers?: Record<string, string>;
};

/** Queue of scripted replies; records every request for assertions. */
function scriptedFetch(replies: Reply[]) {
	const calls: { url: string; init?: unknown }[] = [];
	const fetchFn: FetchFn = async (url, init) => {
		calls.push({ url, init });
		const r = replies.shift() ?? { status: 200, body: "{}" };
		return {
			status: r.status,
			headers: headers(r.headers ?? {}),
			text: async () => r.body ?? "",
		};
	};
	return { fetchFn, calls };
}

const noSleep = async () => {};

describe("adoUrl", () => {
	test("allows an explicit preview version for ADO policy evaluations", () => {
		const url = adoUrl(
			"https://dev.azure.com/acme/Project",
			"_apis/policy/evaluations",
			{ artifactId: "vstfs:///CodeReview/CodeReviewId/project/123" },
			"7.1-preview.1",
		);
		expect(new URL(url).searchParams.get("api-version")).toBe("7.1-preview.1");
		expect(new URL(url).searchParams.get("artifactId")).toBe(
			"vstfs:///CodeReview/CodeReviewId/project/123",
		);
	});
	test("pins the api version and encodes params", () => {
		const u = adoUrl("https://dev.azure.com/acme/Alpha/", "_apis/git/repos", {
			"searchCriteria.status": "completed",
			$top: 100,
		});
		expect(u).toContain(`api-version=${ADO_API_VERSION}`);
		expect(u).toContain("searchCriteria.status=completed");
		expect(u).toContain("%24top=100");
	});

	test("omits undefined params and tolerates a base without a slash", () => {
		const u = adoUrl("https://dev.azure.com/acme/Alpha", "_apis/x", {
			a: undefined,
			b: "1",
		});
		expect(u).not.toContain("a=");
		expect(u).toContain("b=1");
		expect(u).toContain("/acme/Alpha/_apis/x");
	});

	test("encodes values that would otherwise alter the query", () => {
		const u = adoUrl("https://dev.azure.com/acme/Alpha", "_apis/x", {
			q: "a&b=c d",
		});
		expect(u).toContain("q=a%26b%3Dc+d");
	});
});

describe("token acquisition", () => {
	test("checks the actual ADO token and coalesces concurrent refreshes", async () => {
		let calls = 0;
		const c = createAdoClient({
			exec: async () => {
				calls++;
				await Promise.resolve();
				return { exitCode: 0, stdout: TOKEN_JSON, stderr: "" };
			},
			fetchFn: scriptedFetch([]).fetchFn,
		});
		await Promise.all([c.checkAuth(), c.checkAuth(), c.get("https://x/y")]);
		expect(calls).toBe(1);
	});
	test("expired login stops before HTTP and gives a safe recovery command", async () => {
		const { fetchFn, calls } = scriptedFetch([]);
		const c = createAdoClient({
			exec: async () => ({
				exitCode: 1,
				stdout: "",
				stderr: "AADSTS700082 refresh expired private-token-value",
			}),
			fetchFn,
		});
		await expect(c.checkAuth()).rejects.toMatchObject({
			kind: "unauthenticated",
			message: expect.stringContaining("az login"),
		});
		try {
			await c.checkAuth();
		} catch (error) {
			expect(String(error)).not.toContain("private-token-value");
		}
		expect(calls).toHaveLength(0);
	});
	test("rejects already expired token output and reports missing CLI", async () => {
		const expired = createAdoClient({
			exec: async () => ({
				exitCode: 0,
				stdout: JSON.stringify({ accessToken: "old", expires_on: 1 }),
				stderr: "",
			}),
			fetchFn: scriptedFetch([]).fetchFn,
		});
		await expect(expired.checkAuth()).rejects.toMatchObject({
			kind: "unauthenticated",
		});
		const missing = createAdoClient({
			exec: async () => {
				throw new Error("ENOENT");
			},
			fetchFn: scriptedFetch([]).fetchFn,
		});
		await expect(missing.checkAuth()).rejects.toMatchObject({
			kind: "unauthenticated",
			message: expect.stringContaining("Azure CLI"),
		});
	});
	test("sends the token as a bearer header", async () => {
		const { fetchFn, calls } = scriptedFetch([{ status: 200, body: "{}" }]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await c.get("https://x/y");
		const init = calls[0]?.init as { headers: Record<string, string> };
		expect(init.headers.authorization).toBe("Bearer tok-1");
	});

	test("reuses a live token across calls", async () => {
		let execCount = 0;
		const exec: ExecFn = async () => {
			execCount++;
			return { exitCode: 0, stdout: TOKEN_JSON, stderr: "" };
		};
		const { fetchFn } = scriptedFetch([
			{ status: 200, body: "{}" },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
		await c.get("https://x/1");
		await c.get("https://x/2");
		expect(execCount).toBe(1);
	});

	test("re-acquires after invalidateToken", async () => {
		let execCount = 0;
		const exec: ExecFn = async () => {
			execCount++;
			return { exitCode: 0, stdout: TOKEN_JSON, stderr: "" };
		};
		const { fetchFn } = scriptedFetch([
			{ status: 200, body: "{}" },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
		await c.get("https://x/1");
		c.invalidateToken();
		await c.get("https://x/2");
		expect(execCount).toBe(2);
	});

	test("a token expiring within the refresh margin is replaced", async () => {
		let execCount = 0;
		const exec: ExecFn = async () => {
			execCount++;
			return {
				exitCode: 0,
				// Expires in 30s — inside the 60s margin, so must not be reused.
				stdout: JSON.stringify({
					accessToken: `tok-${execCount}`,
					expires_on: Math.floor(Date.now() / 1000) + 30,
				}),
				stderr: "",
			};
		};
		const { fetchFn, calls } = scriptedFetch([
			{ status: 200, body: "{}" },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
		await c.get("https://x/1");
		await c.get("https://x/2");
		expect(execCount).toBe(2);
		const second = calls[1]?.init as { headers: Record<string, string> };
		expect(second.headers.authorization).toBe("Bearer tok-2");
	});

	test("az failure surfaces as unauthenticated", async () => {
		const exec: ExecFn = async () => ({
			exitCode: 1,
			stdout: "",
			stderr: "Please run 'az login'",
		});
		const { fetchFn } = scriptedFetch([]);
		const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "unauthenticated",
		});
	});

	test("unparseable or tokenless az output is reported, not ignored", async () => {
		for (const stdout of ["not json", JSON.stringify({ expires_on: 1 })]) {
			const exec: ExecFn = async () => ({ exitCode: 0, stdout, stderr: "" });
			const { fetchFn } = scriptedFetch([]);
			const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
			await expect(c.get("https://x/y")).rejects.toBeInstanceOf(AdoError);
		}
	});
});

describe("status handling", () => {
	test("corrects a default-tenant mismatch once and reuses the organization tenant", async () => {
		const commands: string[][] = [];
		const tenant = "72f988bf-86f1-41af-91ab-2d7cd011db47";
		const { fetchFn, calls } = scriptedFetch([
			{ status: 403 },
			{ status: 302, headers: { "x-vss-resourcetenant": tenant } },
			{ status: 200, body: "{}" },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({
			exec: async (_cmd, args) => {
				commands.push(args);
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						accessToken: args.includes(tenant) ? "org-token" : "default-token",
						expires_on: Math.floor(Date.now() / 1000) + 3600,
					}),
					stderr: "",
				};
			},
			fetchFn,
		});
		await c.get("https://dev.azure.com/acme/Project/_apis/git/repositories");
		await c.get("https://dev.azure.com/acme/Other/_apis/git/repositories");
		expect(commands).toHaveLength(2);
		expect(commands[1]).toContain(tenant);
		const headCall = calls[1] as (typeof calls)[number];
		expect((headCall.init as RequestInit).method).toBe("HEAD");
		expect(
			(headCall.init as { headers: Record<string, string> }).headers
				.authorization,
		).toBeUndefined();
		const tokenCall = calls[3] as (typeof calls)[number];
		expect(
			(tokenCall.init as { headers: Record<string, string> }).headers
				.authorization,
		).toBe("Bearer org-token");
	});
	test("does not trust a tenant hint from another host or hide a real forbidden response", async () => {
		const tenant = "72f988bf-86f1-41af-91ab-2d7cd011db47";
		for (const host of [
			"https://dev.azure.com/acme/Project",
			"https://evil.test/acme/Project",
		]) {
			const { fetchFn, calls } = scriptedFetch([
				{ status: 403, headers: { "x-vss-resourcetenant": tenant } },
				{ status: 403, headers: { "x-vss-resourcetenant": tenant } },
			]);
			const c = createAdoClient({ exec: okExec, fetchFn });
			await expect(c.get(host)).rejects.toMatchObject({ kind: "forbidden" });
			expect(calls).toHaveLength(host.includes("evil") ? 1 : 2);
		}
	});
	test("exposes opaque continuation tokens and never follows a login redirect", async () => {
		const { fetchFn, calls } = scriptedFetch([
			{ status: 302 },
			{
				status: 200,
				body: '{"value":[1]}',
				headers: { "x-ms-continuationtoken": "opaque+/=" },
			},
		]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		expect(await c.getPage("https://x/y")).toEqual({
			data: { value: [1] },
			continuationToken: "opaque+/=",
		});
		const firstCall = calls[0] as (typeof calls)[number];
		expect((firstCall.init as RequestInit).redirect).toBe("manual");
	});
	test("a persistent login redirect requires reauthentication", async () => {
		const c = createAdoClient({
			exec: okExec,
			fetchFn: scriptedFetch([{ status: 302 }, { status: 302 }]).fetchFn,
			sleep: noSleep,
		});
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "unauthenticated",
		});
	});
	test("401 triggers exactly one silent token refresh, then fails", async () => {
		let execCount = 0;
		const exec: ExecFn = async () => {
			execCount++;
			return { exitCode: 0, stdout: TOKEN_JSON, stderr: "" };
		};
		const { fetchFn, calls } = scriptedFetch([
			{ status: 401 },
			{ status: 401 },
		]);
		const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "unauthenticated",
			status: 401,
		});
		expect(calls).toHaveLength(2);
		expect(execCount).toBe(2);
	});

	test("401 that clears on refresh succeeds", async () => {
		const { fetchFn } = scriptedFetch([
			{ status: 401 },
			{ status: 200, body: '{"ok":true}' },
		]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		expect(await c.get("https://x/y")).toEqual({ ok: true });
	});

	test("403 is authorization, not authentication", async () => {
		const { fetchFn } = scriptedFetch([{ status: 403 }]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		// Distinct kind so the CLI does not tell a signed-in user to sign in.
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "forbidden",
			status: 403,
		});
	});

	test("404 is its own kind", async () => {
		const { fetchFn } = scriptedFetch([{ status: 404 }]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "not_found",
		});
	});

	test("a 200 with a non-JSON body is a bad response, not silent success", async () => {
		const { fetchFn } = scriptedFetch([{ status: 200, body: "<html>oops" }]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "bad_response",
		});
	});
});

describe("retry behaviour", () => {
	test("429 retries and eventually succeeds", async () => {
		const { fetchFn, calls } = scriptedFetch([
			{ status: 429 },
			{ status: 429 },
			{ status: 200, body: '{"v":1}' },
		]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		expect(await c.get("https://x/y")).toEqual({ v: 1 });
		expect(calls).toHaveLength(3);
	});

	test("Retry-After is honoured over exponential backoff", async () => {
		const waits: number[] = [];
		const { fetchFn } = scriptedFetch([
			{ status: 429, headers: { "retry-after": "7" } },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: async (ms) => {
				waits.push(ms);
			},
			jitterMs: () => 0,
		});
		await c.get("https://x/y");
		expect(waits).toEqual([7000]);
	});

	test("X-RateLimit-Delay is used when Retry-After is absent", async () => {
		const waits: number[] = [];
		const { fetchFn } = scriptedFetch([
			{ status: 429, headers: { "x-ratelimit-delay": "3" } },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: async (ms) => {
				waits.push(ms);
			},
			jitterMs: () => 0,
		});
		await c.get("https://x/y");
		expect(waits).toEqual([3000]);
	});

	test("without hints the delay grows exponentially", async () => {
		const waits: number[] = [];
		const { fetchFn } = scriptedFetch([
			{ status: 503 },
			{ status: 503 },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: async (ms) => {
				waits.push(ms);
			},
			jitterMs: () => 0,
		});
		await c.get("https://x/y");
		expect(waits).toEqual([1000, 2000]);
	});

	test("jitter is added so retries do not synchronise", async () => {
		const waits: number[] = [];
		const { fetchFn } = scriptedFetch([
			{ status: 500 },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: async (ms) => {
				waits.push(ms);
			},
			jitterMs: () => 137,
		});
		await c.get("https://x/y");
		expect(waits).toEqual([1137]);
	});

	test("the retry budget is finite", async () => {
		const { fetchFn, calls } = scriptedFetch([
			{ status: 500 },
			{ status: 500 },
			{ status: 500 },
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: noSleep,
			maxRetries: 2,
		});
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "server",
		});
		expect(calls).toHaveLength(3);
	});

	test("exhausted 429s report rate limiting, not a generic server error", async () => {
		const { fetchFn } = scriptedFetch([{ status: 429 }, { status: 429 }]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: noSleep,
			maxRetries: 1,
		});
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "rate_limited",
		});
	});

	test("4xx other than 401/403/404/429 does not retry", async () => {
		const { fetchFn, calls } = scriptedFetch([{ status: 400 }]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "bad_request",
		});
		expect(calls).toHaveLength(1);
	});
});

describe("error body classification", () => {
	test("a WIQL result-cap failure is distinguishable, not an opaque 400", async () => {
		// Without this the caller cannot tell "narrow the window and retry" from
		// "this request is malformed", and WIQL bisection is impossible.
		const { fetchFn } = scriptedFetch([
			{
				status: 400,
				body: JSON.stringify({
					message:
						"VS402337: The number of work items returned exceeds the size limit of 20000.",
				}),
			},
		]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.post("https://x/wiql", {})).rejects.toMatchObject({
			kind: "result_too_large",
			adoCode: "VS402337",
		});
	});

	test("the size-limit wording alone is enough, without the code", async () => {
		const { fetchFn } = scriptedFetch([
			{
				status: 400,
				body: JSON.stringify({ message: "Result exceeds the size limit" }),
			},
		]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.post("https://x/wiql", {})).rejects.toMatchObject({
			kind: "result_too_large",
		});
	});

	test("other typed errors keep their ADO code for the run report", async () => {
		const { fetchFn } = scriptedFetch([
			{
				status: 400,
				body: JSON.stringify({ message: "VS403123: Field does not exist" }),
			},
		]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.post("https://x/wiql", {})).rejects.toMatchObject({
			kind: "bad_request",
			adoCode: "VS403123",
		});
	});

	test("an unparseable error body is still a bad request, not a crash", async () => {
		const { fetchFn } = scriptedFetch([{ status: 400, body: "<html>" }]);
		const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "bad_request",
		});
	});

	test("5xx stays a server error and is not body-classified", async () => {
		const { fetchFn } = scriptedFetch([
			{
				status: 500,
				body: JSON.stringify({ message: "exceeds the size limit" }),
			},
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: noSleep,
			maxRetries: 0,
		});
		await expect(c.get("https://x/y")).rejects.toMatchObject({
			kind: "server",
		});
	});
	describe("post", () => {
		test("sends a JSON body with the right content type", async () => {
			const { fetchFn, calls } = scriptedFetch([
				{ status: 200, body: '{"r":1}' },
			]);
			const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
			expect(await c.post("https://x/wiql", { query: "SELECT 1" })).toEqual({
				r: 1,
			});
			const init = calls[0]?.init as {
				method: string;
				headers: Record<string, string>;
				body: string;
			};
			expect(init.method).toBe("POST");
			expect(init.headers["content-type"]).toBe("application/json");
			expect(JSON.parse(init.body)).toEqual({ query: "SELECT 1" });
		});

		test("GET carries no body or content-type", async () => {
			const { fetchFn, calls } = scriptedFetch([{ status: 200, body: "{}" }]);
			const c = createAdoClient({ exec: okExec, fetchFn, sleep: noSleep });
			await c.get("https://x/y");
			const init = calls[0]?.init as {
				body?: string;
				headers: Record<string, string>;
			};
			expect(init.body).toBeUndefined();
			expect(init.headers["content-type"]).toBeUndefined();
		});
	});

	describe("defaults", () => {
		test("the built-in sleep and jitter are exercised on a real retry", async () => {
			// Neither is injected here, so this covers the production defaults that
			// every real run uses.
			const { fetchFn, calls } = scriptedFetch([
				{ status: 503, headers: { "retry-after": "0" } },
				{ status: 200, body: '{"ok":1}' },
			]);
			const c = createAdoClient({ exec: okExec, fetchFn });
			expect(await c.get("https://x/y")).toEqual({ ok: 1 });
			expect(calls).toHaveLength(2);
		});

		test("a token without expires_on gets a bounded lease rather than forever", async () => {
			let execCount = 0;
			const exec: ExecFn = async () => {
				execCount++;
				return {
					exitCode: 0,
					stdout: JSON.stringify({ accessToken: `t${execCount}` }),
					stderr: "",
				};
			};
			const { fetchFn } = scriptedFetch([
				{ status: 200, body: "{}" },
				{ status: 200, body: "{}" },
			]);
			const c = createAdoClient({ exec, fetchFn, sleep: noSleep });
			await c.get("https://x/1");
			await c.get("https://x/2");
			// Still cached within the fallback lease — not re-fetched every call.
			expect(execCount).toBe(1);
		});
	});
});

describe("network failures", () => {
	/** A fetch that throws N times before succeeding, as a dead link does. */
	function flakyFetch(failures: number) {
		let calls = 0;
		const fetchFn: FetchFn = async () => {
			calls++;
			if (calls <= failures) {
				throw new TypeError("fetch failed");
			}
			return {
				status: 200,
				headers: headers(),
				text: async () => JSON.stringify({ ok: true }),
			};
		};
		return { fetchFn, count: () => calls };
	}

	test("a dropped connection retries on the same budget as a 5xx", async () => {
		const f = flakyFetch(2);
		const c = createAdoClient({
			exec: okExec,
			fetchFn: f.fetchFn,
			sleep: noSleep,
		});
		expect(await c.get("https://x/1")).toEqual({ ok: true });
		expect(f.count()).toBe(3);
	});

	test("an exhausted retry budget throws AdoError('server'), not a bare Error", async () => {
		// This is the difference between exiting SERVER ("retry later") and
		// RUNTIME ("this is a bug"). Automation responds to those differently.
		const f = flakyFetch(99);
		const c = createAdoClient({
			exec: okExec,
			fetchFn: f.fetchFn,
			sleep: noSleep,
			maxRetries: 2,
		});
		const err = await c.get("https://x/1").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AdoError);
		expect((err as AdoError).kind).toBe("server");
		expect((err as AdoError).message).toContain("network failure");
		expect(f.count()).toBe(3);
	});

	test("the retry budget is shared, not doubled", async () => {
		const f = flakyFetch(99);
		const c = createAdoClient({
			exec: okExec,
			fetchFn: f.fetchFn,
			sleep: noSleep,
			maxRetries: 0,
		});
		await c.get("https://x/1").catch(() => {});
		expect(f.count()).toBe(1);
	});
});

describe("timeouts and the retry budget", () => {
	test("keeps the timeout active until the response body has arrived", async () => {
		const fetchFn: FetchFn = async (_url, init) => ({
			status: 200,
			headers: headers(),
			text: () =>
				new Promise((resolve, reject) => {
					const timer = setTimeout(() => resolve("{}"), 80);
					init?.signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("Aborted body"));
					});
				}),
		});
		const client = createAdoClient({
			exec: okExec,
			fetchFn,
			timeoutMs: 10,
			maxRetries: 0,
		});
		await expect(client.get("https://x/slow-body")).rejects.toMatchObject({
			kind: "server",
			message: expect.stringContaining("timed out after 10ms"),
		});
	});
	test("a hung request is aborted and named as a timeout", async () => {
		// "aborted" alone reads like the operator hit Ctrl-C. It did not.
		const fetchFn: FetchFn = (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new Error("The operation was aborted.")),
				);
			});
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: noSleep,
			maxRetries: 0,
			timeoutMs: 20,
		});
		const err = await c.get("https://x/1").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AdoError);
		expect((err as AdoError).kind).toBe("server");
		expect((err as AdoError).message).toMatch(/timed out after 20ms/);
	});

	test("a request that answers in time is not aborted", async () => {
		let aborted = false;
		const fetchFn: FetchFn = async (_url, init) => {
			init?.signal?.addEventListener("abort", () => {
				aborted = true;
			});
			return {
				status: 200,
				headers: headers(),
				text: async () => JSON.stringify({ ok: true }),
			};
		};
		const c = createAdoClient({
			exec: okExec,
			fetchFn,
			sleep: noSleep,
			timeoutMs: 5_000,
		});
		expect(await c.get("https://x/1")).toEqual({ ok: true });
		expect(aborted).toBe(false);
	});

	test("a 401 refresh does not consume a retry", async () => {
		// The doc promises 3 retries. A run that happens to hit an expired token
		// must not silently get fewer than a run that does not.
		const withRefresh = scriptedFetch([
			{ status: 401 },
			{ status: 500 },
			{ status: 500 },
			{ status: 500 },
			{ status: 200, body: "{}" },
		]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn: withRefresh.fetchFn,
			sleep: noSleep,
			maxRetries: 3,
		});
		expect(await c.get("https://x/1")).toEqual({});
		// 1 (401) + 1 initial + 3 retries.
		expect(withRefresh.calls).toHaveLength(5);
	});

	test("a second 401 is not retried again", async () => {
		// One refresh is recovery; two in a row means the token is genuinely
		// rejected, and looping would just spin.
		const f = scriptedFetch([{ status: 401 }, { status: 401 }]);
		const c = createAdoClient({
			exec: okExec,
			fetchFn: f.fetchFn,
			sleep: noSleep,
		});
		const err = await c.get("https://x/1").catch((e: unknown) => e);
		expect((err as AdoError).kind).toBe("unauthenticated");
		expect(f.calls).toHaveLength(2);
	});
});

describe("authenticated avatar download", () => {
	const url = "https://dev.azure.com/acme/_api/_common/identityImage?id=alice";
	test("uses the existing token and buffers a bounded raster image", async () => {
		let tokenReads = 0;
		const calls: { url: string; init: unknown }[] = [];
		const ado = createAdoClient({
			exec: async (...args) => {
				tokenReads++;
				return okExec(...args);
			},
			fetchFn: async (target, init) => {
				calls.push({ url: target, init });
				return target === url
					? new Response(new Uint8Array([1, 2, 3]), {
							headers: { "content-type": "image/png" },
						})
					: Response.json({ ok: true });
			},
		});
		await ado.get("https://dev.azure.com/acme/_apis/projects");
		expect(await ado.getAvatar(url, "acme")).toEqual({
			contentType: "image/png",
			bytes: new Uint8Array([1, 2, 3]),
		});
		expect(tokenReads).toBe(1);
		expect(calls[1]?.init).toMatchObject({
			redirect: "manual",
			headers: { authorization: "Bearer tok-1" },
		});
	});
	test.each([
		"http://127.0.0.1/private",
		"https://dev.azure.com/other/_api/_common/identityImage?id=alice",
		"https://dev.azure.com/acme/_api/_common/identityImage?id=alice&redirect=evil",
		"https://dev.azure.com.evil.example/acme/_api/_common/identityImage?id=alice",
	])(
		"rejects an untrusted URL before acquiring credentials: %s",
		async (target) => {
			const ado = createAdoClient({
				exec: async () => {
					throw new Error("Credentials must not be requested");
				},
				fetchFn: async () => {
					throw new Error("Network must not be requested");
				},
			});
			await expect(ado.getAvatar(target, "acme")).rejects.toMatchObject({
				kind: "bad_request",
			});
		},
	);
	test.each(["text/html", "image/svg+xml"])(
		"rejects unsafe content type %s",
		async (contentType) => {
			const ado = createAdoClient({
				exec: okExec,
				fetchFn: async () =>
					new Response("body", { headers: { "content-type": contentType } }),
			});
			await expect(ado.getAvatar(url, "acme")).rejects.toMatchObject({
				kind: "bad_response",
			});
		},
	);
	test("bounds streamed bodies even without content-length", async () => {
		let canceled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(130 * 1024));
			},
			cancel() {
				canceled = true;
			},
		});
		const ado = createAdoClient({
			exec: okExec,
			fetchFn: async () =>
				new Response(stream, { headers: { "content-type": "image/png" } }),
		});
		await expect(ado.getAvatar(url, "acme")).rejects.toMatchObject({
			kind: "bad_response",
		});
		expect(canceled).toBe(true);
	});
	test("does not follow avatar redirects or leak the bearer to another host", async () => {
		const calls: string[] = [];
		const ado = createAdoClient({
			exec: okExec,
			fetchFn: async (target) => {
				calls.push(target);
				return new Response(null, {
					status: 302,
					headers: { location: "https://evil.example" },
				});
			},
		});
		await expect(ado.getAvatar(url, "acme")).rejects.toMatchObject({
			kind: "unauthenticated",
		});
		expect(calls).toEqual([url, url]);
	});
});

describe("cancellation signal propagation", () => {
	test("aborts az token acquisition, in-flight fetch, and retry sleep without wrapping as unauthenticated", async () => {
		const ac1 = new AbortController();
		const c1 = createAdoClient({
			exec: (_cmd, _args, opts) =>
				new Promise((_resolve, reject) => {
					opts?.signal?.addEventListener("abort", () => {
						const err = new Error("aborted");
						err.name = "AbortError";
						reject(err);
					});
				}),
			fetchFn: async () => new Response("{}"),
			signal: ac1.signal,
		});
		const p1 = c1.get("https://dev.azure.com/org/proj/_apis/git/repositories");
		ac1.abort();
		await expect(p1).rejects.toMatchObject({ name: "AbortError" });

		const ac2 = new AbortController();
		const c2 = createAdoClient({
			exec: okExec,
			fetchFn: async () =>
				new Response("retry later", {
					status: 429,
					headers: { "retry-after": "60" },
				}),
			signal: ac2.signal,
		});
		const p2 = c2.get("https://dev.azure.com/org/proj/_apis/git/repositories");
		setTimeout(() => ac2.abort(), 30);
		await expect(p2).rejects.toMatchObject({ name: "AbortError" });

		const ac3 = new AbortController();
		ac3.abort();
		const c3 = createAdoClient({
			exec: okExec,
			fetchFn: async () => new Response("{}"),
			signal: ac3.signal,
		});
		await expect(
			c3.get("https://dev.azure.com/org/proj/_apis/git/repositories"),
		).rejects.toMatchObject({ name: "AbortError" });
	});
});
