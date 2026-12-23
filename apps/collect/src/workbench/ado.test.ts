import { describe, expect, test } from "bun:test";
import type { Project } from "@signoff/domain/workbench";
import { AdoError, type AdoPagedClient } from "../ado/client.js";
import {
	BuildService,
	collectProjectPulls,
	discoverMergeRequirements,
	discoverRepositories,
	discoverRepositoryPulls,
	importRepositoryPull,
	policyArtifactId,
	policyEvaluationsUrl,
} from "./ado.js";
import { normalizePullRequest } from "./normalize.js";

function makeMockProject(overrides: Partial<Project> = {}): Project {
	return {
		id: "test-proj",
		provider: "ado",
		name: "Test Project",
		organization: "test-org",
		projectKey: "test-project-key",
		description: "A test project",
		owner: "tester",
		enabled: true,
		source: "cli",
		revision: 1,
		createdAt: 1000,
		updatedAt: 1000,
		lastScannedAt: null,
		scanState: "never",
		scanMessage: null,
		...overrides,
	};
}

describe("collectProjectPulls", () => {
	test.each(["completed", "abandoned"])(
		"collects complete details even when the watched PR has become %s",
		async (status) => {
			const calls: string[] = [];
			const client: AdoPagedClient = {
				checkAuth: async () => {},
				invalidateToken: () => {},
				get: async (url) => {
					calls.push(url);
					if (!url.includes("/pullrequests/59382?")) return { value: [] };
					return {
						pullRequestId: 59382,
						status,
						title: "Terminal PR",
						creationDate: "2026-09-17T00:00:00Z",
						closedDate: "2026-09-18T06:04:39Z",
						repository: { id: "repo", name: "app" },
					};
				},
				getPage: async (url) => {
					calls.push(url);
					return { data: { value: [] }, continuationToken: null };
				},
				post: async () => {
					throw new Error("No writes allowed");
				},
			};
			const result = await collectProjectPulls({
				project: makeMockProject(),
				client,
				now: 1789711800,
				targets: [
					{
						id: "selected",
						number: 59382,
						repository: { id: "repo", name: "app" },
					},
				],
			});
			expect(result.state).toBe("complete");
			expect(result.pulls[0]).toMatchObject({
				state: status === "completed" ? "merged" : "closed",
				checksObservedAt: expect.any(Number),
			});
			expect(calls.some((url) => url.includes("policy/evaluations"))).toBe(
				true,
			);
			expect(calls.some((url) => url.includes("/builds"))).toBe(true);
		},
	);

	test("ambiguous Unicode repository names cannot silently select the first provider row", async () => {
		const client = {
			getPage: async () => ({
				data: {
					value: [
						{
							id: "first",
							name: "ÉDITEUR",
							project: { id: "project-guid", name: "Platform" },
						},
						{
							id: "second",
							name: "éditeur",
							project: { id: "project-guid", name: "Platform" },
						},
					],
				},
				continuationToken: null,
			}),
		};
		await expect(
			discoverRepositories(
				client,
				makeMockProject({ repositories: ["Éditeur"] }),
			),
		).rejects.toMatchObject({ kind: "bad_request" });
	});
	test.each([false, true])(
		"repository enumeration prefers IDs regardless of response order: %s",
		async (reversed) => {
			const id = "11111111-1111-1111-1111-111111111111";
			const correct = {
				id,
				name: "main-repository",
				project: { id: "project-guid", name: "Platform" },
			};
			const collision = {
				...correct,
				id: "22222222-2222-2222-2222-222222222222",
				name: id,
			};
			let value = reversed ? [correct, collision] : [collision, correct];
			const client = {
				getPage: async () => ({ data: { value }, continuationToken: null }),
			};
			const project = makeMockProject({ repositories: [id] });
			expect(
				(await discoverRepositories(client, project)).map((r) => r.id),
			).toEqual([id]);
			value = [collision];
			await expect(discoverRepositories(client, project)).rejects.toMatchObject(
				{
					kind: "not_found",
				},
			);
		},
	);
	test("discovers enabled blocking requirements across policy pages and only within monitored repositories", async () => {
		const seen: string[] = [];
		const config = (id: number, repositoryId: string | null, extra = {}) => ({
			id,
			isEnabled: true,
			isBlocking: true,
			type: {
				displayName: "Minimum number of reviewers",
				id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd",
			},
			settings: {
				minimumApproverCount: 2,
				scope: [{ repositoryId, refName: "refs/heads/main" }],
			},
			...extra,
		});
		const client = {
			getPage: async (url: string) => {
				seen.push(url);
				return url.includes("continuationToken=")
					? { data: { value: [config(4, null)] }, continuationToken: null }
					: {
							data: {
								value: [
									config(1, "repo"),
									config(2, "other"),
									config(3, "repo", { isBlocking: false }),
								],
							},
							continuationToken: "next",
						};
			},
		} as AdoPagedClient;
		const gates = await discoverMergeRequirements(client, makeMockProject(), [
			{ id: "repo", name: "App", projectGuid: "guid" },
		]);
		expect(gates.map((gate) => gate.id)).toEqual(["policy-1", "policy-4"]);
		expect(gates[0]).toMatchObject({
			kind: "review",
			name: "Minimum number of reviewers",
		});
		expect(gates[0]?.detail).toContain("2 approvals");
		expect(seen).toHaveLength(2);
	});
	test("collects checks only for the visible selection, without enumerating or prefetching other PRs", async () => {
		const project = makeMockProject();
		const raw = (number: number) => ({
			pullRequestId: number,
			status: "active",
			title: `PR ${number}`,
			sourceRefName: "refs/heads/feature",
			targetRefName: "refs/heads/main",
			repository: {
				id: "repo",
				name: "app",
				project: { id: "guid", name: "Project" },
			},
			lastMergeSourceCommit: { commitId: "head" },
		});
		const calls: string[] = [];
		const client: AdoPagedClient = {
			checkAuth: async () => {},
			invalidateToken: () => {},
			post: async () => ({}),
			get: async (url) => {
				calls.push(url);
				return /\/pullrequests\/101\?/i.test(url) ? raw(101) : { value: [] };
			},
			getPage: async (url) => {
				calls.push(url);
				return {
					data: {
						value: url.includes("/_apis/git/repositories?")
							? [
									{
										id: "repo",
										name: "app",
										project: { id: "guid", name: "Project" },
									},
								]
							: url.includes("status=active")
								? [raw(101), raw(202)]
								: [],
					},
					continuationToken: null,
				};
			},
		};
		const target = normalizePullRequest({
			projectId: project.id,
			rawPr: raw(101),
			now: 1_789_632_000,
		});
		const result = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [target],
		});
		expect(result.pulls.map((p) => p.number)).toEqual([101]);
		expect(result.pulls[0]?.checksObservedAt).toBe(1_789_632_000);
		expect(result.pulls[0]?.headSha).toBe("head");
		expect(
			calls.some((url) => url.includes("/_apis/policy/configurations")),
		).toBe(true);
		expect(result.mergeRequirements).toBeDefined();
		expect(
			calls.some(
				(url) =>
					url.includes("202") ||
					url.includes("status=active") ||
					url.includes("/_apis/git/repositories?"),
			),
		).toBe(false);
	});
	test("keeps stages when Azure timeline tasks have null identifiers", async () => {
		const client: AdoPagedClient = {
			get: async (url) =>
				url.includes("/timeline")
					? {
							records: [
								{
									id: "checkout-task",
									identifier: null,
									type: "Task",
									name: "Checkout",
									state: "completed",
									result: "succeeded",
								},
								{
									id: "build-stage",
									identifier: "Build",
									type: "Stage",
									name: "Build",
									state: "completed",
									result: "succeeded",
								},
							],
						}
					: { id: 123, status: "completed", result: "succeeded" },
			getPage: async () => ({ data: {}, continuationToken: null }),
			post: async () => ({}),
			checkAuth: async () => {},
			invalidateToken: () => {},
		};
		const build = await new BuildService(
			client,
			"test-org",
		).fetchBuildWithStages(123, "test-project");
		expect(build.stages).toHaveLength(1);
		expect(build.stages[0]?.state).toBe("passed");
		expect(build.collectionIssues).toBeUndefined();
	});

	test("policyArtifactId and policyEvaluationsUrl format preview url correctly", () => {
		const artifact = policyArtifactId("proj-guid", 1234);
		expect(artifact).toBe("vstfs:///CodeReview/CodeReviewId/proj-guid/1234");
		const url = policyEvaluationsUrl("org", "proj-guid", 1234);
		expect(url).toContain("api-version=7.1-preview.1");
		expect(url).toContain(
			"vstfs%3A%2F%2F%2FCodeReview%2FCodeReviewId%2Fproj-guid%2F1234",
		);
	});

	test("collects targeted PR with builds and metrics", async () => {
		const repoId = "repo-guid-1";
		const projectGuid = "proj-guid-1";
		const project = makeMockProject();

		const urlsCalled: string[] = [];
		const client: AdoPagedClient = {
			get: async (url) => {
				urlsCalled.push(url);
				if (url.includes("/pullrequests/101?")) {
					return {
						pullRequestId: 101,
						status: "active",
						title: "Active PR",
						creationDate: "2026-09-17T01:00:00Z",
						repository: {
							id: repoId,
							name: "repo-alpha",
							project: { id: projectGuid, name: project.name },
						},
					};
				}
				if (url.toLowerCase().includes("/pullrequests/101/threads")) {
					return {
						value: [
							{
								comments: [
									{ id: 1, isDeleted: false, commentType: "text" },
									{ id: 2, isDeleted: true, commentType: "text" },
									{ id: 3, isDeleted: false, commentType: "system" },
								],
							},
						],
					};
				}
				if (
					url.toLowerCase().includes("/pullrequests/101/iterations/2/changes")
				) {
					return {
						changeCounts: { Add: 3, Edit: 2 },
					};
				}
				if (url.toLowerCase().includes("/pullrequests/101/iterations")) {
					return {
						value: [
							{ id: 1, createdDate: "2026-09-17T01:00:00Z" },
							{ id: 2, createdDate: "2026-09-17T02:00:00Z" },
						],
					};
				}
				if (url.includes("/policy/evaluations")) {
					return {
						value: [
							{
								configuration: {
									id: 50,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Build Policy",
									},
									isBlocking: true,
									isEnabled: true,
								},
								context: { buildId: 888 },
							},
						],
					};
				}
				if (url.includes("/_apis/build/builds/888/timeline")) {
					return {
						records: [
							{
								id: "s1",
								type: "Stage",
								name: "Build",
								state: "completed",
								result: "succeeded",
							},
						],
					};
				}
				if (url.includes("/_apis/build/builds/888")) {
					return {
						id: 888,
						status: "completed",
						result: "succeeded",
						definition: { id: 10, name: "CI Build" },
					};
				}
				return { value: [] };
			},
			post: async () => ({ value: [] }),
			getPage: async (url) => {
				urlsCalled.push(url);
				return { data: { value: [] }, continuationToken: null };
			},
			checkAuth: async () => {},
			invalidateToken: () => {},
		};

		const result = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [
				{
					id: "pr-101",
					number: 101,
					repository: { id: repoId, name: "repo-alpha" },
				},
			],
		});

		expect(result.state).toBe("complete");
		expect(result.pulls).toHaveLength(1);
		expect(result.pulls[0]?.id).toBe(`ado:${project.id}:${repoId}:101`);
		expect(result.pulls[0]?.number).toBe(101);
		expect(result.pulls[0]?.title).toBe("Active PR");
		expect(result.pulls[0]?.comments).toBe(1);
		expect(result.pulls[0]?.filesChanged).toBe(5);
		expect(result.pulls[0]?.builds).toHaveLength(1);
		expect(result.pulls[0]?.builds[0]?.name).toBe("CI Build");
		expect(result.pulls[0]?.observedAt).toBe(1_789_632_000);
	});

	test("respects scoped project.repositories and reports error if scoped repo not found", async () => {
		const project = makeMockProject({ repositories: ["missing-repo"] });
		const client: Pick<AdoPagedClient, "getPage"> = {
			getPage: async () => ({
				data: {
					value: [
						{
							id: "guid-1",
							name: "actual-repo",
							project: { id: "p-guid", name: project.name },
						},
					],
				},
				continuationToken: null,
			}),
		};

		await expect(discoverRepositories(client, project)).rejects.toThrow(
			/missing-repo/i,
		);
	});

	test("handles per-PR detail failures gracefully as partial coverage", async () => {
		const repoId = "repo-guid-1";
		const project = makeMockProject();
		const client: AdoPagedClient = {
			get: async (url) => {
				if (url.includes("/pullrequests/202?")) {
					return {
						pullRequestId: 202,
						status: "active",
						title: "PR with failing details",
						repository: {
							id: repoId,
							name: "repo-alpha",
							project: { id: "proj-guid", name: project.name },
						},
					};
				}
				if (url.includes("/policy/evaluations")) {
					throw new AdoError(
						"bad_request",
						"policy evaluation unavailable",
						400,
					);
				}
				return { value: [] };
			},
			post: async () => ({}),
			getPage: async () => ({ data: { value: [] }, continuationToken: null }),
			checkAuth: async () => {},
			invalidateToken: () => {},
		};

		const result = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [
				{
					id: "pr-202",
					number: 202,
					repository: { id: repoId, name: "repo-alpha" },
				},
			],
		});

		expect(result.state).toBe("partial");
		expect(result.pulls).toHaveLength(1);
		expect(result.pulls[0]?.coverage).toBe("partial");
		expect(result.pulls[0]?.collectionIssues).toBeDefined();
		expect(result.pulls[0]?.collectionIssues?.[0]).toContain("policy");
		expect(result.message).toContain("#202:");
		expect(result.message).toContain("policy");
		expect(result.message).toContain("Collected 1 PR with partial coverage.");
	});

	test("propagates unauthenticated failure immediately", async () => {
		const project = makeMockProject();
		const client: AdoPagedClient = {
			get: async () => {
				throw new AdoError("unauthenticated", "az login required", 401);
			},
			post: async () => ({}),
			getPage: async () => {
				throw new AdoError("unauthenticated", "az login required", 401);
			},
			checkAuth: async () => {
				throw new AdoError("unauthenticated", "az login required", 401);
			},
			invalidateToken: () => {},
		};

		await expect(
			collectProjectPulls({
				project,
				client,
				now: 1_789_632_000,
				targets: [
					{
						id: "pr-1",
						number: 1,
						repository: { id: "repo-1", name: "app" },
					},
				],
			}),
		).rejects.toThrow("az login required");
	});

	test("short-circuits empty targets before provider auth and collapses duplicate targets", async () => {
		const project = makeMockProject();
		let authCalls = 0;
		const progress: [number, number][] = [];
		const emptyClient: AdoPagedClient = {
			checkAuth: async () => {
				authCalls++;
			},
			invalidateToken: () => {},
			get: async () => {
				throw new Error("should not fetch for empty targets");
			},
			post: async () => ({}),
			getPage: async () => ({ data: { value: [] }, continuationToken: null }),
		};
		const emptyRes = await collectProjectPulls({
			project,
			client: emptyClient,
			now: 1_789_632_000,
			targets: [],
			onProgress: async (done, total) => {
				progress.push([done, total]);
			},
		});
		expect(authCalls).toBe(0);
		expect(progress).toEqual([[0, 0]]);
		expect(emptyRes).toEqual({
			pulls: [],
			state: "complete",
			message: "Collected 0 PRs completely.",
		});

		let summaryFetches = 0;
		const dupProgress: [number, number][] = [];
		const dupClient: AdoPagedClient = {
			checkAuth: async () => {},
			invalidateToken: () => {},
			post: async () => ({}),
			getPage: async () => ({ data: { value: [] }, continuationToken: null }),
			get: async (url) => {
				if (url.includes("/pullrequests/42?")) {
					summaryFetches++;
					return {
						pullRequestId: 42,
						status: "active",
						title: "Dedup PR",
						creationDate: "2026-09-17T01:00:00Z",
						repository: {
							id: "repo-a",
							name: "alpha",
							project: { id: "proj-guid", name: project.name },
						},
					};
				}
				return { value: [] };
			},
		};
		const dupRes = await collectProjectPulls({
			project,
			client: dupClient,
			now: 1_789_632_000,
			targets: [
				{ id: "a1", number: 42, repository: { id: "repo-a", name: "alpha" } },
				{ id: "a2", number: 42, repository: { id: "REPO-A", name: "alpha" } },
			],
			onProgress: async (done, total) => {
				dupProgress.push([done, total]);
			},
		});
		expect(summaryFetches).toBe(1);
		expect(dupRes.pulls).toHaveLength(1);
		expect(dupProgress).toEqual([
			[0, 1],
			[1, 1],
		]);
	});

	test("keeps PRs with the same id in different repositories", async () => {
		const project = makeMockProject();
		const client: AdoPagedClient = {
			get: async (url) => {
				if (url.includes("/pullrequests/1?")) {
					const repoId = url.includes("repo-a") ? "repo-a" : "repo-b";
					return {
						pullRequestId: 1,
						status: "active",
						title: `PR in ${repoId}`,
						repository: {
							id: repoId,
							name: repoId,
							project: { id: "proj-guid", name: project.name },
						},
					};
				}
				return { value: [] };
			},
			post: async () => ({}),
			getPage: async () => ({ data: { value: [] }, continuationToken: null }),
			checkAuth: async () => {},
			invalidateToken: () => {},
		};
		const result = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [
				{ id: "a", number: 1, repository: { id: "repo-a", name: "repo-a" } },
				{ id: "b", number: 1, repository: { id: "repo-b", name: "repo-b" } },
			],
		});
		expect(result.pulls).toHaveLength(2);
		expect(new Set(result.pulls.map((p) => p.repository.id))).toEqual(
			new Set(["repo-a", "repo-b"]),
		);
	});

	test("follows repository continuation tokens and rejects cycles", async () => {
		const project = makeMockProject();
		const repoUrls: string[] = [];
		let repoPages = 0;
		const client: Pick<AdoPagedClient, "getPage"> = {
			getPage: async (url) => {
				repoUrls.push(url);
				repoPages++;
				if (repoPages === 1) {
					return {
						data: {
							value: [
								{
									id: "repo-a",
									name: "alpha",
									project: { id: "proj-guid", name: project.name },
								},
							],
						},
						continuationToken: "repos-2",
					};
				}
				expect(url).toContain("continuationToken=repos-2");
				return {
					data: {
						value: [
							{
								id: "repo-b",
								name: "beta",
								project: { id: "proj-guid", name: project.name },
							},
						],
					},
					continuationToken: null,
				};
			},
		};
		const repos = await discoverRepositories(client, project);
		expect(repoPages).toBe(2);
		expect(repos.map((r) => r.id)).toEqual(["repo-a", "repo-b"]);

		const looping: Pick<AdoPagedClient, "getPage"> = {
			getPage: async () => ({
				data: {
					value: [
						{
							id: "repo-a",
							name: "alpha",
							project: { id: "proj-guid", name: project.name },
						},
					],
				},
				continuationToken: "loop",
			}),
		};
		await expect(discoverRepositories(looping, project)).rejects.toThrow(
			/Repeated continuation token/,
		);
	});

	test("replaces an older policy build with a newer merge build and keeps required", async () => {
		const repoId = "repo-guid-1";
		const projectGuid = "proj-guid";
		const commit = "abc123";
		const project = makeMockProject();
		const client: AdoPagedClient = {
			get: async (url) => {
				if (url.includes("/pullrequests/101?")) {
					return {
						pullRequestId: 101,
						status: "active",
						title: "PR",
						lastMergeCommit: { commitId: commit },
						repository: {
							id: repoId,
							name: "repo-alpha",
							project: { id: projectGuid, name: project.name },
						},
					};
				}
				if (url.includes("/policy/evaluations")) {
					return {
						value: [
							{
								status: "approved",
								configuration: {
									id: 50,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Build",
									},
									isBlocking: true,
									isEnabled: true,
								},
								context: { buildId: 10 },
							},
							{
								status: "notApplicable",
								configuration: {
									id: 51,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Disabled Build",
									},
									isBlocking: true,
									isEnabled: true,
								},
								context: { buildId: 11 },
							},
							{
								configuration: {
									id: 52,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Off Build",
									},
									isBlocking: true,
									isEnabled: false,
								},
								context: { buildId: 12 },
							},
						],
					};
				}
				if (url.includes("/_apis/build/builds/10/timeline")) {
					return { records: [] };
				}
				if (url.includes("/_apis/build/builds/10")) {
					return {
						id: 10,
						status: "completed",
						result: "failed",
						definition: { id: 7, name: "CI" },
					};
				}
				if (url.includes("/_apis/build/builds/20/timeline")) {
					return {
						records: [
							{
								id: "s1",
								type: "Stage",
								name: "Build",
								state: "completed",
								result: "succeeded",
							},
						],
					};
				}
				if (url.includes("/_apis/build/builds/20")) {
					return {
						id: 20,
						status: "completed",
						result: "succeeded",
						definition: { id: 7, name: "CI" },
						sourceBranch: "refs/pull/101/merge",
						sourceVersion: commit,
						repository: { id: repoId },
					};
				}
				if (url.includes("/builds/11") || url.includes("/builds/12")) {
					throw new Error("should not fetch skipped policy builds");
				}
				return { value: [] };
			},
			post: async () => ({}),
			getPage: async (url) => {
				if (url.includes("/_apis/build/builds?")) {
					expect(url).toContain("maxBuildsPerDefinition=1");
					expect(url).toContain("queryOrder=queueTimeDescending");
					expect(url).toContain("%24top=100");
					return {
						data: {
							value: [
								{
									id: 20,
									definition: { id: 7, name: "CI" },
									sourceBranch: "refs/pull/101/merge",
									sourceVersion: commit,
									repository: { id: repoId },
								},
								{
									id: 30,
									definition: { id: 8, name: "Other" },
									sourceBranch: "refs/heads/main",
									sourceVersion: commit,
									repository: { id: repoId },
								},
								{
									id: 31,
									definition: { id: 9, name: "Foreign" },
									sourceBranch: "refs/pull/101/merge",
									sourceVersion: commit,
									repository: { id: "other-repo" },
								},
							],
						},
						continuationToken: null,
					};
				}
				return { data: { value: [] }, continuationToken: null };
			},
			checkAuth: async () => {},
			invalidateToken: () => {},
		};
		const result = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [
				{
					id: "pr-101",
					number: 101,
					repository: { id: repoId, name: "repo-alpha" },
				},
			],
		});
		expect(result.pulls[0]?.builds).toHaveLength(1);
		expect(result.pulls[0]?.builds[0]?.id).toBe("20");
		expect(result.pulls[0]?.builds[0]?.required).toBe(true);
		expect(result.pulls[0]?.builds[0]?.state).toBe("passed");
	});

	test.each([0, 888])(
		"distinguishes an unassigned build ID from a missing real build (%s)",
		async (buildId) => {
			const repoId = "repo-guid-1";
			const project = makeMockProject();
			const client: AdoPagedClient = {
				get: async (url) => {
					if (url.includes("/pullrequests/101?")) {
						return {
							pullRequestId: 101,
							status: "active",
							title: "PR",
							repository: {
								id: repoId,
								name: "repo-alpha",
								project: { id: "proj-guid", name: project.name },
							},
						};
					}
					if (url.includes("/policy/evaluations")) {
						return {
							value: [
								{
									configuration: {
										id: 50,
										type: {
											id: "0609b952-1397-4640-95ec-e00a01b2c241",
											displayName: "Build",
										},
										isBlocking: true,
										isEnabled: true,
									},
									status: "queued",
									context: { buildId },
								},
							],
						};
					}
					if (url.includes("/_apis/build/builds/0")) {
						throw new Error("Unassigned builds must not be requested");
					}
					if (url.includes("/_apis/build/builds/888")) {
						throw new AdoError("not_found", "not found: build 888", 404);
					}
					return { value: [] };
				},
				post: async () => ({}),
				getPage: async () => ({ data: { value: [] }, continuationToken: null }),
				checkAuth: async () => {},
				invalidateToken: () => {},
			};
			const result = await collectProjectPulls({
				project,
				client,
				now: 1_789_632_000,
				targets: [
					{
						id: "pr-101",
						number: 101,
						repository: { id: repoId, name: "repo-alpha" },
					},
				],
			});
			expect(result.state).toBe(buildId === 0 ? "complete" : "partial");
			expect(result.pulls[0]?.builds).toEqual([]);
			expect(result.pulls[0]?.policies[0]?.state).toBe("queued");
			if (buildId === 0)
				expect(result.pulls[0]?.collectionIssues ?? []).toEqual([]);
			else
				expect(result.pulls[0]?.collectionIssues).toContain(
					"Build 888 is unavailable",
				);
		},
	);

	test("records timeline failures except expected 404s on queued builds", async () => {
		const repoId = "repo-guid-1";
		const project = makeMockProject();
		const target = {
			id: "pr-101",
			number: 101,
			repository: { id: repoId, name: "repo-alpha" },
		};
		const prSummary = {
			pullRequestId: 101,
			status: "active",
			title: "PR",
			repository: {
				id: repoId,
				name: "repo-alpha",
				project: { id: "proj-guid", name: project.name },
			},
		};
		const client: AdoPagedClient = {
			get: async (url) => {
				if (url.includes("/pullrequests/101?")) return prSummary;
				if (url.includes("/policy/evaluations")) {
					return {
						value: [
							{
								configuration: {
									id: 1,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Build",
									},
									isBlocking: true,
									isEnabled: true,
								},
								context: { buildId: 1 },
							},
						],
					};
				}
				if (url.includes("/_apis/build/builds/1/timeline")) {
					throw new AdoError("server", "timeline failed", 500);
				}
				if (url.includes("/_apis/build/builds/1")) {
					return {
						id: 1,
						status: "completed",
						result: "succeeded",
						definition: { id: 1, name: "CI" },
					};
				}
				return { value: [] };
			},
			post: async () => ({}),
			getPage: async (url) => {
				if (url.includes("/_apis/build/builds?")) {
					throw new AdoError("bad_request", "merge list failed", 400);
				}
				return { data: { value: [] }, continuationToken: null };
			},
			checkAuth: async () => {},
			invalidateToken: () => {},
		};
		const failed = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [target],
		});
		expect(failed.state).toBe("partial");
		expect(
			failed.pulls[0]?.collectionIssues?.some((i) => i.includes("timeline")),
		).toBe(true);
		expect(
			failed.pulls[0]?.collectionIssues?.some((i) =>
				i.includes("Merge builds"),
			),
		).toBe(true);

		const queued: AdoPagedClient = {
			...client,
			get: async (url) => {
				if (url.includes("/pullrequests/101?")) return prSummary;
				if (url.includes("/policy/evaluations")) {
					return {
						value: [
							{
								configuration: {
									id: 1,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Build",
									},
									isBlocking: true,
									isEnabled: true,
								},
								context: { buildId: 2 },
							},
						],
					};
				}
				if (url.includes("/_apis/build/builds/2/timeline")) {
					throw new AdoError("not_found", "not found: timeline", 404);
				}
				if (url.includes("/_apis/build/builds/2")) {
					return {
						id: 2,
						status: "notStarted",
						definition: { id: 1, name: "CI" },
					};
				}
				return { value: [] };
			},
			getPage: async () => ({ data: { value: [] }, continuationToken: null }),
		};
		const waiting = await collectProjectPulls({
			project,
			client: queued,
			now: 1_789_632_000,
			targets: [target],
		});
		expect(
			waiting.pulls[0]?.collectionIssues?.some((i) => i.includes("timeline")),
		).toBeFalsy();
	});

	test("emits onProgress(0, total) and observes PRs after elapsed wall time", async () => {
		const repoId = "repo-guid-1";
		const project = makeMockProject();
		let nowMs = 1_700_000_000_000;
		const realNow = Date.now;
		Date.now = () => nowMs;
		const progress: [number, number][] = [];
		try {
			const client: AdoPagedClient = {
				get: async (url) => {
					if (url.includes("/pullrequests/101?")) {
						nowMs += 10000;
						return {
							pullRequestId: 101,
							status: "active",
							title: "PR",
							creationDate: "2026-09-17T01:00:00Z",
							repository: {
								id: repoId,
								name: "repo-alpha",
								project: { id: "proj-guid", name: project.name },
							},
						};
					}
					if (url.includes("/policy/evaluations")) nowMs += 5000;
					return { value: [] };
				},
				post: async () => ({}),
				getPage: async () => ({ data: { value: [] }, continuationToken: null }),
				checkAuth: async () => {
					nowMs += 60000;
				},
				invalidateToken: () => {},
			};
			const result = await collectProjectPulls({
				project,
				client,
				now: 1_789_632_000,
				targets: [
					{
						id: "pr-101",
						number: 101,
						repository: { id: repoId, name: "repo-alpha" },
					},
				],
				onProgress: async (done, total) => {
					progress.push([done, total]);
				},
			});
			expect(progress[0]).toEqual([0, 1]);
			expect(result.pulls[0]?.observedAt).toBe(1_789_632_000 + 75);
		} finally {
			Date.now = realNow;
		}
	});

	test("handles merge-requirement errors, thread/iteration failures, and build cache hits", async () => {
		const project = makeMockProject();
		const repoId = "repo-guid";
		const client: AdoPagedClient = {
			get: async (url) => {
				if (url.includes("/pullrequests/101")) {
					return {
						pullRequestId: 101,
						status: "active",
						title: "PR",
						creationDate: "2026-09-17T01:00:00Z",
						repository: {
							id: repoId,
							name: "repo-alpha",
							project: { id: "proj-guid", name: project.name },
						},
					};
				}
				if (url.includes("/threads") || url.includes("/iterations"))
					throw new Error("metrics unavailable");
				if (url.includes("/build/builds/99/timeline")) {
					return {
						records: [
							{
								id: "s1",
								type: "Stage",
								name: "Test",
								state: "completed",
								result: "succeeded",
							},
						],
					};
				}
				if (url.includes("/build/builds/99")) {
					return {
						id: 99,
						buildNumber: "20261120.1",
						status: "completed",
						result: "succeeded",
						definition: { id: 1, name: "CI" },
					};
				}
				return { value: [] };
			},
			post: async () => ({}),
			getPage: async (url) => {
				if (url.includes("/policy/configurations"))
					throw new Error("policy config unavailable");
				if (url.includes("/_apis/git/repositories?")) {
					return {
						data: {
							value: [
								{
									id: repoId,
									name: "repo-alpha",
									project: { id: "proj-guid", name: project.name },
								},
							],
						},
						continuationToken: null,
					};
				}
				if (url.includes("searchCriteria.status=active")) {
					return {
						data: {
							value: [
								{
									pullRequestId: 101,
									status: "active",
									title: "PR",
									creationDate: "2026-09-17T01:00:00Z",
									repository: { id: repoId, name: "repo-alpha" },
								},
							],
						},
						continuationToken: null,
					};
				}
				if (url.includes("/_apis/build/builds")) {
					return {
						data: {
							value: [
								{
									id: 99,
									buildNumber: "20261120.1",
									status: "completed",
									result: "succeeded",
									definition: { id: 1, name: "CI" },
								},
							],
						},
						continuationToken: "dup-token",
					};
				}
				return { data: { value: [] }, continuationToken: null };
			},
			checkAuth: async () => {},
			invalidateToken: () => {},
		};
		const result = await collectProjectPulls({
			project,
			client,
			now: 1_789_632_000,
			targets: [
				{
					id: "pr-1",
					projectId: project.id,
					number: 101,
					repository: { id: repoId, name: "repo-alpha" },
				} as never,
			],
		});
		expect(result.pulls).toHaveLength(1);

		const buildService = new BuildService(client, project.organization);
		const first = await buildService.fetchBuildWithStages(
			99,
			"proj-guid",
			true,
		);
		const second = await buildService.fetchBuildWithStages(
			99,
			"proj-guid",
			false,
		);
		expect(first.required).toBe(true);
		expect(second.required).toBe(false);

		const badTokenClient: AdoPagedClient = {
			...client,
			getPage: async () => ({ data: { value: [] }, continuationToken: "same" }),
		};
		await expect(
			discoverMergeRequirements(badTokenClient, project, [
				{ id: repoId, name: "repo-alpha", projectGuid: "proj-guid" },
			]),
		).rejects.toThrow("Policy configuration pagination repeated a token");
	});

	test("rejects target PRs whose returned identity changes", async () => {
		const project = makeMockProject();
		const client: AdoPagedClient = {
			get: async () => ({
				pullRequestId: 999,
				status: "active",
				title: "Wrong PR",
				creationDate: "2026-09-17T01:00:00Z",
				repository: { id: "other-repo", name: "other" },
			}),
			post: async () => ({}),
			getPage: async () => ({ data: { value: [] }, continuationToken: null }),
			checkAuth: async () => {},
			invalidateToken: () => {},
		};
		await expect(
			collectProjectPulls({
				project,
				client,
				now: 1_789_632_000,
				targets: [
					{
						id: "pr-1",
						projectId: project.id,
						number: 101,
						repository: { id: "repo-guid", name: "repo-alpha" },
					} as never,
				],
			}),
		).rejects.toThrow("Selected PR identity changed during collection");
	});

	test("wraps unexpected repository listing errors", async () => {
		await expect(
			discoverRepositories(
				{
					getPage: async () => {
						throw new Error("socket reset");
					},
				},
				makeMockProject(),
			),
		).rejects.toMatchObject({ kind: "bad_request" });
	});

	test("handles policy scope fallbacks, repeated tokens, and >1,000 merge requirements", async () => {
		const repo = { id: "repo-1", name: "app", projectGuid: "proj-1" };
		const pagedClient = (
			getPage: AdoPagedClient["getPage"],
		): AdoPagedClient => ({
			checkAuth: async () => {},
			invalidateToken: () => {},
			get: async () => ({ value: [] }),
			post: async () => ({}),
			getPage,
		});
		const gates = await discoverMergeRequirements(
			pagedClient(async () => ({
				data: {
					value: [
						{
							id: 1,
							isEnabled: true,
							isBlocking: true,
							type: { displayName: "Global policy" },
							settings: { scope: "not-an-array" },
						},
						{
							id: 2,
							isEnabled: true,
							isBlocking: true,
							type: { displayName: "All branches policy" },
							settings: { scope: [{ repositoryId: repo.id }] },
						},
					],
				},
				continuationToken: null,
			})),
			makeMockProject(),
			[repo],
		);
		expect(gates.map((g) => g.id)).toEqual(["policy-1", "policy-2"]);
		expect(gates[1]?.detail).toBe("All branches");

		await expect(
			discoverMergeRequirements(
				pagedClient(async () => ({
					data: { value: [] },
					continuationToken: "stuck-token",
				})),
				makeMockProject(),
				[repo],
			),
		).rejects.toThrow(/repeated a token/i);

		await expect(
			discoverMergeRequirements(
				pagedClient(async () => ({
					data: {
						value: Array.from({ length: 1001 }, (_, i) => ({
							id: i + 1,
							isEnabled: true,
							isBlocking: true,
							type: { displayName: `Policy ${i + 1}` },
							settings: { scope: [{ repositoryId: repo.id }] },
						})),
					},
					continuationToken: null,
				})),
				makeMockProject(),
				[repo],
			),
		).rejects.toThrow(/1,000 merge requirements/i);
	});

	test("BuildService reuses cached timeline while preserving caller required flag", async () => {
		let getCalls = 0;
		const client: AdoPagedClient = {
			checkAuth: async () => {},
			invalidateToken: () => {},
			post: async () => ({}),
			getPage: async () => ({ data: {}, continuationToken: null }),
			get: async (url) => {
				getCalls++;
				return url.includes("/timeline")
					? {
							records: [
								{
									id: "s1",
									type: "Stage",
									name: "Build",
									state: "completed",
									result: "succeeded",
								},
							],
						}
					: { id: 77, status: "completed", result: "succeeded" };
			},
		};
		const service = new BuildService(client, "test-org");
		const first = await service.fetchBuildWithStages(77, "proj-1", true);
		const second = await service.fetchBuildWithStages(77, "proj-1", false);
		expect(getCalls).toBe(2);
		expect(first.required).toBe(true);
		expect(second.required).toBe(false);
		expect(second.stages).toHaveLength(1);
	});

	test("handles partial status, build, merge-paging, metric, and merge-requirement failures and rejects target mismatch", async () => {
		const repoId = "repo-guid-1";
		const project = makeMockProject();
		const target = {
			id: "selected",
			number: 101,
			repository: { id: repoId, name: "repo-alpha" },
		};
		const rawPr = {
			pullRequestId: 101,
			status: "active",
			title: "PR 101",
			creationDate: "2026-09-17T01:00:00Z",
			lastMergeCommit: { commitId: "expected-sha" },
			repository: {
				id: repoId,
				name: "repo-alpha",
				project: { id: "proj-guid", name: project.name },
			},
		};

		// Mismatched summary identity fails fast.
		await expect(
			collectProjectPulls({
				project,
				now: 1_789_632_000,
				targets: [target],
				client: {
					checkAuth: async () => {},
					invalidateToken: () => {},
					post: async () => ({}),
					getPage: async () => ({
						data: { value: [] },
						continuationToken: null,
					}),
					get: async () => ({ ...rawPr, pullRequestId: 999 }),
				},
			}),
		).rejects.toThrow(/identity changed/i);

		let mergePage = 0;
		const resilientClient: AdoPagedClient = {
			checkAuth: async () => {},
			invalidateToken: () => {},
			post: async () => ({}),
			get: async (url) => {
				if (url.includes("/pullrequests/101?")) return rawPr;
				if (url.includes("/policy/evaluations")) {
					return {
						value: [
							{
								configuration: {
									id: 1,
									type: {
										id: "0609b952-1397-4640-95ec-e00a01b2c241",
										displayName: "Policy Build",
									},
									isBlocking: true,
									isEnabled: true,
								},
								context: { buildId: 501 },
							},
						],
					};
				}
				if (url.includes("/statuses")) {
					throw new AdoError("server", "statuses 500", 500);
				}
				if (url.includes("/_apis/build/builds/501")) {
					throw new AdoError("server", "build 501 failed", 500);
				}
				if (url.includes("/_apis/build/builds/502")) {
					throw new AdoError("server", "build 502 stages failed", 500);
				}
				if (url.includes("/threads") || url.includes("/iterations")) {
					throw new AdoError("server", "metrics unavailable", 500);
				}
				return { value: [] };
			},
			getPage: async (url) => {
				if (url.includes("/_apis/policy/configurations")) {
					throw new AdoError("server", "policies unavailable", 500);
				}
				if (url.includes("/_apis/build/builds?")) {
					mergePage++;
					if (mergePage === 1) {
						return {
							data: {
								value: [
									{
										id: 500,
										definition: { id: 1, name: "Stale Commit Build" },
										sourceBranch: "refs/pull/101/merge",
										sourceVersion: "old-sha",
										repository: { id: repoId },
									},
									{
										id: 502,
										definition: { id: 2, name: "Failing Merge Build" },
										sourceBranch: "refs/pull/101/merge",
										sourceVersion: "expected-sha",
										repository: { id: repoId },
									},
								],
							},
							continuationToken: "repeat-token",
						};
					}
					return {
						data: { value: [] },
						continuationToken: "repeat-token",
					};
				}
				return { data: { value: [] }, continuationToken: null };
			},
		};

		const result = await collectProjectPulls({
			project,
			client: resilientClient,
			now: 1_789_632_000,
			targets: [target],
		});
		expect(result.state).toBe("partial");
		expect(result.pulls).toHaveLength(1);
		const issues = result.pulls[0]?.collectionIssues ?? [];
		expect(issues.some((i) => i.includes("Statuses unavailable"))).toBe(true);
		expect(issues.some((i) => i.includes("Failed to fetch build 501"))).toBe(
			true,
		);
		expect(
			issues.some((i) => i.includes("Failed to fetch stages for build 502")),
		).toBe(true);
		expect(
			issues.some((i) => i.includes("repeated a continuation token")),
		).toBe(true);
		expect(result.message).toContain("policies unavailable");
		expect(result.pulls[0]?.comments).toBeNull();
		expect(result.pulls[0]?.filesChanged).toBeNull();
	});
});

describe("importRepositoryPull and history helpers", () => {
	test("importRepositoryPull validates scope and PR number", async () => {
		const project = makeMockProject();
		const repo = { id: "repo-1", name: "repo-alpha", projectGuid: "proj-guid" };
		const client: Pick<AdoPagedClient, "get"> = {
			get: async () => ({
				pullRequestId: 5,
				status: "active",
				title: "Imported",
				creationDate: "2026-09-17T01:00:00Z",
				repository: {
					id: "repo-1",
					name: "repo-alpha",
					project: { id: "proj-guid", name: project.name },
				},
			}),
		};
		await expect(
			importRepositoryPull(client, project, repo, 0, 1_789_632_000),
		).rejects.toThrow("Explicit PR import requires");
		const pr = await importRepositoryPull(
			client,
			project,
			repo,
			5,
			1_789_632_000,
		);
		expect(pr.number).toBe(5);
	});

	test("discoverRepositoryPulls rejects invalid dates and repeated PR IDs", async () => {
		const project = makeMockProject();
		const repo = { id: "repo-1", name: "repo-alpha", projectGuid: "proj-guid" };
		const badDateClient: Pick<AdoPagedClient, "getPage"> = {
			getPage: async () => ({
				data: {
					value: [
						{
							pullRequestId: 1,
							status: "active",
							title: "Bad date",
							creationDate: "not-a-date",
							repository: { id: "repo-1", name: "repo-alpha" },
						},
					],
				},
				continuationToken: null,
			}),
		};
		await expect(
			discoverRepositoryPulls(badDateClient, project, repo, 2000, 0).next(),
		).rejects.toThrow("PR creation date is missing or invalid");

		const dupClient: Pick<AdoPagedClient, "getPage"> = {
			getPage: async () => ({
				data: {
					value: [
						{
							pullRequestId: 1,
							status: "active",
							title: "PR 1",
							creationDate: "2026-09-17T01:00:00Z",
							repository: { id: "repo-1", name: "repo-alpha" },
						},
						{
							pullRequestId: 1,
							status: "active",
							title: "PR 1 dup",
							creationDate: "2026-09-17T01:00:00Z",
							repository: { id: "repo-1", name: "repo-alpha" },
						},
					],
				},
				continuationToken: null,
			}),
		};
		await expect(
			discoverRepositoryPulls(dupClient, project, repo, 2000, 0).next(),
		).rejects.toThrow("Repeated PR while paging repository history");
	});
});
