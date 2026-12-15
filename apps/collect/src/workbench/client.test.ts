import { describe, expect, test } from "bun:test";
import { demoWorkspace } from "@signoff/domain/demo";
import {
	collectionApiBase,
	collectionChunks,
	createCollectionClient,
} from "./client.ts";

const noSleep = async () => {};

describe("local collection API client", () => {
	test.each([
		"heartbeat",
		"recordNetwork",
		"progress",
		"upload",
		"repositories",
		"job",
	] as const)(
		"retries a lost %s response with the same payload",
		async (operation) => {
			const lease = { job: { id: "job" }, leaseToken: "token" };
			const job = {
				id: "job",
				projectId: "project",
				revision: 1,
				state: "running",
				requestedAt: 1,
				startedAt: 1,
				updatedAt: 1,
				completedAt: null,
				completedPulls: 0,
				totalPulls: null,
				message: "Collecting",
			};
			const calls: { url: string; body: RequestInit["body"] }[] = [];
			const api = createCollectionClient({
				sleep: noSleep,
				fetchImpl: async (url, init) => {
					calls.push({ url, body: init?.body });
					if (calls.length === 1)
						return new Response("Network connection lost.", { status: 500 });
					return Response.json(operation === "repositories" ? [] : job);
				},
			});
			await {
				heartbeat: () => api.heartbeat("ready"),
				recordNetwork: () =>
					api.recordNetwork({
						id: crypto.randomUUID(),
						kind: "adoDetails",
						at: 1,
					}),
				progress: () => api.progress(lease, 0, null, "Collecting"),
				upload: () =>
					api.upload(
						lease,
						demoWorkspace(1_789_632_000).pullRequests.slice(0, 1),
					),
				repositories: () =>
					api.repositories(lease, [{ id: "repo", name: "app" }]),
				job: () => api.job("job"),
			}[operation]();
			expect(calls).toHaveLength(2);
			expect(calls[1]).toEqual(calls[0]);
		},
	);
	test.each([500, 502, 503, 504])(
		"bounds retries after persistent HTTP %s and preserves the last error",
		async (status) => {
			let attempts = 0;
			const waits: number[] = [];
			const api = createCollectionClient({
				sleep: async (ms) => {
					waits.push(ms);
				},
				fetchImpl: async () => {
					attempts++;
					return Response.json({ error: `Failure ${attempts}` }, { status });
				},
			});
			await expect(api.heartbeat("ready")).rejects.toMatchObject({
				status,
				body: { error: "Failure 3" },
			});
			expect(attempts).toBe(3);
			expect(waits).toEqual([250, 500]);
		},
	);
	test.each([400, 401, 403, 404, 409, 413, 501])(
		"does not retry rejected progress with HTTP %s",
		async (status) => {
			let attempts = 0;
			const api = createCollectionClient({
				fetchImpl: async () => {
					attempts++;
					return Response.json({ error: "Rejected" }, { status });
				},
			});
			await expect(
				api.progress({ job: { id: "job" }, leaseToken: "token" }, 0, null, ""),
			).rejects.toMatchObject({ status });
			expect(attempts).toBe(1);
		},
	);
	test("stops retrying when a transient failure becomes a lease conflict", async () => {
		const statuses = [500, 409];
		const api = createCollectionClient({
			sleep: noSleep,
			fetchImpl: async () => Response.json({}, { status: statuses.shift()! }),
		});
		await expect(
			api.progress({ job: { id: "job" }, leaseToken: "token" }, 0, null, ""),
		).rejects.toMatchObject({ status: 409 });
		expect(statuses).toEqual([]);
	});
	test("does not replay task claims, scheduling or terminal job writes", async () => {
		const lease = { job: { id: "job" }, leaseToken: "token" };
		let attempts = 0;
		const api = createCollectionClient({
			fetchImpl: async () => {
				attempts++;
				return new Response("Network connection lost.", { status: 500 });
			},
		});
		for (const call of [
			() => api.claim(),
			() => api.schedule("details"),
			() => api.publish(lease, "repo", "complete", 1, ""),
			() => api.complete(lease),
			() => api.fail(lease, "unavailable", ""),
			() => api.repositoryFail(lease, "repo", ""),
		]) {
			const before = attempts;
			await expect(call()).rejects.toMatchObject({ status: 500 });
			expect(attempts).toBe(before + 1);
		}
	});
	test("repository receipts, requirements and failure messages use the claimed lease and reject redirects", async () => {
		const now = 1_789_632_000;
		const lease = {
			job: { id: "job / one" },
			leaseToken: "6135303f-09e3-4d29-b7aa-9f09a958c8a8",
		};
		const job = {
			id: lease.job.id,
			projectId: "project",
			revision: 1,
			state: "complete",
			requestedAt: now,
			startedAt: now,
			updatedAt: now,
			completedAt: now,
			completedPulls: 1,
			totalPulls: 1,
			message: "done",
		};
		const calls: { url: string; body: Record<string, unknown> }[] = [];
		const api = createCollectionClient({
			fetchImpl: async (url, init) => {
				expect(init?.redirect).toBe("error");
				calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
				return Response.json(
					String(url).endsWith("repositories")
						? [{ repository_id: "repo", state: "queued" }]
						: job,
				);
			},
		});
		expect(
			await api.repositories(lease, [{ id: "repo", name: "app" }]),
		).toEqual([{ repository_id: "repo", state: "queued" }]);
		const gates = [
			{ id: "policy-42", kind: "policy" as const, name: "Approval" },
		];
		expect(
			(await api.publish(lease, "repo", "complete", 1, "x".repeat(2000), gates))
				.state,
		).toBe("complete");
		await api.repositoryFail(lease, "repo", "x".repeat(2000));
		expect(
			calls.every(
				(c) =>
					c.url.includes("job%20%2F%20one") &&
					c.body.leaseToken === lease.leaseToken,
			),
		).toBe(true);
		expect(calls[1]?.body).toMatchObject({
			mergeRequirements: gates,
			pullRequestCount: 1,
		});
		expect(calls[1]?.body.message).toHaveLength(1000);
		expect(calls[2]?.body.message).toHaveLength(1000);
		const malformed = createCollectionClient({
			fetchImpl: async () => Response.json({ state: "unknown" }),
		});
		await expect(malformed.repositories(lease, [])).rejects.toThrow();
		await expect(
			malformed.publish(lease, "repo", "complete", 0, ""),
		).rejects.toThrow();
	});
	test("schedules and claims the two independent queues explicitly", async () => {
		const calls: { url: string; body: unknown }[] = [];
		const api = createCollectionClient({
			fetchImpl: async (url, init) => {
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				calls.push({ url: String(url), body });
				return Response.json(
					String(url).includes("/schedule")
						? {
								kind: body.kind,
								cooldownSeconds: 120,
								lastCompletedAt: null,
								roundId: null,
								requested: false,
								foregroundUntil: 0,
								completedJobs: 0,
								totalJobs: 0,
							}
						: null,
				);
			},
		});
		await api.schedule("list");
		await api.schedule("details");
		await api.schedule("details", "discover");
		expect(await api.claim("list")).toBeNull();
		expect(await api.claim("details")).toBeNull();
		expect(await api.claim(undefined, "manual-full")).toBeNull();
		expect(await api.claim(undefined, undefined, "discover")).toBeNull();
		expect(
			calls.map(
				(call) => new URL(call.url).pathname + new URL(call.url).search,
			),
		).toEqual([
			"/api/collector/schedule",
			"/api/collector/schedule",
			"/api/collector/schedule",
			"/api/collector/claim?kind=list",
			"/api/collector/claim?kind=details",
			"/api/collector/claim?jobId=manual-full",
			"/api/collector/claim?lane=discover",
		]);
		expect(calls.slice(0, 3).map((call) => call.body)).toEqual([
			{ kind: "list" },
			{ kind: "details" },
			{ kind: "details", lane: "discover" },
		]);
	});
	test("refuses a remote upload target and URLs carrying credentials", () => {
		expect(collectionApiBase()).toBe("http://127.0.0.1:37042");
		expect(collectionApiBase("http://localhost:37042/")).toBe(
			"http://localhost:37042",
		);
		expect(collectionApiBase("http://[::1]:37042")).toBe("http://[::1]:37042");
		for (const value of [
			"https://dev.azure.com/acme",
			"http://localhost.evil.test",
			`http://${["user", "secret"].join(":")}@localhost:37042`,
			`http://${["", "secret"].join(":")}@localhost:37042`,
			"http://localhost:37042/path",
			"http://localhost:37042/?token=x",
			"http://localhost:37042/#token",
			"ftp://localhost/",
		])
			expect(() => collectionApiBase(value)).toThrow();
	});
	test("chunks by count and payload size, and rejects one oversized PR", () => {
		const pull = demoWorkspace(1_789_632_000).pullRequests[0]!;
		expect(
			collectionChunks(Array(41).fill(pull)).map((items) => items.length),
		).toEqual([20, 20, 1]);
		expect(
			collectionChunks([
				{ ...pull, description: "a".repeat(300_000) },
				{ ...pull, description: "b".repeat(300_000) },
			]),
		).toHaveLength(2);
		expect(() =>
			collectionChunks([{ ...pull, description: "a".repeat(600_000) }]),
		).toThrow(/too large/);
		expect(collectionChunks([])).toEqual([]);
		expect(
			collectionChunks([
				{ ...pull, description: "界".repeat(100_000) },
				{ ...pull, description: "界".repeat(100_000) },
			]),
		).toHaveLength(2);
	});
	test("sends only normalized snapshot data and lease to the loopback Worker", async () => {
		const calls: Array<{
			path: string;
			method: string;
			body: unknown;
			headers: Headers;
		}> = [];
		const api = createCollectionClient({
			fetchImpl: async (url, init) => {
				calls.push({
					path: new URL(String(url)).pathname,
					method: init?.method ?? "GET",
					body: init?.body ? JSON.parse(String(init.body)) : null,
					headers: new Headers(init?.headers),
				});
				return Response.json(null);
			},
		});
		expect(await api.claim()).toBeNull();
		await api.heartbeat("ready", "Azure session verified");
		const claim = {
			job: { id: "job" },
			leaseToken: "6135303f-09e3-4d29-b7aa-9f09a958c8a8",
		};
		const pulls = demoWorkspace(1_789_632_000).pullRequests.slice(0, 21);
		await api.upload(claim, pulls);
		expect(calls.map((c) => [c.path, c.method])).toEqual([
			["/api/collector/claim", "POST"],
			["/api/collector/heartbeat", "POST"],
			["/api/collector/jobs/job/batch", "POST"],
			["/api/collector/jobs/job/batch", "POST"],
		]);
		expect(calls[2]?.body).toMatchObject({
			leaseToken: claim.leaseToken,
			pulls: pulls.slice(0, 20),
		});
		expect(calls.every((c) => !c.headers.has("authorization"))).toBe(true);
	});
	test("validates the full project, queue and publication wire contracts", async () => {
		const now = 1_789_632_000;
		const data = {
			...demoWorkspace(now),
			demoMode: false,
			fetchedAt: now,
			truncated: false,
		};
		const project = {
			...data.projects[0]!,
			id: "project / 1",
			source: "cli" as const,
		};
		const job = {
			id: "job / 1",
			projectId: project.id,
			revision: project.revision,
			state: "running" as const,
			requestedAt: now,
			startedAt: now,
			updatedAt: now,
			completedAt: null,
			completedPulls: 0,
			totalPulls: null,
			message: "",
		};
		const claim = {
			project,
			job,
			leaseToken: "6135303f-09e3-4d29-b7aa-9f09a958c8a8",
		};
		const finished = { ...job, state: "complete" as const };
		const replies = [
			data,
			project,
			{ ...project, owner: "New owner" },
			job,
			claim,
			job,
			finished,
			{},
			job,
		];
		const calls: Array<{
			path: string;
			method: string;
			body: Record<string, unknown> | null;
		}> = [];
		const api = createCollectionClient({
			fetchImpl: async (url, init) => {
				calls.push({
					path: new URL(url).pathname,
					method: init?.method ?? "GET",
					body: init?.body ? JSON.parse(String(init.body)) : null,
				});
				return Response.json(replies.shift());
			},
		});
		expect((await api.load()).pullRequests).toHaveLength(46);
		const draft = {
			provider: "ado" as const,
			name: "Core",
			organization: "acme",
			projectKey: "Core",
			repositories: ["api"],
			description: "",
			owner: "Maintainers",
			enabled: true,
		};
		expect(await api.createProject(draft)).toEqual(project);
		expect(
			(await api.patchProject(project, { owner: "New owner" })).owner,
		).toBe("New owner");
		expect(await api.enqueue(project)).toEqual(job);
		const lease = await api.claim();
		expect(lease).toEqual(claim);
		await api.progress(claim, 3, 8, "Collecting");
		expect(await api.complete(claim)).toEqual(finished);
		await api.fail(claim, "auth_required", "x".repeat(1500));
		expect(await api.job(job.id)).toEqual(job);
		expect(calls.map((call) => call.method)).toEqual([
			"GET",
			"POST",
			"PATCH",
			"POST",
			"POST",
			"POST",
			"POST",
			"POST",
			"GET",
		]);
		expect(calls[2]).toMatchObject({
			path: "/api/projects/project%20%2F%201",
			body: { revision: project.revision, owner: "New owner" },
		});
		expect(calls[3]).toMatchObject({
			path: "/api/projects/project%20%2F%201/scan",
			body: { revision: project.revision },
		});
		expect(calls[5]).toMatchObject({
			path: "/api/collector/jobs/job%20%2F%201/progress",
			body: { leaseToken: claim.leaseToken, completedPulls: 3, totalPulls: 8 },
		});
		expect(calls[6]?.body).toEqual({
			leaseToken: claim.leaseToken,
		});
		expect(calls[7]?.body?.message).toHaveLength(1000);
		expect(calls[8]?.path).toBe("/api/collector/jobs/job%20%2F%201");
	});
	test("rejects malformed successful responses and propagates Worker errors", async () => {
		const malformed = createCollectionClient({
			fetchImpl: async () => Response.json({ pulls: [] }),
		});
		await expect(malformed.load()).rejects.toBeInstanceOf(Error);
		await expect(malformed.claim()).rejects.toBeInstanceOf(Error);
		await expect(malformed.job("missing")).rejects.toBeInstanceOf(Error);
		const unavailable = createCollectionClient({
			fetchImpl: async () =>
				Response.json({ error: "Lease no longer active" }, { status: 409 }),
		});
		await expect(unavailable.heartbeat("error")).rejects.toMatchObject({
			status: 409,
			body: { error: "Lease no longer active" },
		});
	});
});

test("daemon ticks live inference without browser metadata and does not retry ambiguous failures", async () => {
	const calls: { url: string; init?: RequestInit }[] = [];
	const api = createCollectionClient({
		fetchImpl: async (url, init) => {
			calls.push({ url, init });
			return Response.json({}, { status: 503 });
		},
	});
	await expect(api.tickAi()).rejects.toMatchObject({ status: 503 });
	expect(calls).toHaveLength(1);
	expect(calls[0]?.url).toBe("http://127.0.0.1:37042/api/ai/tick");
	expect(calls[0]?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ source: "cli" });
});

test("avatar collector uses only local endpoints and transports bounded binary data", async () => {
	const task = {
		source: "cli",
		url: "https://dev.azure.com/acme/_api/_common/identityImage?id=alice",
		organization: "acme",
		leaseToken: "6135303f-09e3-4d29-b7aa-9f09a958c8a8",
	};
	const calls: { url: string; body: unknown }[] = [];
	const api = createCollectionClient({
		fetchImpl: async (url, init) => {
			calls.push({
				url,
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			});
			return Response.json(
				url.endsWith("/claim") ? [task] : { published: true },
			);
		},
	});
	const claimed = (await api.claimAvatars())[0]!;
	await api.publishAvatar(claimed, {
		contentType: "image/png",
		bytes: new Uint8Array([1, 2, 3]),
	});
	await api.failAvatar(claimed);
	expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
		"/api/collector/avatars/claim",
		"/api/collector/avatars/publish",
		"/api/collector/avatars/fail",
	]);
	expect(calls[1]?.body).toEqual({
		...task,
		contentType: "image/png",
		base64: "AQID",
	});
	expect(
		calls.every((call) => new URL(call.url).hostname === "127.0.0.1"),
	).toBe(true);
});
