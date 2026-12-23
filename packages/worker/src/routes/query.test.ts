import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	canonicalJson,
	decisionState,
	JEV_MODEL,
	JEV_RUBRIC,
} from "@signoff/domain/ai-readiness";
import {
	canonicalObservationKey,
	makeWatchRef,
} from "@signoff/domain/monitoring";
import {
	jobHistorySchema,
	observationListSchema,
	pullDetailSchema,
	pullListSchema,
	repoListSchema,
} from "@signoff/domain/query";
import { Hono } from "hono";
import app from "../index";
import { addObservation, removeObservation } from "../monitoring/observations";
import {
	parseQuery,
	queryCollector,
	queryObservations,
	queryPulls,
	queryRepos,
} from "../monitoring/query";
import { claimJob, failJob } from "../monitoring/scheduler";
import { PR_TEST_NOW, seedProject, seedPull } from "../test/pr-fixture";
import { createSqliteD1, type SqliteD1 } from "../test/sqlite-d1";
import type { AppEnv } from "../types";
import { queryRoutes } from "./query";

let sqlite: SqliteD1;
beforeEach(() => {
	sqlite = createSqliteD1();
});
afterEach(() => sqlite.close());
function request(
	path: string,
	method = "GET",
	body?: unknown,
	host = "localhost",
) {
	return app.request(
		`http://${host}${path}`,
		{
			method,
			headers: { host, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		},
		{ DB: sqlite.db, SIGNOFF_LOCAL_TRUST: "1", SIGNOFF_DEMO_MODE: "1" },
	);
}
function seed() {
	const project = seedProject(sqlite, { repositories: [] });
	const pull = seedPull(sqlite);
	return { project, pull };
}

describe("v1 cache queries", () => {
	test.each(["merged", "closed"] as const)(
		"%s combines with watched membership until explicit removal",
		async (state) => {
			const { project, pull } = seed();
			const { observation } = await addObservation(
				sqlite.db,
				"cli",
				{ pullId: pull.id },
				PR_TEST_NOW,
			);
			seedPull(sqlite, { ...pull, state });
			sqlite.raw
				.query(
					"UPDATE pr_observations SET active=0,stopped_at=?,stop_reason=? WHERE id=?",
				)
				.run(
					PR_TEST_NOW + 1,
					state === "merged" ? "completed" : "abandoned",
					observation.id,
				);
			const list = async (watching: boolean) =>
				pullListSchema.parse(
					await (
						await request(
							`/api/query/v1/prs?state=${state}&watching=${watching}`,
						)
					).json(),
				);
			expect((await list(true)).data.map((p) => p.id)).toEqual([pull.id]);
			expect((await list(false)).data).toEqual([]);
			const watches = observationListSchema.parse(
				await (await request("/api/query/v1/observations")).json(),
			);
			expect(watches.data.map((item) => item.watch.id)).toEqual([
				observation.id,
			]);
			expect(
				(await queryCollector(sqlite.db, "cli", PR_TEST_NOW + 2)).watching,
			).toBe(0);
			const catalogue = repoListSchema.parse(
				await (await request("/api/query/v1/repos")).json(),
			);
			expect(
				catalogue.data.find((r) => r.project.id === project.id)?.counts
					.watching,
			).toBe(1);
			await removeObservation(
				sqlite.db,
				"cli",
				observation.id,
				observation.generation,
				PR_TEST_NOW + 3,
			);
			expect((await list(true)).data).toEqual([]);
			expect((await list(false)).data.map((p) => p.id)).toEqual([pull.id]);
			expect(
				observationListSchema.parse(
					await (await request("/api/query/v1/observations")).json(),
				).data,
			).toEqual([]);
			expect(
				observationListSchema.parse(
					await (
						await request("/api/query/v1/observations?includeStopped=true")
					).json(),
				).data[0]?.watch.stopReason,
			).toBe("manual");
		},
	);
	test("history retains successive attempts and paginates without duplicates while new jobs arrive", async () => {
		const { project, pull } = seed();
		const observation = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: pull.id },
			PR_TEST_NOW,
		);
		sqlite.raw.query("DELETE FROM collection_jobs").run();
		const insert = (
			id: string,
			source = "cli",
			lane = 0,
			state = "complete",
			kind = "details",
		) =>
			sqlite.raw
				.query(
					`INSERT INTO collection_jobs(id,project_id,revision,source,state,requested_at,updated_at,completed_at,kind,summary_only,observation_id,observation_generation,message)
			VALUES(?,?,1,?,?,?,?,?,?,?,?,1,?)`,
				)
				.run(
					id,
					project.id,
					source,
					state,
					PR_TEST_NOW,
					PR_TEST_NOW + 1,
					PR_TEST_NOW + 1,
					kind,
					lane,
					observation.observation.id,
					`Task ${id}`,
				);
		for (let i = 0; i < 55; i++) insert(`job-${String(i).padStart(3, "0")}`);
		insert("sample-only", "demo");
		insert("checks-failure", "cli", 0, "failed");
		insert("discovery-partial", "cli", 0, "partial", "list");
		const read = async (query = "") =>
			jobHistorySchema.parse(
				await (await request(`/api/query/v1/jobs?source=live${query}`)).json(),
			);
		const first = await read();
		expect(first.data).toHaveLength(50);
		expect(first.data[0]).toMatchObject({
			id: "job-054",
			projectName: project.name,
			target: { number: pull.number },
		});
		insert("zz-new-arrival");
		const second = await read(
			`&cursor=${encodeURIComponent(first.nextCursor!)}`,
		);
		expect(second.data).toHaveLength(7);
		expect(second.nextCursor).toBeNull();
		expect(
			new Set([...first.data, ...second.data].map((job) => job.id)).size,
		).toBe(57);
		expect(
			(await read("&lane=checks&outcome=issues")).data.map((job) => job.id),
		).toEqual(["checks-failure"]);
		expect((await read("&lane=discover")).data.map((job) => job.id)).toEqual([
			"discovery-partial",
		]);
		expect((await read("&lane=checks&outcome=issues")).data).toHaveLength(1);
		const sample = jobHistorySchema.parse(
			await (await request("/api/query/v1/jobs?source=sample")).json(),
		);
		expect(sample.data.map((job) => job.id)).toEqual(["sample-only"]);
		for (const query of [
			"cursor=bad",
			`source=sample&cursor=${encodeURIComponent(first.nextCursor!)}`,
			`lane=discover&cursor=${encodeURIComponent(first.nextCursor!)}`,
			"lane=invalid",
		]) {
			expect((await request(`/api/query/v1/jobs?${query}`)).status).toBe(400);
		}
		await removeObservation(
			sqlite.db,
			"cli",
			observation.observation.id,
			observation.observation.generation,
			PR_TEST_NOW + 10,
		);
		const current = await queryCollector(sqlite.db, "cli", PR_TEST_NOW + 11);
		expect(current.jobs.some((job) => job.kind === "refresh")).toBe(false);
		expect(
			(await read("&lane=checks&outcome=issues")).data.map((job) => job.id),
		).toEqual(["checks-failure"]);
	});
	test("jobs retain request order and identity as queued and running tasks finish", async () => {
		const { project } = seed();
		const states = [
			"queued",
			"running",
			"auth_required",
			"complete",
			"failed",
			"partial",
			"canceled",
		];
		for (const [index, state] of states.entries()) {
			sqlite.raw
				.query(
					`INSERT INTO collection_jobs(id,project_id,revision,source,state,requested_at,updated_at,kind,message) VALUES(?,?,1,'cli',?,?,?,'details',?)`,
				)
				.run(
					`task-${index}`,
					project.id,
					state,
					PR_TEST_NOW + index,
					PR_TEST_NOW + index,
					state,
				);
		}
		const read = async (query = "") =>
			jobHistorySchema.parse(
				await (await request(`/api/query/v1/jobs?source=live${query}`)).json(),
			);
		const before = await read();
		expect(before.data.map((job) => job.state)).toEqual([
			"canceled",
			"partial",
			"failed",
			"succeeded",
			"auth_required",
			"running",
			"queued",
		]);
		expect(
			(await read("&outcome=issues")).data.map((job) => job.state),
		).toEqual(["partial", "failed", "auth_required"]);
		sqlite.raw
			.query(
				"UPDATE collection_jobs SET state='complete',completed_at=?,updated_at=? WHERE state IN ('running','queued')",
			)
			.run(PR_TEST_NOW + 20, PR_TEST_NOW + 20);
		const after = await read();
		expect(after.data.map((job) => job.id)).toEqual(
			before.data.map((job) => job.id),
		);
		expect(after.data.filter((job) => job.state === "succeeded")).toHaveLength(
			3,
		);
	});
	test("cached build expiry is preserved in the shared API's policies, readiness, and requirements", async () => {
		seedProject(sqlite, {
			repositories: [],
		});
		const pull = seedPull(sqlite, {
			draft: false,
			mergeable: "clear",
			requiredApprovals: 0,
			reviewers: [],
			builds: [],
			policies: [
				{
					id: "build-policy",
					name: "PR validation",
					kind: "build",
					definitionId: "42",
					expired: true,
					state: "failed",
					required: true,
					detail: "Queue a fresh build",
					owner: "Maintainers",
				},
			],
		});
		const detail = pullDetailSchema.parse(
			await (await request(`/api/query/v1/prs/${pull.id}`)).json(),
		).data;
		expect(detail.policies[0]?.expired).toBe(true);
		expect(detail.readiness.status).toBe("not_watched");

		expect(
			detail.requirements.find((gate) => gate.id === "build:42"),
		).toMatchObject({ state: "failed" });
	});
	test("collector previews retain unresolved check failures through high-volume status success and clear them after recovery", async () => {
		const { project, pull } = seed();
		await addObservation(sqlite.db, "cli", { pullId: pull.id }, PR_TEST_NOW);
		const claim = (await claimJob(sqlite.db, PR_TEST_NOW))!;
		await failJob(
			sqlite.db,
			claim.job.id,
			claim.leaseToken,
			"unavailable",
			"Policies unavailable",
			PR_TEST_NOW + 1,
		);
		const insert = sqlite.raw.query(
			`INSERT INTO collection_jobs(id,project_id,revision,source,state,kind,requested_at,updated_at,completed_at,summary_only,observation_id,observation_generation,message) VALUES(?,?,?,'cli',?,'details',?,?,?,?,?,?,?)`,
		);
		for (let i = 0; i < 225; i++) {
			const timestamp = PR_TEST_NOW + 2 + Math.floor(i / 25) * 30;
			insert.run(
				`status-${i}`,
				project.id,
				project.revision,
				"complete",
				timestamp,
				timestamp,
				timestamp,
				1,
				claim.observation!.id,
				claim.observation!.generation,
				"State checked",
			);
		}
		const status = await queryCollector(sqlite.db, "cli", PR_TEST_NOW + 250);
		expect(
			status.jobs.some(
				(job) => job.id === claim.job.id && job.state === "failed",
			),
		).toBe(true);
		// Same watch, different lane: only a successful checks retry supersedes this failure.
		insert.run(
			"check-recovery",
			project.id,
			project.revision,
			"complete",
			PR_TEST_NOW + 260,
			PR_TEST_NOW + 261,
			PR_TEST_NOW + 261,
			0,
			claim.observation!.id,
			claim.observation!.generation,
			"Checks recovered",
		);
		const recovered = await queryCollector(sqlite.db, "cli", PR_TEST_NOW + 261);
		expect(recovered.jobs.some((job) => job.id === claim.job.id)).toBe(false);
		expect(recovered.jobs.some((job) => job.id === "check-recovery")).toBe(
			true,
		);
	});
	test("summary and check freshness remain separate, with no false clock skew within a second", async () => {
		seedProject(sqlite, { repositories: [] });
		seedPull(sqlite, {
			summaryObservedAt: PR_TEST_NOW - 100.125,
			observedAt: PR_TEST_NOW,
			checksObservedAt: PR_TEST_NOW,
		});
		const query = () =>
			queryPulls(
				sqlite.db,
				"cli",
				parseQuery(new URLSearchParams()),
				PR_TEST_NOW,
			);
		const result = await query();
		expect(result.data[0]?.freshness).toMatchObject({
			listObservedAt: new Date((PR_TEST_NOW - 100.125) * 1000).toISOString(),
			checksObservedAt: new Date(PR_TEST_NOW * 1000).toISOString(),
			ageSeconds: { list: 100, checks: 0 },
			clockSkew: false,
		});
		sqlite.raw
			.query(
				"UPDATE pull_requests SET snapshot=json_set(snapshot,'$.summaryObservedAt',?)",
			)
			.run(PR_TEST_NOW + 0.5);
		expect((await query()).data[0]?.freshness.clockSkew).toBe(false);
	});
	test("collector exposes the published source revision, independent of heartbeat and queue progress", async () => {
		const { pull } = seed();
		const status = async (source = "live") => {
			const response = await request(
				`/api/query/v1/collector?source=${source}`,
			);
			expect(response.status).toBe(200);
			return (await response.json()) as {
				dataRevision: string;
				watching: number;
			};
		};
		const initial = await status();
		expect(initial.dataRevision).toMatch(/^\d+$/);
		const list = pullListSchema.parse(
			await (await request("/api/query/v1/prs")).json(),
		);
		expect(initial.dataRevision).toBe(list.dataRevision);
		const sample = await status("sample");
		const added = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: pull.id },
			PR_TEST_NOW,
		);
		const watched = await status();
		expect(watched.dataRevision).not.toBe(initial.dataRevision);
		expect(watched.watching).toBe(1);
		sqlite.raw
			.query(
				"INSERT INTO collector_heartbeat(id,last_seen_at,state,message) VALUES(1,?,'ready','Collecting')",
			)
			.run(PR_TEST_NOW);
		sqlite.raw
			.query(
				"UPDATE collection_jobs SET completed_pulls=1,updated_at=? WHERE id=?",
			)
			.run(PR_TEST_NOW + 1, added.job!.id);
		expect((await status()).dataRevision).toBe(watched.dataRevision);
		seedPull(sqlite, {
			...pull,
			title: "Newly published status",
			checksObservedAt: PR_TEST_NOW + 1,
		});
		const published = await status();
		expect(published.dataRevision).not.toBe(watched.dataRevision);
		await removeObservation(
			sqlite.db,
			"cli",
			added.observation.id,
			1,
			PR_TEST_NOW + 2,
		);
		const removed = await status();
		expect(removed.dataRevision).not.toBe(published.dataRevision);
		expect(removed.watching).toBe(0);
		expect((await status("sample")).dataRevision).toBe(sample.dataRevision);
	});
	test.each([{ projectKey: "Zulu" }, { organization: "zulu-org" }])(
		"PR output matches the complete current observation identity after %j",
		async (changes) => {
			const project = seedProject(sqlite, {
				organization: "alpha-org",
				projectKey: "Alpha",
				repositories: [],
			});
			const pull = seedPull(sqlite);
			const original = await addObservation(
				sqlite.db,
				"cli",
				{ pullId: pull.id },
				PR_TEST_NOW,
			);
			expect(
				(
					await request(`/api/projects/${project.id}`, "PATCH", {
						revision: project.revision,
						...changes,
					})
				).status,
			).toBe(200);
			// The stable repo/PR IDs can recur when discovery fills the new project scope.
			seedPull(sqlite, pull);
			const detail = async () =>
				pullDetailSchema.parse(
					await (await request(`/api/query/v1/prs/${pull.id}`)).json(),
				).data;
			const list = async (watching: boolean) =>
				pullListSchema.parse(
					await (
						await request(`/api/query/v1/prs?watching=${watching}`)
					).json(),
				);
			expect((await detail()).observation).toBeNull();
			expect((await list(false)).data[0]?.observation).toBeNull();
			expect((await list(true)).page.total).toBe(0);
			const current = await addObservation(
				sqlite.db,
				"cli",
				{ pullId: pull.id },
				PR_TEST_NOW + 1,
			);
			expect(current.observation.id).not.toBe(original.observation.id);
			for (const item of [await detail(), ...(await list(true)).data])
				expect(item.observation).toMatchObject({
					id: current.observation.id,
					active: true,
					ref: changes,
				});
			expect((await list(true)).page.total).toBe(1);
			await removeObservation(
				sqlite.db,
				"cli",
				current.observation.id,
				current.observation.generation,
				PR_TEST_NOW + 2,
			);
			expect((await detail()).observation).toMatchObject({
				id: current.observation.id,
				active: false,
				stopReason: "manual",
			});
		},
	);
	test.each([false, true])(
		"catalog aliases resolve configured scopes without hiding genuinely unresolved repositories (%s)",
		async (includeUnresolved) => {
			seedProject(sqlite, {
				repositories: ["Éditeur", ...(includeUnresolved ? ["unresolved"] : [])],
			});
			const pull = seedPull(sqlite, {
				repository: { id: "repo-1", name: "new-name" },
			});
			sqlite.raw
				.query(
					"UPDATE workbench_repositories SET aliases_json=?,discovery_state='complete'",
				)
				.run(JSON.stringify(["repo-1", "éditeur", "new-name"]));
			const response = repoListSchema.parse(
				await (await request("/api/query/v1/repos")).json(),
			);
			expect(response.page.total).toBe(includeUnresolved ? 2 : 1);
			expect(
				response.data.filter((repo) => repo.identityResolved),
			).toHaveLength(1);
			expect(response.coverage.state).toBe(
				includeUnresolved ? "partial" : "complete",
			);
			if (includeUnresolved)
				expect(
					response.data.find((repo) => !repo.identityResolved),
				).toMatchObject({
					repository: { id: null, name: "unresolved" },
				});
			const filtered = repoListSchema.parse(
				await (
					await request(
						`/api/query/v1/repos?${new URLSearchParams({ repo: "https://dev.azure.com/test-org/Platform/_git/%C3%89DITEUR" })}`,
					)
				).json(),
			);
			expect(filtered.data.map((repo) => repo.repository.id)).toEqual([
				"repo-1",
			]);
			expect(filtered.data[0]?.counts.open).toBe(1);
			expect(
				pullDetailSchema.parse(
					await (await request(`/api/query/v1/prs/${pull.id}`)).json(),
				).coverage.state,
			).toBe(includeUnresolved ? "partial" : "complete");
		},
	);
	test("internal project filters isolate retained watches after deleting and re-registering an external project", async () => {
		const { project, pull } = seed();
		await addObservation(sqlite.db, "cli", { pullId: pull.id }, PR_TEST_NOW);
		expect(
			(
				await request(`/api/projects/${project.id}`, "DELETE", {
					revision: project.revision,
				})
			).status,
		).toBe(200);
		const replacement = seedProject(sqlite, { ...project, id: "replacement" });
		const current = seedPull(sqlite, {
			...pull,
			id: "replacement-pull",
			projectId: replacement.id,
			number: 2,
			externalId: "2",
		});
		await addObservation(sqlite.db, "cli", { pullId: current.id }, PR_TEST_NOW);
		for (const field of ["projectId", "project"]) {
			for (const id of [project.id, replacement.id]) {
				const filters = new URLSearchParams({
					includeStopped: "true",
					[field]: id,
				});
				const result = observationListSchema.parse(
					await (await request(`/api/query/v1/observations?${filters}`)).json(),
				);
				expect(result.data.map((o) => o.pr.project.signoffId)).toEqual([id]);
				expect(result.page.total).toBe(1);
			}
		}
	});
	test("watch pages hydrate only selected snapshots even with substantial stopped history", async () => {
		const { project, pull } = seed();
		const insert = sqlite.raw.query(`INSERT INTO pr_observations
      (id,identity,activation_token,source,project_id,ref_json,pull_id,generation,active,added_at,stopped_at,stop_reason)
      VALUES(?,?,?,'cli',?,?,?,1,?,?,?,?)`);
		sqlite.raw.transaction(() => {
			for (let number = 1; number <= 1500; number++) {
				const active = number <= 25;
				const cached = seedPull(sqlite, {
					...pull,
					id: `watched-${number}`,
					number,
					externalId: String(number),
					state: active ? "open" : "merged",
				});
				const ref = makeWatchRef(project, cached.repository, number);
				insert.run(
					`watch-${number}`,
					canonicalObservationKey("cli", ref),
					`token-${number}`,
					project.id,
					JSON.stringify(ref),
					cached.id,
					Number(active),
					PR_TEST_NOW - 100,
					active ? null : PR_TEST_NOW,
					active ? null : "completed",
				);
			}
		})();
		let snapshotsRead = 0;
		const db = {
			prepare: sqlite.db.prepare.bind(sqlite.db),
			batch: async <T>(statements: D1PreparedStatement[]) => {
				const result = await sqlite.db.batch<T>(statements);
				snapshotsRead += result
					.flatMap((r) => r.results)
					.filter(
						(r) =>
							typeof r === "object" &&
							r !== null &&
							"snapshot" in r &&
							r.snapshot !== null,
					).length;
				return result;
			},
		};
		for (const [query, total, hydrated] of [
			["pending=true&limit=20", 0, 0],
			["limit=20", 1500, 20],
			["limit=20&page=2", 1500, 20],
			["includeStopped=true&limit=20&page=2", 1500, 20],
		] as const) {
			snapshotsRead = 0;
			const response = await queryObservations(
				db,
				"cli",
				parseQuery(new URLSearchParams(query)),
				PR_TEST_NOW,
			);
			expect(observationListSchema.parse(response).page.total).toBe(total);
			expect(snapshotsRead).toBe(hydrated);
		}
		snapshotsRead = 0;
		const lookup = await queryObservations(
			db,
			"cli",
			parseQuery(new URLSearchParams()),
			PR_TEST_NOW,
			{ pullId: "watched-1500" },
		);
		expect(lookup.data).toMatchObject({
			watch: { id: "watch-1500", active: false },
		});
		expect(snapshotsRead).toBe(1);
	});
	test("Unicode project and repository references agree across discovery, watches, lookup and scope filters", async () => {
		seedProject(sqlite, {
			organization: "test-org",
			projectKey: "Équipe",
			repositories: ["Éditeur"],
		});
		const pull = seedPull(sqlite, {
			draft: true,
			repository: { id: "repo-1", name: "Éditeur" },
		});
		sqlite.raw
			.query("UPDATE workbench_repositories SET aliases_json=?")
			.run(JSON.stringify(["Παλαιό"]));
		for (const name of ["Éditeur", "éditeur", "ÉDITEUR", "παλαιό", "repo-1"]) {
			const repositoryUrl = `https://dev.azure.com/TEST-ORG/${encodeURIComponent("ÉQUIPE")}/_git/${encodeURIComponent(name)}`;
			const url = `${repositoryUrl}/pullrequest/${pull.number}`;
			expect(
				(
					await request("/api/commands/v1/discover", "POST", {
						source: "live",
						repositoryUrl,
					})
				).status,
			).toBe(202);
			const added = await request("/api/commands/v1/observations", "POST", {
				source: "live",
				refs: [{ url }],
			});
			expect(await added.json()).toMatchObject({
				results: [
					{
						status: name === "Éditeur" ? "added" : "already_observed",
						observation: { pullId: pull.id },
					},
				],
			});
			for (const target of [{ url }, { repositoryUrl }])
				expect(
					(
						await request("/api/commands/v1/refresh", "POST", {
							source: "live",
							target,
						})
					).status,
				).toBe(202);
			const lookup = new URLSearchParams({
				repositoryUrl,
				number: String(pull.number),
			});
			for (const path of ["prs", "observations"])
				expect(
					(await request(`/api/query/v1/${path}/lookup?${lookup}`)).status,
				).toBe(200);
			const scopes: Record<string, string>[] = [
				{ repo: repositoryUrl },
				{ project: "équipe" },
				{ project: "ÉQUIPE" },
				{ repositoryId: pull.repository.id.toUpperCase() },
			];
			for (const scope of scopes) {
				const filters = new URLSearchParams({ draft: "include", ...scope });
				const response = await request(`/api/query/v1/prs?${filters}`);
				expect(
					pullListSchema.parse(await response.json()).data.map((p) => p.id),
				).toEqual([pull.id]);
				expect(
					repoListSchema.parse(
						await (await request(`/api/query/v1/repos?${filters}`)).json(),
					).data,
				).toHaveLength(1);
				expect(
					observationListSchema.parse(
						await (
							await request(`/api/query/v1/observations?${filters}`)
						).json(),
					).data,
				).toHaveLength(1);
			}
		}
		expect(
			sqlite.raw.query("SELECT COUNT(*) total FROM pr_observations").get(),
		).toEqual({ total: 1 });
		expect(
			sqlite.raw.query("SELECT COUNT(*) total FROM collection_jobs").get(),
		).toEqual({ total: 2 });
		// Metadata-only command/query handling never starts the queued provider work.
		expect(
			sqlite.raw
				.query(
					"SELECT COUNT(*) total FROM collection_jobs WHERE state<>'queued'",
				)
				.get(),
		).toEqual({ total: 0 });
	});
	test("watch pages retry concurrent retirement, while existing cursors reject a changed revision", async () => {
		const { pull } = seed();
		await addObservation(sqlite.db, "cli", { pullId: pull.id }, PR_TEST_NOW);
		const other = seedPull(sqlite, {
			...pull,
			id: "other",
			number: 2,
			externalId: "2",
		});
		await addObservation(sqlite.db, "cli", { pullId: other.id }, PR_TEST_NOW);
		const first = observationListSchema.parse(
			await queryObservations(
				sqlite.db,
				"cli",
				parseQuery(new URLSearchParams("limit=1")),
				PR_TEST_NOW,
			),
		);
		sqlite.beforeBatch("WITH selected_observations", () => {
			sqlite.raw
				.query(
					"UPDATE pr_observations SET active=0,stopped_at=?,stop_reason='completed' WHERE pull_id=?",
				)
				.run(PR_TEST_NOW, other.id);
		});
		await expect(
			queryObservations(
				sqlite.db,
				"cli",
				parseQuery(
					new URLSearchParams({ limit: "1", cursor: first.page.nextCursor! }),
				),
				PR_TEST_NOW,
			),
		).rejects.toMatchObject({ code: "SNAPSHOT_CHANGED" });
		sqlite.beforeBatch("WITH selected_observations", () => {
			sqlite.raw
				.query(
					"UPDATE pr_observations SET active=0,stopped_at=?,stop_reason='manual' WHERE pull_id=?",
				)
				.run(PR_TEST_NOW, pull.id);
		});
		const current = observationListSchema.parse(
			await queryObservations(
				sqlite.db,
				"cli",
				parseQuery(new URLSearchParams()),
				PR_TEST_NOW,
			),
		);
		expect(current.data.map((item) => item.watch.stopReason)).toEqual([
			"completed",
		]);
		expect(current.page.total).toBe(1);
		expect(current.dataRevision).not.toBe(first.dataRevision);
	});
	test("Unicode aliases that resolve to multiple watched repository identities are rejected", async () => {
		const { project, pull } = seed();
		const other = seedPull(sqlite, {
			...pull,
			id: "other",
			repository: { id: "repo-2", name: "other" },
		});
		for (const p of [pull, other])
			await addObservation(sqlite.db, "cli", { pullId: p.id }, PR_TEST_NOW);
		sqlite.raw
			.query("UPDATE workbench_repositories SET aliases_json=?")
			.run(JSON.stringify(["Éditeur"]));
		const params = new URLSearchParams({
			repositoryUrl: `https://dev.azure.com/${project.organization}/${project.projectKey}/_git/%C3%A9diteur`,
			number: "1",
		});
		for (const path of ["prs", "observations"]) {
			const response = await request(`/api/query/v1/${path}/lookup?${params}`);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "REFERENCE_AMBIGUOUS" },
			});
		}
	});
	test("Unicode project scope changes are revision-fenced before PR and repository results are returned", async () => {
		seedProject(sqlite, { projectKey: "Équipe", repositories: [] });
		seedPull(sqlite);
		for (const path of ["prs", "repos"]) {
			sqlite.raw
				.query(
					"UPDATE projects SET project_key='Équipe',revision=revision+1 WHERE id='live-project'",
				)
				.run();
			seedPull(sqlite);
			sqlite.beforeBatch("SELECT pr.id,pr.project_id", () => {
				sqlite.raw
					.query(
						"UPDATE projects SET project_key='Replacement',revision=revision+1 WHERE id='live-project'",
					)
					.run();
			});
			const response = await request(
				`/api/query/v1/${path}?project=${encodeURIComponent("équipe")}`,
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				data: [],
				page: { total: 0 },
			});
		}
	});
	test("PR URL lookup cannot return a replacement project's facts after concurrent identity changes", async () => {
		const { project, pull } = seed();
		const repositoryUrl = `https://dev.azure.com/${project.organization}/${project.projectKey}/_git/${pull.repository.name}`;
		sqlite.beforeBatch("SELECT pr.id,pr.project_id", () => {
			sqlite.raw
				.query(
					"UPDATE projects SET organization='replacement',revision=revision+1 WHERE id=?",
				)
				.run(project.id);
			seedPull(sqlite, pull);
		});
		const response = await request(
			`/api/query/v1/prs/lookup?${new URLSearchParams({ repositoryUrl, number: String(pull.number) })}`,
		);
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			error: { code: "CACHE_MISS" },
		});
	});
	test("Sample command capability reflects local server configuration rather than frontend build mode", async () => {
		const routes = new Hono<AppEnv>().route("/query", queryRoutes);
		for (const [host, mode, enabled] of [
			["localhost", "1", true],
			["localhost", undefined, false],
			["signoff.now", "1", false],
		] as const) {
			const response = await routes.request(
				`http://${host}/query/collector`,
				{ headers: { host } },
				{ DB: sqlite.db, SIGNOFF_LOCAL_TRUST: "1", SIGNOFF_DEMO_MODE: mode },
			);
			expect(await response.json()).toMatchObject({
				sampleCommandsEnabled: enabled,
			});
		}
	});
	test("case-insensitive search finds Unicode author names in open and historical PRs", async () => {
		const { pull } = seed();
		for (const [index, state] of (
			["open", "merged", "closed"] as const
		).entries())
			seedPull(sqlite, {
				...pull,
				id: `unicode-${state}`,
				number: index + 2,
				externalId: String(index + 2),
				state,
				title: "Καλημέρα",
				author: { ...pull.author, id: "unicode", name: "Élodie" },
			});
		for (const q of [
			"Élodie",
			"ÉLODIE",
			"élodie",
			"lodie",
			"ΚΑΛΗΜΈΡΑ",
			"καλημέρα",
		])
			expect(
				(
					await queryPulls(
						sqlite.db,
						"cli",
						parseQuery(new URLSearchParams({ q, state: "all" })),
						PR_TEST_NOW,
					)
				).page.total,
			).toBe(3);
	});
	test("arbitrary-character and multi-term search matches all cached PR fields across open and historical states", async () => {
		const { pull } = seed();
		seedPull(sqlite, {
			...pull,
			id: "full-open",
			number: 201,
			externalId: "201",
			state: "open",
			title: "Rotate gateway config",
			description: "启用证书锁机制预防竞态",
			sourceBranch: "release/omts-bleu",
			targetBranch: "main",
			author: { id: "u2", name: "Maya", handle: "maya@hexly.ai" },
			reviewers: [
				{
					id: "r2",
					name: "Liam",
					handle: "liam@hexly.ai",
					vote: "approved",
					required: true,
				},
			],
			labels: ["security-lock", "urgent"],
			headSha: "cafe9876beef",
			policies: [
				{
					id: "pol-1",
					name: "ComplianceGate",
					kind: "policy",
					state: "passed",
					required: true,
					detail: "Verified checksum audit",
					owner: "SecOps",
				},
			],
			builds: [
				{
					id: "bld-1",
					name: "omts-official-release",
					number: 778,
					state: "passed",
					required: true,
					stages: [],
				},
			],
		});
		seedPull(sqlite, {
			...pull,
			id: "full-merged",
			number: 202,
			externalId: "202",
			state: "merged",
			title: "Legacy fix",
			description: "证书锁清理",
			sourceBranch: "feature/omts-cleanup",
			targetBranch: "release/stable",
		});
		seedPull(sqlite, {
			...pull,
			id: "full-closed",
			number: 203,
			externalId: "203",
			state: "closed",
			title: "Abandoned experiment",
			description: "废弃脚本",
			sourceBranch: "exp/omts-scratch",
			targetBranch: "develop",
			labels: ["archive-lock"],
		});

		const findIds = async (q: string, state = "all") =>
			(
				await queryPulls(
					sqlite.db,
					"cli",
					parseQuery(new URLSearchParams({ q, state, draft: "include" })),
					PR_TEST_NOW,
				)
			).data.map((item) => item.id);

		expect(await findIds("锁")).toEqual(["full-merged", "full-open"]);
		expect(await findIds("archive-lock")).toEqual(["full-closed"]);
		expect(await findIds("证")).toEqual(["full-merged", "full-open"]);
		expect(await findIds("废弃")).toEqual(["full-closed"]);
		expect(await findIds("release/omts")).toEqual(["full-open"]);
		expect(await findIds("release/stable")).toEqual(["full-merged"]);
		expect(await findIds("liam@hexly.ai")).toEqual(["full-open"]);
		expect(await findIds("cafe9876")).toEqual(["full-open"]);
		expect(await findIds("Verified checksum")).toEqual(["full-open"]);
		expect(await findIds("omts-official-release")).toEqual(["full-open"]);
		expect(await findIds("security-lock")).toEqual(["full-open"]);
		expect(await findIds("release/omts 锁")).toEqual(["full-open"]);
		expect(await findIds("#202")).toEqual(["full-merged"]);
	});
	test("PR pages transfer only open facts and the requested history page, never all historical snapshots", async () => {
		seedProject(sqlite, { repositories: [] });
		for (let number = 1; number <= 1200; number++)
			seedPull(sqlite, {
				id: `history-${String(number).padStart(4, "0")}`,
				number,
				externalId: String(number),
				state: "merged",
			});
		let snapshotsRead = 0;
		const db = {
			prepare: sqlite.db.prepare.bind(sqlite.db),
			batch: async <T>(statements: D1PreparedStatement[]) => {
				const results = await sqlite.db.batch<T>(statements);
				snapshotsRead += results
					.flatMap((r) => r.results ?? [])
					.filter(
						(r) =>
							typeof r === "object" &&
							r !== null &&
							Object.hasOwn(r, "snapshot"),
					).length;
				return results;
			},
		};
		const open = await queryPulls(
			db,
			"cli",
			parseQuery(new URLSearchParams("state=open&limit=20")),
			PR_TEST_NOW,
		);
		expect(open.data).toEqual([]);
		expect(open.metrics.merged).toBe(1200);
		expect(open.authors).toHaveLength(1);
		expect(snapshotsRead).toBe(0);
		const history = await queryPulls(
			db,
			"cli",
			parseQuery(new URLSearchParams("state=all&limit=20")),
			PR_TEST_NOW,
		);
		expect(history.page.total).toBe(1200);
		expect(history.data).toHaveLength(20);
		expect(snapshotsRead).toBe(20);
	});
	test("watched PR queries use identity indexes and hydrate only watches while preserving project requirements", async () => {
		const { pull } = seed();
		const watch = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: pull.id },
			PR_TEST_NOW,
		);
		for (let number = 2; number <= 201; number++)
			seedPull(sqlite, {
				id: `unwatched-${number}`,
				number,
				externalId: String(number),
				state: number > 101 ? "merged" : "open",
				policies: [
					{
						id: "other-policy",
						name: "Unwatched repository policy",
						kind: "build",
						state: "passed",
						required: true,
						detail: "Cached policy evidence",
						owner: "Maintainers",
					},
				],
			});
		sqlite.raw
			.query(
				"UPDATE pr_observations SET pull_id=NULL,ref_json=json_set(ref_json,'$.repository.id',upper(json_extract(ref_json,'$.repository.id'))) WHERE id=?",
			)
			.run(watch.observation.id);
		const hydrated: string[] = [];
		const plans: string[] = [];
		const db = {
			prepare: sqlite.db.prepare.bind(sqlite.db),
			batch: async <T>(statements: D1PreparedStatement[]) => {
				for (const statement of statements) {
					const { sql, args } = statement as D1PreparedStatement & {
						sql: string;
						args: (string | number | null)[];
					};
					plans.push(
						...(
							sqlite.raw.query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as {
								detail: string;
							}[]
						).map((row) => row.detail),
					);
				}
				const results = await sqlite.db.batch<T>(statements);
				for (const row of results.flatMap((result) => result.results))
					if (
						typeof row === "object" &&
						row !== null &&
						"snapshot" in row &&
						typeof row.snapshot === "string"
					)
						hydrated.push(JSON.parse(row.snapshot).id);
				return results;
			},
		};
		const watched = await queryPulls(
			db,
			"cli",
			parseQuery(new URLSearchParams("watching=true&draft=include&q=Alice")),
			PR_TEST_NOW,
		);
		expect(watched.data.map((item) => item.id)).toEqual([pull.id]);
		expect(watched.page.total).toBe(1);
		expect(watched.metrics).toMatchObject({ open: 1, merged: 0 });
		expect(watched.data[0]?.project.mergeRequirements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ sourceIds: ["other-policy"] }),
			]),
		);
		expect(hydrated).toEqual([pull.id, pull.id]);
		expect(
			plans.some((plan) =>
				plan.includes(
					"SEARCH watched USING INDEX pull_requests_watch_identity",
				),
			),
		).toBe(true);
		const unwatched = await queryPulls(
			db,
			"cli",
			parseQuery(new URLSearchParams("watching=false&limit=1")),
			PR_TEST_NOW,
		);
		expect(unwatched.page.total).toBe(100);
		expect(unwatched.data[0]?.id).not.toBe(pull.id);
		expect(unwatched.metrics).toMatchObject({ open: 100, merged: 100 });
		expect(plans.some((plan) => plan.includes("SCAN f LEFT-JOIN"))).toBe(false);
		expect(
			plans.some((plan) => plan.includes("SEARCH f USING AUTOMATIC")),
		).toBe(true);
	});
	test("facts and SQL pagination retry as one revision when a publication races the query", async () => {
		const { pull } = seed();
		sqlite.beforeBatch("WITH open_facts", () => {
			sqlite.raw
				.query(
					"UPDATE pull_requests SET state='merged',snapshot=json_set(snapshot,'$.state','merged') WHERE id=?",
				)
				.run(pull.id);
		});
		const result = await queryPulls(
			sqlite.db,
			"cli",
			parseQuery(new URLSearchParams()),
			PR_TEST_NOW,
		);
		expect(result.data).toEqual([]);
		expect(result.page.total).toBe(0);
		expect(result.metrics).toMatchObject({ open: 0, merged: 1 });
	});
	test("a cursor never silently crosses a revision, and continuously changing first pages stop retrying", async () => {
		const { pull } = seed();
		seedPull(sqlite, { ...pull, id: "second", number: 2, externalId: "2" });
		const first = await queryPulls(
			sqlite.db,
			"cli",
			parseQuery(new URLSearchParams("limit=1")),
			PR_TEST_NOW,
		);
		let changes = 0;
		const change = () => {
			changes++;
			sqlite.raw
				.query(
					"UPDATE pull_requests SET snapshot=json_set(snapshot,'$.title',?) WHERE id=?",
				)
				.run(`Revision ${changes}`, pull.id);
			sqlite.beforeBatch("WITH open_facts", change);
		};
		sqlite.beforeBatch("WITH open_facts", change);
		await expect(
			queryPulls(
				sqlite.db,
				"cli",
				parseQuery(
					new URLSearchParams({ limit: "1", cursor: first.page.nextCursor! }),
				),
				PR_TEST_NOW,
			),
		).rejects.toMatchObject({ code: "SNAPSHOT_CHANGED" });
		expect(changes).toBe(1);
		await expect(
			queryPulls(
				sqlite.db,
				"cli",
				parseQuery(new URLSearchParams()),
				PR_TEST_NOW,
			),
		).rejects.toMatchObject({ code: "SNAPSHOT_CHANGED" });
		expect(changes).toBe(4);
	});
	test("server sort, status, freshness and missing-reference queries reflect cached PR facts", async () => {
		seedProject(sqlite, { repositories: [] });
		const common = {
			policies: [],
			builds: [],
			reviewers: [],
			requiredApprovals: 0,
			coverage: "complete" as const,
			mergeable: "clear" as const,
			checksObservedAt: PR_TEST_NOW,
		};
		seedPull(sqlite, {
			...common,
			id: "a",
			title: "Zulu",
			targetBranch: "main",
			author: { id: "alice", name: "Alice" },
			repository: { id: "repo-1", name: "web-app" },
			summaryObservedAt: PR_TEST_NOW - 10,
			updatedAt: PR_TEST_NOW - 10,
			createdAt: PR_TEST_NOW - 100,
		});
		seedPull(sqlite, {
			...common,
			id: "b",
			number: 2,
			externalId: "2",
			title: "Alpha",
			targetBranch: "release/example/long-branch",
			author: { id: "bob", name: "Bob" },
			repository: { id: "repo-2", name: "zulu-app" },
			summaryObservedAt: PR_TEST_NOW - 5,
			checksObservedAt: null,
			checksInvalidated: true,
			updatedAt: PR_TEST_NOW - 5,
			createdAt: PR_TEST_NOW - 80,
		});
		for (const [sort, direction, expected] of [
			["repository", "asc", ["a", "b"]],
			["repository", "desc", ["b", "a"]],
			["author", "asc", ["a", "b"]],
			["author", "desc", ["b", "a"]],
			["target", "asc", ["a", "b"]],
			["target", "desc", ["b", "a"]],
			["stateChecked", "asc", ["a", "b"]],
			["stateChecked", "desc", ["b", "a"]],
			["checksChecked", "asc", ["b", "a"]],
			["checksChecked", "desc", ["a", "b"]],
			["title", "asc", ["b", "a"]],
			["title", "desc", ["a", "b"]],
			["readiness", "asc", ["b", "a"]],
			["progress", "asc", ["b", "a"]],
			["action", "asc", ["b", "a"]],
			["updated", "asc", ["a", "b"]],
			["oldest", "desc", ["b", "a"]],
		] as const) {
			const result = pullListSchema.parse(
				await (
					await request(`/api/query/v1/prs?sort=${sort}&direction=${direction}`)
				).json(),
			);
			expect(result.data.map((p) => p.id)).toEqual([...expected]);
		}
		const unknown = pullListSchema.parse(
			await (await request("/api/query/v1/prs?status=unknown")).json(),
		);
		expect(unknown.data).toEqual([]);
		const raw = pullDetailSchema.parse(
			await (await request("/api/query/v1/prs/b")).json(),
		).data;
		expect(raw.freshness.checksValidity).toBe("invalidated");
		expect(raw.freshness.ageSeconds.checks).toBeNull();
		const detail = pullDetailSchema.parse(
			await (await request("/api/query/v1/prs/a")).json(),
		);
		expect(detail.data.requirements).toContainEqual(
			expect.objectContaining({ id: "merge-conflicts", state: "passed" }),
		);
		expect((await request("/api/query/v1/jobs/missing")).status).toBe(404);
		expect(
			(
				await request(
					"/api/query/v1/prs/lookup?repositoryUrl=https%3A%2F%2Fdev.azure.com%2Ftest-org%2FPlatform%2F_git%2Fweb-app&number=1",
				)
			).status,
		).toBe(200);
		expect(
			(
				await request(
					"/api/query/v1/prs/lookup?repositoryUrl=https%3A%2F%2Fdev.azure.com%2Ftest-org%2FPlatform%2F_git%2Fweb-app&number=999",
				)
			).status,
		).toBe(404);
		expect(
			(await request("/api/query/v1/observations/lookup?pullId=a")).status,
		).toBe(404);
	});
	test("collector auth state is retained even when the job preview is capped", async () => {
		seedProject(sqlite, { repositories: [] });
		sqlite.raw
			.query(
				"INSERT INTO collector_heartbeat(id,last_seen_at,state,message) VALUES(1,?,'ready','Idle')",
			)
			.run(PR_TEST_NOW);
		const first = seedPull(sqlite);
		const added = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: first.id },
			PR_TEST_NOW,
		);
		sqlite.raw
			.query(
				"UPDATE collection_jobs SET state='auth_required',message='az login required' WHERE id=?",
			)
			.run(added.job!.id);
		for (let n = 2; n <= 205; n++) {
			const pull = seedPull(sqlite, {
				id: `many-${n}`,
				number: n,
				externalId: String(n),
			});
			await addObservation(
				sqlite.db,
				"cli",
				{ pullId: pull.id },
				PR_TEST_NOW + n,
			);
		}
		const result = await queryCollector(sqlite.db, "cli", PR_TEST_NOW);
		expect(result.jobs).toHaveLength(200);
		expect(result.queue.authRequired).toBe(1);
		expect(result.connection).toMatchObject({
			state: "auth_required",
			message: "az login required",
		});
		sqlite.raw.exec(
			"UPDATE collection_jobs SET state='canceled',completed_at=100",
		);
		expect(
			(await queryCollector(sqlite.db, "cli", PR_TEST_NOW)).scheduling
				.nextCheckDueAt,
		).toBe(new Date(400000).toISOString());
		expect(
			(await queryCollector(sqlite.db, "cli", PR_TEST_NOW + 66)).connection
				.state,
		).toBe("offline");
	});
	test("independent query blocks read only scoped or watched snapshots; catalog aggregates terminal counts in SQL", async () => {
		const { pull } = seed();
		await addObservation(sqlite.db, "cli", { pullId: pull.id }, PR_TEST_NOW);
		seedProject(sqlite, {
			id: "other",
			organization: "other",
			repositories: [],
		});
		for (let n = 2; n <= 30; n++)
			seedPull(sqlite, {
				id: `closed-${n}`,
				number: n,
				externalId: String(n),
				state: "merged",
			});
		seedPull(sqlite, { id: "other-pull", projectId: "other" });
		const reads: number[] = [];
		const db = {
			prepare: sqlite.db.prepare.bind(sqlite.db),
			batch: async <T>(statements: D1PreparedStatement[]) => {
				const result = await sqlite.db.batch<T>(statements);
				reads.push(
					result
						.flatMap((r) => r.results)
						.filter(
							(r) =>
								typeof r === "object" &&
								r !== null &&
								Object.hasOwn(r, "snapshot"),
						).length,
				);
				return result;
			},
		};
		await queryObservations(
			db,
			"cli",
			parseQuery(new URLSearchParams()),
			PR_TEST_NOW,
		);
		expect(reads.splice(0).reduce((n, count) => n + count, 0)).toBe(1);
		await queryPulls(
			db,
			"cli",
			parseQuery(new URLSearchParams({ org: "other" })),
			PR_TEST_NOW,
		);
		expect(reads.pop()).toBe(1);
		const catalog = await queryRepos(
			db,
			"cli",
			parseQuery(new URLSearchParams()),
			PR_TEST_NOW,
		);
		// Only the actively watched open PR is hydrated; unwatched PRs stay aggregated in SQL.
		expect(reads.pop()).toBe(1);
		expect(
			catalog.data.find((r) => r.project.id === "live-project")?.counts,
		).toMatchObject({ open: 1, merged: 29, watching: 1 });
	});
	test("SQL search preserves CJK, punctuation, SHA prefixes, accented Unicode, and unwatched skipped counts without hydrating unwatched PRs", async () => {
		seedProject(sqlite);
		const special = seedPull(sqlite, {
			id: "pull-special",
			number: 202,
			externalId: "202",
			title: "证书锁清理 Café release/omts",
			targetBranch: "release/omts",
			headSha: "cafe9876beef",
			state: "open",
			draft: false,
		});
		const mainUnwatched = seedPull(sqlite, {
			id: "pull-main-unwatched",
			number: 203,
			externalId: "203",
			title: "Regular main PR",
			targetBranch: "main",
			state: "open",
			draft: false,
		});
		for (const q of [
			"锁",
			"证书",
			"证书锁清理",
			"release/omts",
			"#202",
			"cafe9876",
			"café",
			"café release/omts",
			"non-main target",
		]) {
			const res = await queryPulls(
				sqlite.db,
				"cli",
				parseQuery(new URLSearchParams({ q, draft: "include" })),
				PR_TEST_NOW,
			);
			expect(res.data.map((item) => item.id)).toEqual([special.id]);
		}
		const watchAction = await queryPulls(
			sqlite.db,
			"cli",
			parseQuery(
				new URLSearchParams({ q: "watch classification", draft: "include" }),
			),
			PR_TEST_NOW,
		);
		expect(watchAction.data.map((item) => item.id)).toEqual([mainUnwatched.id]);
		const repos = await queryRepos(
			sqlite.db,
			"cli",
			parseQuery(new URLSearchParams()),
			PR_TEST_NOW,
		);
		expect(
			repos.data.find((r) => r.repository.id === "repo-1")?.counts,
		).toMatchObject({
			open: 2,
			skipped: 1,
			watching: 0,
		});
	});
	test("cached list and detail have complete source identity, timestamps and no write side effects", async () => {
		const { project, pull } = seed();
		const before = sqlite.raw.query("SELECT total_changes() AS n").get();
		const response = await request("/api/query/v1/prs");
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		const body = pullListSchema.parse(await response.json());
		expect(body.source).toBe("live");
		expect(body.page.total).toBe(1);
		expect(body.data[0]).toMatchObject({
			id: pull.id,
			provider: "ado",
			organization: { key: project.organization },
			project: { id: project.id, key: project.projectKey },
			repository: { id: pull.repository.id },
			number: 1,
			observation: null,
		});
		expect(body.data[0]?.freshness.listObservedAt).toBe(
			new Date(pull.observedAt * 1000).toISOString(),
		);
		const detail = pullDetailSchema.parse(
			await (await request(`/api/query/v1/prs/${pull.id}`)).json(),
		);
		expect(detail.data.description).toBe(pull.description);
		expect(sqlite.raw.query("SELECT total_changes() AS n").get()).toEqual(
			before,
		);
	});
	// Seven real-SQLite pages plus cursor checks exceed 5s under CI coverage load.
	test("uses full server pagination beyond 1000 records and rejects revision/query-mismatched cursors", async () => {
		seedProject(sqlite, { repositories: [] });
		for (let n = 1; n <= 1205; n++)
			seedPull(sqlite, {
				id: `pr-${String(n).padStart(4, "0")}`,
				number: n,
				externalId: String(n),
			});
		const first = pullListSchema.parse(
			await (await request("/api/query/v1/prs?limit=200")).json(),
		);
		expect(first.page.total).toBe(1205);
		expect(first.data).toHaveLength(200);
		let cursor = first.page.nextCursor;
		const ids = new Set(first.data.map((p) => p.id));
		while (cursor) {
			const next = pullListSchema.parse(
				await (
					await request(
						`/api/query/v1/prs?limit=200&cursor=${encodeURIComponent(cursor)}`,
					)
				).json(),
			);
			for (const pr of next.data) ids.add(pr.id);
			cursor = next.page.nextCursor;
		}
		expect(ids.size).toBe(1205);
		expect(
			(
				await request(
					`/api/query/v1/prs?state=all&limit=200&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
				)
			).status,
		).toBe(400);
		await addObservation(
			sqlite.db,
			"cli",
			{ pullId: first.data[0]!.id },
			PR_TEST_NOW,
		);
		const changed = await request(
			`/api/query/v1/prs?limit=200&cursor=${encodeURIComponent(first.page.nextCursor!)}`,
		);
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({
			error: { code: "SNAPSHOT_CHANGED" },
		});
	}, 30_000);
	test("Draft is excluded from normal PR queries but included in the shared watch list", async () => {
		const { project, pull } = seed();
		const draft = seedPull(sqlite, {
			id: "draft",
			number: 2,
			externalId: "2",
			draft: true,
		});
		await addObservation(sqlite.db, "cli", { pullId: draft.id }, PR_TEST_NOW);
		expect(
			pullListSchema.parse(
				await (await request("/api/query/v1/prs?watching=true")).json(),
			).data,
		).toEqual([]);
		expect(
			pullListSchema.parse(
				await (
					await request("/api/query/v1/prs?watching=true&draft=include")
				).json(),
			).data[0]?.state,
		).toBe("draft");
		await addObservation(
			sqlite.db,
			"cli",
			{ url: makeWatchRef(project, pull.repository, 999).url },
			PR_TEST_NOW,
		);
		const watches = observationListSchema.parse(
			await (await request("/api/query/v1/observations")).json(),
		);
		expect(watches.page.total).toBe(2);
		expect(
			watches.data.some((o) => o.pr.id === null && o.pr.number === 999),
		).toBe(true);
	});
	test("repo navigation includes configured but undiscovered and empty repositories", async () => {
		seedProject(sqlite, { repositories: ["empty", "unknown"] });
		sqlite.raw.exec(
			"INSERT INTO workbench_repositories(project_id,repository_id,name,aliases_json,discovery_state,last_discovered_at) VALUES('live-project','empty-guid','empty','[]','complete',100)",
		);
		const repos = repoListSchema.parse(
			await (await request("/api/query/v1/repos")).json(),
		);
		expect(repos.data).toHaveLength(2);
		expect(repos.data.find((r) => r.repository.name === "empty")).toMatchObject(
			{ identityResolved: true, coverage: { state: "complete" } },
		);
		expect(
			repos.data.find((r) => r.repository.name === "unknown"),
		).toMatchObject({
			identityResolved: false,
			repository: { id: null },
			coverage: { state: "not_collected" },
		});
	});
	test("source, repository URL, multi-author and terminal filters remain independent", async () => {
		const { project, pull } = seed();
		seedPull(sqlite, {
			id: "merged",
			number: 2,
			externalId: "2",
			state: "merged",
			author: { id: "other", name: "Bob" },
		});
		seedProject(sqlite, {
			id: "sample",
			source: "demo",
			organization: "sample",
			repositories: [],
		});
		seedPull(sqlite, { id: "sample-pr", projectId: "sample" });
		const list = pullListSchema.parse(
			await (await request("/api/query/v1/prs?state=all")).json(),
		);
		expect(list.page.total).toBe(2);
		expect(list.metrics.merged).toBe(1);
		const params = new URLSearchParams({
			state: "all",
			author: list.data.find((p) => p.id === pull.id)!.author.key,
		});
		params.append(
			"repo",
			makeWatchRef(project, pull.repository, 1).url.replace(
				/\/pullrequest\/1$/,
				"",
			),
		);
		expect(
			pullListSchema.parse(
				await (await request(`/api/query/v1/prs?${params}`)).json(),
			).page.total,
		).toBe(1);
		expect(
			pullListSchema.parse(
				await (await request("/api/query/v1/prs?source=sample")).json(),
			).data[0]?.id,
		).toBe("sample-pr");
		expect((await request("/api/query/v1/prs/sample-pr")).status).toBe(404);
	});
	test.each([
		"?limit=0",
		"?limit=201",
		"?source=other",
		"?state=bogus",
		"?watching=yes",
		"?sort=bogus",
		"?cursor=garbage",
	])("rejects invalid query %s", async (query) => {
		expect((await request(`/api/query/v1/prs${query}`)).status).toBe(400);
	});
});

describe("v1 commands", () => {
	test("project and URL discovery reject reused repository aliases before queueing work", async () => {
		const project = seedProject(sqlite, { repositories: [] });
		seedPull(sqlite, { repository: { id: "repo-a", name: "new-name" } });
		seedPull(sqlite, {
			id: "other-pull",
			number: 2,
			externalId: "2",
			repository: { id: "repo-b", name: "old-name" },
		});
		sqlite.raw
			.query(
				"UPDATE workbench_repositories SET aliases_json=? WHERE repository_id='repo-a'",
			)
			.run(JSON.stringify(["repo-a", "old-name", "new-name"]));
		expect(
			(
				await request(`/api/projects/${project.id}`, "PATCH", {
					revision: project.revision,
					repositories: ["old-name"],
				})
			).status,
		).toBe(200);
		const repoUrl = "https://dev.azure.com/test-org/Platform/_git/";
		for (const target of [
			{ repositoryUrl: `${repoUrl}old-name` },
			{ projectId: project.id },
		]) {
			const result = await request("/api/commands/v1/discover", "POST", {
				source: "live",
				...target,
			});
			expect(result.status).toBe(409);
			expect(await result.json()).toMatchObject({
				error: { code: "REFERENCE_AMBIGUOUS" },
			});
		}
		expect(
			sqlite.raw.query("SELECT COUNT(*) n FROM collection_jobs").get(),
		).toEqual({ n: 0 });
		const byId = await request("/api/commands/v1/discover", "POST", {
			source: "live",
			repositoryUrl: `${repoUrl}repo-a`,
		});
		expect(byId.status).toBe(202);
		expect(
			sqlite.raw.query("SELECT scope_json FROM collection_jobs").get(),
		).toEqual({
			scope_json: '["repo-a"]',
		});
		expect(
			(
				await request(`/api/projects/${project.id}`, "PATCH", {
					revision: project.revision + 1,
					repositories: ["repo-b"],
				})
			).status,
		).toBe(200);
		expect(
			(
				await request("/api/commands/v1/discover", "POST", {
					source: "live",
					projectId: project.id,
				})
			).status,
		).toBe(202);
		expect(
			sqlite.raw
				.query("SELECT scope_json FROM collection_jobs WHERE state='queued'")
				.all(),
		).toEqual([{ scope_json: '["repo-b"]' }]);
	});
	test("DELETE uses a safe If-Match generation, never a stale or foreign source watch", async () => {
		const { pull } = seed();
		const added = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: pull.id },
			PR_TEST_NOW,
		);
		const remove = (id: string, generation?: string) =>
			app.request(
				`http://localhost/api/commands/v1/observations/${id}`,
				{
					method: "DELETE",
					headers: {
						host: "localhost",
						...(generation ? { "if-match": generation } : {}),
					},
				},
				{ DB: sqlite.db, SIGNOFF_LOCAL_TRUST: "1", SIGNOFF_DEMO_MODE: "1" },
			);
		expect((await remove(added.observation.id)).status).toBe(400);
		expect(
			(
				await remove(
					added.observation.id,
					'"99999999999999999999999999999999999999999999999999999999999"',
				)
			).status,
		).toBe(400);
		expect((await remove(added.observation.id, '"2"')).status).toBe(409);
		expect((await remove("missing", '"1"')).status).toBe(404);
		expect((await remove(added.observation.id, '"1"')).status).toBe(200);
		expect((await remove(added.observation.id, '"1"')).status).toBe(200);
	});
	test("malformed and oversized bodies, nonlocal Sample writes and unregistered discovery fail explicitly", async () => {
		seed();
		for (const [body, status] of [
			["{", 400],
			[JSON.stringify({ refs: [], extra: "x".repeat(524288) }), 413],
		] as const) {
			const response = await app.request(
				"http://localhost/api/commands/v1/observations",
				{
					method: "POST",
					headers: { host: "localhost", "content-type": "application/json" },
					body,
				},
				{ DB: sqlite.db, SIGNOFF_LOCAL_TRUST: "1" },
			);
			expect(response.status).toBe(status);
		}
		const sample = await app.request(
			"http://localhost/api/commands/v1/refresh",
			{
				method: "POST",
				headers: { host: "localhost", "content-type": "application/json" },
				body: JSON.stringify({ source: "sample", target: { all: true } }),
			},
			{ DB: sqlite.db, SIGNOFF_LOCAL_TRUST: "1" },
		);
		expect(sample.status).toBe(403);
		expect(
			(
				await request("/api/commands/v1/discover", "POST", {
					projectId: "missing",
				})
			).status,
		).toBe(404);
		expect(
			(
				await request("/api/commands/v1/refresh", "POST", {
					target: { pullId: "pull-1" },
				})
			).status,
		).toBe(409);
		const watch = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: "pull-1" },
			PR_TEST_NOW,
		);
		await removeObservation(
			sqlite.db,
			"cli",
			watch.observation.id,
			1,
			PR_TEST_NOW,
		);
		expect(
			(
				await request("/api/commands/v1/refresh", "POST", {
					target: { pullId: "pull-1" },
				})
			).status,
		).toBe(409);
	});
	test("batch watch, lookup, generation-based removal and job receipts use one API", async () => {
		const { project, pull } = seed();
		seedPull(sqlite, {
			id: "closed",
			number: 2,
			externalId: "2",
			state: "closed",
		});
		const added = await request("/api/commands/v1/observations", "POST", {
			source: "live",
			refs: [{ pullId: pull.id }, { pullId: "closed" }],
		});
		expect(added.status).toBe(200);
		const body = (await added.json()) as {
			results: {
				status: string;
				observation: { id: string; generation: number };
				job: { id: string };
			}[];
		};
		expect(body.results.map((r) => r.status)).toEqual(["added", "rejected"]);
		const first = body.results[0]!;
		expect((await request(`/api/query/v1/jobs/${first.job.id}`)).status).toBe(
			200,
		);
		const lookup = await request(
			`/api/query/v1/observations/lookup?repositoryUrl=${encodeURIComponent(makeWatchRef(project, pull.repository, 1).url.replace(/\/pullrequest\/1$/, ""))}&number=1`,
		);
		expect(lookup.status).toBe(200);
		const removed = await request(
			"/api/commands/v1/observations/remove",
			"POST",
			{ source: "live", items: [{ id: first.observation.id, generation: 1 }] },
		);
		expect(await removed.json()).toMatchObject({
			results: [{ status: "removed" }],
		});
		expect(
			observationListSchema.parse(
				await (
					await request("/api/query/v1/observations?includeStopped=true")
				).json(),
			).data[0]?.watch.stopReason,
		).toBe("manual");
	});
	test("malformed encoding rejects only its batch item and preserves successful job receipts", async () => {
		const { pull } = seed();
		const other = seedPull(sqlite, {
			id: "pull-2",
			number: 2,
			externalId: "2",
		});
		const response = await request("/api/commands/v1/observations", "POST", {
			refs: [
				{ pullId: pull.id },
				{
					url: "https://dev.azure.com/test-org/Platform/_git/%ZZ/pullrequest/3",
				},
				{ pullId: other.id },
			],
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			results: {
				status: string;
				job?: { id: string };
				error?: { code: string };
			}[];
		};
		expect(body.results.map((r) => r.status)).toEqual([
			"added",
			"rejected",
			"added",
		]);
		expect(body.results[1]?.error?.code).toBe("INVALID_REFERENCE");
		expect(
			sqlite.raw
				.query(
					"SELECT pull_id FROM pr_observations WHERE active=1 ORDER BY pull_id",
				)
				.all(),
		).toEqual([{ pull_id: pull.id }, { pull_id: other.id }]);
		expect(
			sqlite.raw.query("SELECT id FROM collection_jobs ORDER BY id").all(),
		).toEqual(
			[body.results[0]?.job?.id ?? "", body.results[2]?.job?.id ?? ""]
				.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
				.map((id) => ({ id })),
		);
	});
	test("discovery queues immediately without observing results; page heartbeat is gone", async () => {
		const { project } = seed();
		expect(
			(
				await request("/api/commands/v1/discover", "POST", {
					source: "live",
					projectId: project.id,
				})
			).status,
		).toBe(202);
		expect(
			(
				await request("/api/commands/v1/refresh", "POST", {
					source: "live",
					target: { all: true },
				})
			).status,
		).toBe(202);
		expect(
			observationListSchema.parse(
				await (await request("/api/query/v1/observations")).json(),
			).data,
		).toEqual([]);
		expect((await request("/api/collection/view", "POST", {})).status).toBe(
			410,
		);
	});
	test("invalid batch has zero writes and pipeline tokens cannot access queries or commands", async () => {
		seed();
		for (const refs of [
			[],
			Array.from({ length: 101 }, () => ({ pullId: "pull-1" })),
			[{ pullId: "pull-1", url: "https://example.com" }],
		])
			expect(
				(
					await request("/api/commands/v1/observations", "POST", {
						source: "live",
						refs,
					})
				).status,
			).toBe(400);
		expect(
			sqlite.raw.query("SELECT COUNT(*) AS n FROM pr_observations").get(),
		).toEqual({ n: 0 });
		for (const path of ["/api/query/v1/prs", "/api/commands/v1/observations"])
			expect(
				(
					await request(
						path,
						path.includes("commands") ? "POST" : "GET",
						undefined,
						"signoff-ingest.hexly.ai",
					)
				).status,
			).toBe(403);
	});
});

test("collector group queries are read-only, source-scoped and validate cursors", async () => {
	const { project, pull } = seed();
	const added = await addObservation(
		sqlite.db,
		"cli",
		{ pullId: pull.id },
		PR_TEST_NOW,
	);
	const response = await request("/api/query/v1/collector/groups?source=live");
	expect(response.status).toBe(200);
	const data = (await response.json()) as {
		data: { id: string; nextRunAt: string | null }[];
		nextCursor: string | null;
	};
	expect(data.data.map((g) => g.id)).toEqual([
		`pr:${added.observation.id}`,
		`repo:${JSON.stringify([project.id, JSON.stringify([pull.repository.id]), "smart"])}`,
	]);
	expect(data.data[1]?.nextRunAt).toBe(
		new Date(project.createdAt * 1000).toISOString(),
	);
	expect(
		await (
			await request("/api/query/v1/collector/groups?source=sample")
		).json(),
	).toMatchObject({ data: [] });
	expect(
		await (
			await request(
				`/api/query/v1/collector/groups?source=live&cursor=${encodeURIComponent(data.data[0]!.id)}`,
			)
		).json(),
	).toMatchObject({
		data: [
			{
				id: `repo:${JSON.stringify([project.id, JSON.stringify([pull.repository.id]), "smart"])}`,
			},
		],
	});
	expect(
		(await request(`/api/query/v1/collector/groups?cursor=${"x".repeat(301)}`))
			.status,
	).toBe(400);
	expect(
		sqlite.raw.query("SELECT COUNT(*) n FROM collection_jobs").get(),
	).toEqual({ n: 1 });
});

test("non-main PRs expose Skipped consistently in lists, details, filters and repository counts", async () => {
	seedProject(sqlite, { repositories: [] });
	seedPull(sqlite, { targetBranch: "release/test", mergeable: "conflicts" });
	const list = pullListSchema.parse(
		await (await request("/api/query/v1/prs?status=skipped")).json(),
	);
	expect(list.data).toHaveLength(1);
	expect(list.metrics.skipped).toBe(1);
	expect(list.data[0]?.readiness).toMatchObject({
		kind: "skipped",
		status: "complete",
		current: null,
		previous: null,
	});
	const detail = pullDetailSchema.parse(
		await (await request("/api/query/v1/prs/pull-1")).json(),
	);
	expect(detail.data.readiness).toEqual(list.data[0]!.readiness);
	const repos = repoListSchema.parse(
		await (await request("/api/query/v1/repos")).json(),
	);
	expect(repos.data[0]?.counts.skipped).toBe(1);
	await addObservation(sqlite.db, "cli", { pullId: "pull-1" }, PR_TEST_NOW);
	const watched = pullListSchema.parse(
		await (
			await request("/api/query/v1/prs?status=skipped&watching=true")
		).json(),
	);
	expect(watched.data).toHaveLength(1);
	expect(watched.metrics.skipped).toBe(1);
});

test("Jev evaluation age sorts successful current and historical answers, with never evaluated distinct", async () => {
	const project = seedProject(sqlite, { repositories: [] });
	for (const [index, id] of ["a", "b", "c"].entries()) {
		const pull = seedPull(sqlite, {
			id,
			number: index + 1,
			externalId: String(index + 1),
			targetBranch: "main",
		});
		const { observation } = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: id },
			PR_TEST_NOW,
		);
		if (id === "c") continue;
		const answer = JSON.stringify({
			kind: "running",
			model: JEV_MODEL,
			rubric: JEV_RUBRIC,
			fingerprint: id,
			evaluatedAt: new Date(
				(PR_TEST_NOW - (id === "a" ? 20 : 10)) * 1000,
			).toISOString(),
			confidence: 1,
			probabilities: { running: 1 },
		});
		sqlite.raw
			.query(
				"UPDATE ai_evaluations SET state_json=?,config_revision=1,status=?,result_json=?,previous_json=? WHERE observation_id=?",
			)
			.run(
				canonicalJson(decisionState(pull, project)),
				id === "a" ? "complete" : "pending",
				id === "a" ? answer : null,
				id === "b" ? answer : null,
				observation.id,
			);
	}
	for (const [direction, expected] of [
		["asc", ["c", "a", "b"]],
		["desc", ["b", "a", "c"]],
	] as const) {
		const result = pullListSchema.parse(
			await (
				await request(`/api/query/v1/prs?sort=evaluated&direction=${direction}`)
			).json(),
		);
		expect(result.data.map((p) => p.id)).toEqual([...expected]);
		expect(
			result.data.find((p) => p.id === "b")?.readiness.previous,
		).not.toBeNull();
	}
});

test("readiness sorts visible prior judgments and groups unwatched history consistently", async () => {
	const project = seedProject(sqlite, { repositories: [] });
	const cases = [
		["attention-current", "attention", "complete"],
		["attention-pending", "attention", "pending"],
		["attention-error", "attention", "error"],
		["review-current", "review_needed", "complete"],
		["running-current", "running", "complete"],
		["running-refresh", "running", "running"],
		["waiting-current", "waiting", "complete"],
		["ready-current", "ready", "complete"],
		["pop-current", "pop_needed", "complete"],
		["unknown", null, "pending"],
		["error", null, "error"],
		["conflict", null, "pending"],
		["skipped", null, "pending"],
		["unwatched", null, null],
		["merged", null, null],
		["closed", null, null],
		["history-skipped", null, null],
	] as const;
	for (const [index, [id, kind, status]] of cases.entries()) {
		const pull = seedPull(sqlite, {
			id,
			number: index + 1,
			externalId: String(index + 1),
			targetBranch: id.includes("skipped") ? "release/test" : "main",
			state:
				id === "merged" || id === "closed"
					? id
					: id === "history-skipped"
						? "merged"
						: "open",
			mergeable: id === "conflict" ? "conflicts" : "clear",
		});
		if (!status) continue;
		const { observation } = await addObservation(
			sqlite.db,
			"cli",
			{ pullId: id },
			PR_TEST_NOW,
		);
		const answer = kind
			? JSON.stringify({
					kind,
					model: JEV_MODEL,
					rubric: JEV_RUBRIC,
					fingerprint: id,
					evaluatedAt: new Date(PR_TEST_NOW * 1000).toISOString(),
					confidence: 1,
					probabilities: { [kind]: 1 },
				})
			: null;
		sqlite.raw
			.query(
				"UPDATE ai_evaluations SET state_json=?,config_revision=1,status=?, result_json=?, previous_json=? WHERE observation_id=?",
			)
			.run(
				canonicalJson(decisionState(pull, project)),
				status,
				status === "complete" ? answer : null,
				status !== "complete" ? answer : null,
				observation.id,
			);
	}
	const filtered = pullListSchema.parse(
		await (await request("/api/query/v1/prs?status=review_needed")).json(),
	);
	expect(filtered.data.map((p) => p.id)).toEqual(["review-current"]);
	expect(filtered.metrics.review_needed).toBe(1);
	const pop = pullListSchema.parse(
		await (await request("/api/query/v1/prs?status=pop_needed")).json(),
	);
	expect(pop.data.map((p) => p.id)).toEqual(["pop-current"]);
	expect(pop.metrics.pop_needed).toBe(1);
	const ascending = [
		"conflict",
		"error",
		"attention-current",
		"attention-error",
		"attention-pending",
		"review-current",
		"unknown",
		"running-current",
		"running-refresh",
		"waiting-current",
		"pop-current",
		"ready-current",
		"history-skipped",
		"skipped",
		"closed",
		"merged",
		"unwatched",
	];
	const descending = [
		"closed",
		"merged",
		"unwatched",
		"history-skipped",
		"skipped",
		"ready-current",
		"pop-current",
		"waiting-current",
		"running-current",
		"running-refresh",
		"unknown",
		"review-current",
		"attention-current",
		"attention-error",
		"attention-pending",
		"error",
		"conflict",
	];
	for (const [direction, expected] of [
		["asc", ascending],
		["desc", descending],
	] as const) {
		const result = pullListSchema.parse(
			await (
				await request(
					`/api/query/v1/prs?state=all&draft=include&sort=readiness&direction=${direction}`,
				)
			).json(),
		);
		expect(result.data.map((p) => p.id)).toEqual(expected);
		expect(
			result.data.find((p) => p.id === "attention-pending")?.readiness,
		).toMatchObject({
			kind: "unknown",
			status: "pending",
			current: null,
			previous: { kind: "attention" },
		});
	}
});

test("lifecycle filter counts retain drafts and history while draft mode filters rows", async () => {
	seedProject(sqlite, { repositories: [] });
	for (const [index, id] of ["open", "draft", "merged", "closed"].entries()) {
		seedPull(sqlite, {
			id,
			number: index + 1,
			externalId: String(index + 1),
			state: id === "merged" || id === "closed" ? id : "open",
			draft: id === "draft",
		});
	}
	for (const [mode, expected] of [
		["exclude", ["open"]],
		["only", ["draft"]],
		["include", ["draft", "open"]],
	] as const) {
		const result = pullListSchema.parse(
			await (
				await request(
					`/api/query/v1/prs?state=open&draft=${mode}&sort=identity`,
				)
			).json(),
		);
		expect(result.data.map((p) => p.id)).toEqual([...expected]);
		expect(result.metrics).toMatchObject({
			open: 2,
			draft: 1,
			merged: 1,
			closed: 1,
		});
	}
});

test("mixed Unicode and Kelvin search uses authoritative single action and stays within D1 limits", async () => {
	seedProject(sqlite, { repositories: [] });
	seedPull(sqlite, {
		id: "pull-cafe-watched",
		number: 1,
		externalId: "1",
		title: "Café watched pending",
		targetBranch: "main",
		author: { id: "u-cafe", name: "Café Author" },
	});
	await addObservation(
		sqlite.db,
		"cli",
		{ pullId: "pull-cafe-watched" },
		PR_TEST_NOW,
	);
	seedPull(sqlite, {
		id: "pull-cafe-unwatched",
		number: 2,
		externalId: "2",
		title: "Café unwatched",
		targetBranch: "main",
		author: { id: "u-unwatched", name: "Unwatched Author" },
	});
	seedPull(sqlite, {
		id: "pull-kelvin",
		number: 3,
		externalId: "3",
		title: "Café \u212Aelvin ÜBER \u0130stanbul 审阅",
		targetBranch: "release/1",
		author: { id: "u-kelvin", name: "Kelvin Author" },
	});

	// Watched pending PR has action "Waiting for a current evaluation.", NOT unwatched "classification".
	const mixed = pullListSchema.parse(
		await (
			await request(
				`/api/query/v1/prs?q=${encodeURIComponent("café classification")}`,
			)
		).json(),
	);
	expect(mixed.data.map((p) => p.id)).toEqual(["pull-cafe-unwatched"]);
	expect(mixed.page.total).toBe(1);
	expect(mixed.authors.map((a) => a.name)).toEqual(["Unwatched Author"]);

	// Kelvin sign (U+212A) folds to ASCII 'k' in JS toLowerCase().
	const kelvin = pullListSchema.parse(
		await (await request("/api/query/v1/prs?q=kelvin")).json(),
	);
	expect(kelvin.data.map((p) => p.id)).toEqual(["pull-kelvin"]);
	expect(kelvin.authors.map((a) => a.name)).toEqual(["Kelvin Author"]);

	const mixedKelvin = pullListSchema.parse(
		await (
			await request(
				`/api/query/v1/prs?q=${encodeURIComponent("café kelvin über 审阅")}`,
			)
		).json(),
	);
	expect(mixedKelvin.data.map((p) => p.id)).toEqual(["pull-kelvin"]);

	// 400-token 1,000-character query must stay well below D1 100-param and 100 KB SQL limits.
	const observedStats: { sqlLen: number; bindCount: number }[] = [];
	const origPrepare = sqlite.db.prepare.bind(sqlite.db);
	const spyDb = {
		prepare(sql: string) {
			const stmt = origPrepare(sql);
			const origBind = stmt.bind.bind(stmt);
			stmt.bind = (...args: unknown[]) => {
				observedStats.push({ sqlLen: sql.length, bindCount: args.length });
				return origBind(...args);
			};
			return stmt;
		},
		batch: sqlite.db.batch.bind(sqlite.db),
	} as unknown as D1Database;
	const longQuery = Array.from({ length: 400 }, (_, i) =>
		String.fromCharCode(97 + (i % 26)),
	).join(" ");
	expect(longQuery.length).toBeLessThanOrEqual(1000);
	await queryPulls(
		spyDb,
		"cli",
		parseQuery(
			new URLSearchParams({
				q: longQuery,
				author: JSON.stringify(["ado", "test-org", "u-kelvin"]),
			}),
		),
		PR_TEST_NOW,
	);
	expect(Math.max(...observedStats.map((s) => s.bindCount))).toBeLessThan(30);
	expect(Math.max(...observedStats.map((s) => s.sqlLen))).toBeLessThan(10_000);
});

test("omitted checksObservedAt hydrates unwatched open PRs for progress sort and cursor paging", async () => {
	seedProject(sqlite, { repositories: [] });
	const pullA = seedPull(sqlite, {
		id: "pull-a-empty",
		number: 1,
		externalId: "1",
		coverage: "complete",
		checksObservedAt: PR_TEST_NOW,
		policies: [],
		builds: [],
		reviewers: [],
		requiredApprovals: 0,
	});
	const pullB = seedPull(sqlite, {
		id: "pull-b-omitted",
		number: 2,
		externalId: "2",
		coverage: "complete",
		policies: [
			{
				id: "pol-1",
				name: "Rejected Evidence",
				kind: "policy",
				required: true,
				state: "passed",
				detail: "",
				owner: "Ops",
				evidence: { status: "rejected" },
			},
		],
		builds: [],
		reviewers: [],
		requiredApprovals: 0,
	});
	// Remove checksObservedAt key to simulate older snapshots with omitted field.
	const rawB = JSON.parse(JSON.stringify(pullB)) as Record<string, unknown>;
	delete rawB.checksObservedAt;
	sqlite.raw
		.query("UPDATE pull_requests SET snapshot=? WHERE id=?")
		.run(JSON.stringify(rawB), pullB.id);
	expect(pullA.id).toBe("pull-a-empty");

	const ascPage1 = pullListSchema.parse(
		await (
			await request("/api/query/v1/prs?sort=progress&direction=asc&limit=1")
		).json(),
	);
	expect(ascPage1.data.map((p) => p.id)).toEqual(["pull-b-omitted"]);
	expect(ascPage1.data[0]?.checks).toMatchObject({
		checksPassed: 0,
		checksTotal: 1,
	});
	const ascPage2 = pullListSchema.parse(
		await (
			await request(
				`/api/query/v1/prs?sort=progress&direction=asc&limit=1&cursor=${encodeURIComponent(ascPage1.page.nextCursor!)}`,
			)
		).json(),
	);
	expect(ascPage2.data.map((p) => p.id)).toEqual(["pull-a-empty"]);

	const desc = pullListSchema.parse(
		await (
			await request("/api/query/v1/prs?sort=progress&direction=desc&limit=2")
		).json(),
	);
	expect(desc.data.map((p) => p.id)).toEqual([
		"pull-a-empty",
		"pull-b-omitted",
	]);
});

test("/repos excludes draft-only gates from mergeRequirements and scopes skipped counts by collectionId", async () => {
	seedProject(sqlite, { repositories: [], mergeRequirements: [] });
	sqlite.raw
		.query(
			"INSERT INTO workbench_repositories (project_id, repository_id, name, discovery_state) VALUES ('live-project', 'repo-1', 'web-app', 'complete')",
		)
		.run();
	seedPull(sqlite, {
		id: "pull-main-in-col",
		number: 1,
		externalId: "1",
		targetBranch: "main",
		draft: false,
		policies: [],
		builds: [],
		reviewers: [],
		requiredApprovals: 0,
	});
	seedPull(sqlite, {
		id: "pull-release-outside",
		number: 2,
		externalId: "2",
		targetBranch: "release/1.0",
		draft: false,
		policies: [],
		builds: [],
		reviewers: [],
		requiredApprovals: 0,
	});
	seedPull(sqlite, {
		id: "pull-draft-only-gate",
		number: 3,
		externalId: "3",
		targetBranch: "main",
		draft: true,
		policies: [
			{
				id: "draft-gate",
				name: "Draft Only Policy",
				kind: "policy",
				required: true,
				state: "failed",
				detail: "",
				owner: "Sec",
			},
		],
		builds: [],
		reviewers: [],
		requiredApprovals: 0,
	});
	sqlite.raw
		.query(
			"INSERT INTO pr_collections (id, source, name, icon, color, description, created_at, updated_at) VALUES ('col-1', 'cli', 'Focus', 'folder', '#2563eb', '', 1, 1)",
		)
		.run();
	sqlite.raw
		.query(
			"INSERT INTO pr_collection_members (collection_id, pull_id, added_at) VALUES ('col-1', 'pull-main-in-col', 1)",
		)
		.run();

	const scopedBefore = repoListSchema.parse(
		await (await request("/api/query/v1/repos?collectionId=col-1")).json(),
	);
	expect(
		scopedBefore.projects[0]?.mergeRequirements?.some(
			(g) => g.name === "Draft Only Policy",
		),
	).toBe(false);
	expect(scopedBefore.data[0]?.counts.skipped).toBe(0);

	// Watching the outside release PR must not change the collection-scoped skipped count.
	await addObservation(
		sqlite.db,
		"cli",
		{ pullId: "pull-release-outside" },
		PR_TEST_NOW,
	);
	const scopedAfter = repoListSchema.parse(
		await (await request("/api/query/v1/repos?collectionId=col-1")).json(),
	);
	expect(scopedAfter.data[0]?.counts.skipped).toBe(0);

	const unscoped = repoListSchema.parse(
		await (await request("/api/query/v1/repos")).json(),
	);
	expect(unscoped.data[0]?.counts.skipped).toBe(1);
});
