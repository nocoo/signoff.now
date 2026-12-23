import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { presentReadiness } from "@signoff/domain/ai-readiness";
import { demoWorkspace } from "@signoff/domain/demo";
import { makeWatchRef, referenceLinks } from "@signoff/domain/monitoring";
import { pullProgress, pullRequirements } from "@signoff/domain/workbench";
import { Command } from "commander";
import { registerWorkbenchCommands } from "./commands";

const now = 1_789_632_000;
const demo = demoWorkspace(now);
const project = { ...demo.projects[0]!, source: "cli" as const };
const pull = { ...demo.pullRequests[0]!, state: "open" as const, draft: false };
const ref = makeWatchRef(project, pull.repository, pull.number);
const iso = (n: number) => new Date(n * 1000).toISOString();
const projectDto = {
	...project,
	source: "live",
	createdAt: iso(project.createdAt),
	updatedAt: iso(project.updatedAt),
	lastScannedAt: null,
	key: project.projectKey,
	url: referenceLinks(ref).project.url,
};
const readiness = presentReadiness("not_watched");
const pullDto = {
	...pull,
	provider: "ado",
	...referenceLinks(ref),
	project: projectDto,
	url: ref.url,
	createdAt: iso(pull.createdAt),
	updatedAt: iso(pull.updatedAt),
	mergedAt: null,
	publishedAt: iso(now),
	activity: [],
	author: { ...pull.author, key: "author-key" },
	observation: null,
	freshness: {
		listObservedAt: iso(now),
		checksObservedAt: iso(now),
		checksValidity: "valid",
		ageSeconds: { list: 0, checks: 0 },
		clockSkew: false,
	},
	readiness,
	checks: pullProgress(pull),
	requirements: pullRequirements(pull, project),
	content: { state: "complete", missing: [] },
};
const envelope = {
	schemaVersion: 1,
	source: "live",
	dataRevision: "1",
	generatedAt: iso(now),
	coverage: { state: "complete", missing: [] },
};
const page = { limit: 100, total: 0, nextCursor: null };
const catalog = { ...envelope, data: [], projects: [projectDto], page };
const list = {
	...envelope,
	data: [pullDto],
	page: { ...page, total: 1 },
	authors: [],
	metrics: {
		open: 1,
		draft: 0,
		running: 0,
		conflict: 0,
		skipped: 0,
		warning: 0,
		ready: 0,
		waiting: 0,
		unknown: 0,
		error: 0,
		attention: 1,
		review_needed: 0,
		pop_needed: 0,
		merged: 0,
		closed: 0,
	},
};
const observation = {
	id: "watch-one",
	source: "live",
	ref,
	pullId: pull.id,
	active: true,
	generation: 3,
	addedAt: iso(now),
	stoppedAt: null,
	stopReason: null,
	pull: null,
};
const inspection = {
	watch: {
		id: observation.id,
		generation: 3,
		active: true,
		addedAt: iso(now),
		stoppedAt: null,
		stopReason: null,
	},
	pr: {
		id: pull.id,
		number: pull.number,
		title: null,
		url: ref.url,
		provider: "ado",
		organization: ref.organization,
		project: {
			signoffId: project.id,
			providerId: null,
			name: project.projectKey,
		},
		repository: pull.repository,
		author: null,
		lifecycle: null,
		draft: null,
		providerStatus: null,
		providerMergeStatus: null,
		sourceBranch: null,
		targetBranch: null,
		headSha: null,
		targetSha: null,
		targetShaSource: "unknown",
		mergeSha: null,
		mergeability: "unknown",
		createdAt: null,
		updatedAt: null,
		collection: {
			observedAt: null,
			coverage: "not_collected",
			missing: [],
			lastAttempt: null,
		},
	},
	readiness: {
		state: null,
		source: null,
		evaluatedAt: null,
		isCurrent: false,
		phase: "collecting",
		model: null,
		rubric: null,
		fingerprint: null,
		reusedAt: null,
		update: {
			state: "blocked",
			reason: "awaiting_collection",
			notBefore: null,
			error: null,
		},
	},
	nextAction: null,
	checks: {
		observedAt: null,
		coverage: "not_collected",
		missing: [],
		lastAttempt: null,
		validity: "missing",
		items: [],
	},
	builds: [],
	reviews: {
		observedAt: null,
		individualApproved: 0,
		groupApproved: 0,
		unclassifiedApproved: 0,
		requirementsSource: "checks",
		reviewers: [],
	},
};
const status = {
	schemaVersion: 1,
	source: "live",
	generatedAt: iso(now),
	connection: { state: "ready", lastSeenAt: iso(now), message: "Idle" },
	queue: { running: 0, queued: 0, authRequired: 0 },
	watching: 0,
	pendingFirstResult: 0,
	detailCooldownSeconds: 300,
	listCooldownSeconds: 600,
	discovery: "scheduled",
	jobs: [],
	rounds: [],
};
const job = {
	id: "job-one",
	source: "live",
	kind: "refresh",
	state: "queued",
	projectId: project.id,
	projectRevision: 1,
	scope: [pull.repository.id],
	reason: null,
	error: null,
	message: "Queued",
	requestedAt: iso(now),
	updatedAt: iso(now),
	startedAt: null,
	completedAt: null,
	notBefore: iso(now),
	progress: { completed: 0, total: 1 },
	observation: { id: observation.id, generation: 3 },
	repositories: [],
};
let stdout: string;
let stderr: string;
let calls: { url: URL; method: string; body: Record<string, unknown> | null }[];
let reply: (
	url: URL,
	body: Record<string, unknown> | null,
	method: string,
) => Response;
let restore: { mockRestore: () => void }[];
beforeEach(() => {
	stdout = "";
	stderr = "";
	calls = [];
	process.exitCode = 0;
	reply = () => Response.json({ jobs: [] });
	restore = [
		spyOn(process.stdout, "write").mockImplementation((chunk) => {
			stdout += String(chunk);
			return true;
		}),
		spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderr += String(chunk);
			return true;
		}),
		spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					const url = new URL(String(input));
					const body = init?.body ? JSON.parse(String(init.body)) : null;
					const method = init?.method ?? "GET";
					calls.push({ url, body, method });
					expect(url.hostname).toBe("127.0.0.1");
					expect(init?.redirect).toBe("error");
					return reply(url, body, method);
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		),
	];
});
afterEach(() => {
	for (const spy of restore) spy.mockRestore();
	process.exitCode = 0;
});
async function cli(...args: string[]) {
	const program = new Command().name("signoff").exitOverride();
	registerWorkbenchCommands(program);
	await program.parseAsync(["--api-base", "http://127.0.0.1:37042", ...args], {
		from: "user",
	});
}

test("explicit import queues only sorted unique PR numbers and preserves per-number receipts", async () => {
	const repositoryUrl = referenceLinks(ref).repository.url;
	const receipts = [10, 20].map((number) => ({
		id: `import-${number}`,
		kind: "import",
		importNumber: number,
		state: "queued",
		coalesced: number === 10,
		notBefore: iso(now),
	}));
	reply = () => Response.json({ jobs: receipts });
	await cli("pr", "import", "20", "10", "20", "--repo", repositoryUrl);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({
		method: "POST",
		body: { source: "live", repositoryUrl, numbers: [10, 20] },
	});
	expect(calls[0]!.url.pathname).toBe("/api/commands/v1/import-prs");
	expect(JSON.parse(stdout)).toEqual({ jobs: receipts });
	expect(process.exitCode).toBe(0);
});
test.each(["0", "-1", "1.5", "01", "9007199254740992"])(
	"explicit import rejects invalid number %s before any request",
	async (number) => {
		await expect(
			cli(
				"pr",
				"import",
				"--repo",
				referenceLinks(ref).repository.url,
				"--",
				number,
			),
		).rejects.toThrow();
		expect(calls).toHaveLength(0);
		expect(stdout).toBe("");
	},
);
test("explicit import rejects Sample and invalid repository URLs before any request", async () => {
	await expect(
		cli(
			"--source",
			"sample",
			"pr",
			"import",
			"10",
			"--repo",
			referenceLinks(ref).repository.url,
		),
	).rejects.toThrow("Live only");
	await expect(
		cli("pr", "import", "10", "--repo", "https://foreign.test/repo"),
	).rejects.toThrow();
	expect(calls).toHaveLength(0);
});
test("explicit import does not print successful receipts when the API rejects scope", async () => {
	reply = () =>
		Response.json(
			{
				error: {
					code: "INVALID_SCOPE",
					message: "Repository outside registered scope",
					retryable: false,
				},
			},
			{ status: 400 },
		);
	await expect(
		cli("pr", "import", "10", "--repo", referenceLinks(ref).repository.url),
	).rejects.toThrow();
	expect(calls).toHaveLength(1);
	expect(stdout).toBe("");
});
test.each([
	"queued",
	"running",
	"succeeded",
	"failed",
	"partial",
	"canceled",
	"auth_required",
])(
	"cached import job %s prints its per-number result and preserves non-success exit behavior",
	async (state) => {
		const failure = ["failed", "partial", "canceled", "auth_required"].includes(
			state,
		);
		const returned = {
			...job,
			kind: "import",
			importNumber: 10,
			state,
			result: state === "succeeded" ? pull : null,
			error: failure ? "not_found" : null,
		};
		reply = () => Response.json(returned);
		await cli("job", "get", job.id);
		expect(JSON.parse(stdout)).toMatchObject({
			kind: "import",
			importNumber: 10,
			state,
			result: returned.result,
		});
		expect(process.exitCode).toBe(failure ? 3 : 0);
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
	},
);

test("list options preserve repeated scope/author filters and --all buffers every page", async () => {
	reply = (url) =>
		Response.json({
			...list,
			data: url.searchParams.has("cursor") ? [] : list.data,
			page: {
				...page,
				total: 1,
				nextCursor: url.searchParams.has("cursor") ? null : "next",
			},
		});
	await cli(
		"pr",
		"list",
		"--repo",
		referenceLinks(ref).repository.url,
		"--repo",
		"https://github.com/nocoo/signoff.now",
		"--provider",
		"ado",
		"--org",
		project.organization,
		"--project",
		project.projectKey,
		"--state",
		"all",
		"--draft",
		"include",
		"--author",
		"one",
		"--author",
		"two",
		"--watching",
		"--all",
		"--pretty",
	);
	expect(calls).toHaveLength(2);
	expect(calls[0]!.url.searchParams.getAll("author")).toEqual(["one", "two"]);
	expect(calls[0]!.url.searchParams.getAll("repo")).toHaveLength(2);
	expect(JSON.parse(stdout).data).toHaveLength(1);
	expect(stdout).toContain("\n  ");
	expect(stderr).toBe("");
});
test("PR and watch lookup support cached IDs, scoped numbers and URLs", async () => {
	reply = (url) =>
		Response.json(
			url.pathname.includes("observations")
				? { ...envelope, schemaVersion: 2, data: inspection }
				: { ...envelope, data: pullDto },
		);
	await cli("pr", "get", pull.id);
	await cli(
		"pr",
		"get",
		String(pull.number),
		"--repo",
		referenceLinks(ref).repository.url,
	);
	await cli("pr", "get", ref.url);
	expect(calls[0]!.url.pathname).toContain(encodeURIComponent(pull.id));
	expect(calls[1]!.url.searchParams.get("number")).toBe(String(pull.number));
	stdout = "";
	reply = (_url, _body, method) =>
		Response.json(
			method === "GET"
				? { ...envelope, schemaVersion: 2, data: inspection }
				: { results: [{ status: "removed", observation }] },
		);
	await cli("watch", "remove", ref.url, pull.id);
	expect(
		calls.filter((c) => c.method === "POST").map((c) => c.body?.items),
	).toEqual([
		[{ id: observation.id, generation: 3 }],
		[{ id: observation.id, generation: 3 }],
	]);
});

test("PR reads expose compact bot summaries in JSON and table without provider work", async () => {
	const judgment = {
		kind: "pop_needed" as const,
		model: "test",
		rubric: "test",
		fingerprint: "f",
		evaluatedAt: iso(now),
		probabilities: { pop_needed: 1 },
		confidence: 1,
		reusedAt: null,
	};
	const dto = { ...pullDto, readiness: presentReadiness("complete", judgment) };
	reply = () => Response.json({ ...envelope, data: dto });
	await cli("pr", "get", pull.id, "--summary");
	const compact = JSON.parse(stdout).data;
	expect(compact.summary.readiness).toMatchObject({
		kind: "pop_needed",
		label: "PoP Needed",
		isCurrent: true,
	});
	expect(compact.policies).toBeUndefined();
	stdout = "";
	reply = () => Response.json({ ...list, data: [dto] });
	await cli("pr", "list", "--summary", "--format", "table");
	expect(stdout).toContain("pop_needed");
	expect(stdout).toContain("NEXT ACTION");
	expect(stdout).toContain("BLOCKERS");
	stdout = "";
	reply = () =>
		Response.json({ ...envelope, schemaVersion: 2, data: [inspection], page });
	await cli("watch", "list", "--summary");
	expect(JSON.parse(stdout).data[0].summary.approvals).toEqual({
		approved: null,
		required: null,
		remaining: null,
		requiredReviewersPending: null,
	});
	expect(calls.every((call) => call.method === "GET")).toBe(true);
});

test("collection names and IDs resolve within the source and paginate cache-only", async () => {
	const collection = {
		id: "collection-1",
		source: "live",
		name: "My PRs",
		description: "",
		color: "blue",
		icon: "layers",
		revision: 1,
		createdAt: now,
		updatedAt: now,
		counts: { total: 1, open: 1, draft: 0, merged: 0, closed: 0 },
	};
	reply = (url) =>
		Response.json(
			url.pathname === "/api/pr-collections" ? { items: [collection] } : list,
		);
	for (const reference of ["My PRs", "collection-1"]) {
		await cli("pr", "list", "--collection", reference, "--all");
		expect(calls.at(-1)?.url.searchParams.get("collectionId")).toBe(
			collection.id,
		);
	}
	await expect(cli("pr", "list", "--collection", "missing")).rejects.toThrow(
		"Collection not found",
	);
	reply = () =>
		Response.json({ items: [collection, { ...collection, id: "duplicate" }] });
	await expect(cli("pr", "list", "--collection", "my prs")).rejects.toThrow(
		"ambiguous",
	);
	expect(calls.every((call) => call.method === "GET")).toBe(true);
});
test("batch failures retain item results with a nonzero exit and clean structured stderr", async () => {
	reply = () =>
		Response.json({
			results: [
				{ status: "added", observation },
				{
					status: "rejected",
					error: { code: "PR_TERMINAL", message: "Closed", retryable: false },
				},
			],
		});
	await cli("watch", "add", pull.id, "closed-pr");
	expect(process.exitCode).toBe(3);
	expect(JSON.parse(stdout).results).toHaveLength(2);
	expect(JSON.parse(stderr).error.code).toBe("PARTIAL_FAILURE");
	stdout = "";
	stderr = "";
	reply = () =>
		Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
	await cli("watch", "remove", pull.id);
	expect(JSON.parse(stdout).results[0].status).toBe("not_found");
	stdout = "";
	reply = () =>
		Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503 });
	await expect(cli("watch", "remove", pull.id)).rejects.toMatchObject({
		status: 503,
	});
	expect(stdout).toBe("");
});
test("cached status, job and observation list need only local GET requests", async () => {
	reply = (url) =>
		Response.json(
			url.pathname.endsWith("collector")
				? status
				: url.pathname.includes("jobs")
					? job
					: {
							...envelope,
							schemaVersion: 2,
							data: [inspection],
							page: { ...page, total: 1 },
						},
		);
	await cli("status");
	stdout = "";
	await cli("job", "get", "job-one");
	expect(JSON.parse(stdout).id).toBe(job.id);
	stdout = "";
	await cli("watch", "list", "--include-stopped");
	expect(calls.at(-1)?.url.searchParams.get("includeStopped")).toBe("true");
	expect(calls.every((c) => c.method === "GET")).toBe(true);
});
test("batch removal reports a middle ambiguous lookup and continues independent targets", async () => {
	reply = (url, _body, method) => {
		if (url.searchParams.get("pullId") === "ambiguous")
			return Response.json(
				{
					error: {
						code: "REFERENCE_AMBIGUOUS",
						message: "Choose a repository ID",
						retryable: false,
					},
				},
				{ status: 409 },
			);
		return Response.json(
			method === "GET"
				? { ...envelope, schemaVersion: 2, data: inspection }
				: { results: [{ status: "removed", observation }] },
		);
	};
	await cli("watch", "remove", "first", "ambiguous", "third");
	expect(process.exitCode).toBe(3);
	expect(
		JSON.parse(stdout).results.map((item: { status: string }) => item.status),
	).toEqual(["removed", "rejected", "removed"]);
	expect(JSON.parse(stdout).results[1].error.code).toBe("REFERENCE_AMBIGUOUS");
	expect(JSON.parse(stderr).error.code).toBe("PARTIAL_FAILURE");
	expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
});
test.each([400, 422])(
	"batch removal keeps malformed item errors separate from service errors (%s)",
	async (httpStatus) => {
		reply = () => Response.json(null, { status: httpStatus });
		await cli("watch", "remove", "first", "second");
		expect(process.exitCode).toBe(3);
		expect(
			JSON.parse(stdout).results.map(
				(item: { error: { code: string } }) => item.error.code,
			),
		).toEqual(["COMMAND_REJECTED", "COMMAND_REJECTED"]);
		expect(calls).toHaveLength(2);
	},
);
test.each([503, 0])(
	"batch removal preserves acknowledged receipts before a fatal service error (%s)",
	async (httpStatus) => {
		reply = (url, _body, method) => {
			if (url.searchParams.get("pullId") === "unavailable") {
				if (!httpStatus) throw new Error("Connection lost");
				return Response.json(
					{ error: { code: "UNAVAILABLE" } },
					{ status: httpStatus },
				);
			}
			return Response.json(
				method === "GET"
					? { ...envelope, schemaVersion: 2, data: inspection }
					: { results: [{ status: "removed", observation }] },
			);
		};
		await expect(
			cli("watch", "remove", "first", "unavailable", "third"),
		).rejects.toBeTruthy();
		expect(
			JSON.parse(stdout).results.map((item: { status: string }) => item.status),
		).toEqual(["removed"]);
		expect(
			calls.some((call) => call.url.searchParams.get("pullId") === "third"),
		).toBe(false);
	},
);
test("discovery and each refresh form enqueue commands without reading providers", async () => {
	await cli("discover", "--repo", referenceLinks(ref).repository.url);
	await cli("refresh", "--all");
	await cli("refresh", "--pr", ref.url);
	await cli("refresh", "--repo", referenceLinks(ref).repository.url);
	expect(calls.map((c) => c.body?.target)).toEqual([
		undefined,
		{ all: true },
		{ url: ref.url },
		{ repositoryUrl: referenceLinks(ref).repository.url },
	]);
});
test("invalid options fail before requests, including ambiguous scope and unsafe timeouts", async () => {
	for (const args of [
		["pr", "list", "--all", "--cursor", "x"],
		["pr", "list", "--draft", "only", "--state", "merged"],
		["refresh"],
		["refresh", "--all", "--pr", "id"],
		["--timeout", "0s", "status"],
		["--timeout", "6m", "status"],
		["--timeout", "nope", "status"],
		["repo", "add", "https://github.com/nocoo/signoff.now"],
		["--source", "sample", "repo", "add", referenceLinks(ref).repository.url],
	])
		await expect(cli(...args)).rejects.toThrow();
	expect(calls).toHaveLength(0);
	reply = () => Response.json(status);
	await cli("--timeout", "500ms", "status");
	await cli("--timeout", "1m", "status");
});
test("repo registration creates and extends scopes without discovery; aliases queue explicitly", async () => {
	let projects: (typeof projectDto)[] = [];
	reply = (url, body, _method) => {
		if (url.pathname.endsWith("repos"))
			return Response.json({ ...catalog, projects });
		if (url.pathname.includes("projects")) {
			const saved = { ...project, ...body };
			projects = [{ ...projectDto, repositories: saved.repositories }];
			return Response.json(saved);
		}
		return Response.json({ jobs: [] });
	};
	const repositoryUrl = referenceLinks(ref).repository.url;
	await cli("repo", "add", repositoryUrl);
	expect(calls.some((c) => c.url.pathname.includes("discover"))).toBe(false);
	await cli("repo", "add", repositoryUrl);
	expect(calls.at(-1)?.method).toBe("GET");
	await cli("repo", "add", repositoryUrl.replace(/[^/]+$/, "additional"));
	expect(calls.at(-1)?.method).toBe("PATCH");
	await cli("repo", "list");
});
test("table output escapes control characters and includes readable PR data", async () => {
	reply = () =>
		Response.json({
			...list,
			data: [{ ...pullDto, title: "Title\n\u001b[31m" }],
		});
	await cli("pr", "list", "--format", "table");
	expect(stdout).toContain("Title  [31m");
	expect(stdout).not.toContain("\u001b");
	stdout = "";
	reply = () =>
		Response.json({
			...envelope,
			schemaVersion: 2,
			data: [inspection],
			page: { ...page, total: 1 },
		});
	await cli("watch", "list", "--format", "table");
	expect(stdout).toContain("watching");
	stdout = "";
	reply = () => Response.json(job);
	await cli("job", "get", job.id, "--format", "table");
	expect(stdout).toContain("Queued");
});

test("table output formats blockers, stopped watches, batch results, and job receipts", async () => {
	const blockedPull = {
		...pullDto,
		policies: [
			{
				id: "policy-review",
				name: "Minimum number of reviewers",
				kind: "review" as const,
				required: true,
				state: "failed" as const,
				detail: "2 approvals required",
				owner: "Reviewers",
			},
			{
				id: "policy-pop",
				name: "Proof of Presence (PoP)",
				kind: "policy" as const,
				required: true,
				state: "failed" as const,
				detail: "PoP pending",
				owner: "Author",
			},
		],
	};
	reply = () => Response.json({ ...list, data: [blockedPull] });
	await cli("pr", "list", "--summary", "--format", "table");
	expect(stdout).toContain("review: Minimum number of reviewers [failed]");
	expect(stdout).toContain("attention: Proof of Presence (PoP) [failed]");

	stdout = "";
	const stoppedInspection = {
		...inspection,
		watch: {
			...inspection.watch,
			active: false,
			stoppedAt: iso(now),
			stopReason: "completed",
		},
	};
	reply = () =>
		Response.json({
			...envelope,
			schemaVersion: 2,
			data: [stoppedInspection],
			page: { ...page, total: 1 },
		});
	await cli("watch", "list", "--format", "table");
	expect(stdout).toContain("\tstopped\t");

	stdout = "";
	reply = () =>
		Response.json({
			results: [{ status: "added", observation }],
		});
	await cli("watch", "add", pull.id, "--format", "table");
	expect(stdout).toContain(observation.id);
	expect(stdout).toContain("added");

	stdout = "";
	reply = () =>
		Response.json({
			jobs: [
				{
					id: "discover-1",
					kind: "discover",
					state: "queued",
					coalesced: false,
					notBefore: iso(now),
				},
			],
		});
	await cli(
		"discover",
		"--repo",
		referenceLinks(ref).repository.url,
		"--format",
		"table",
	);
	expect(stdout).toContain("discover-1");
	expect(stdout).toContain("queued");
});

test("repo registration matches existing catalog repositories and rejects ambiguous projects", async () => {
	const links = referenceLinks(ref);
	const repositoryUrl = links.repository.url;
	const repoIdUrl = repositoryUrl.replace(/[^/]+$/, pull.repository.id);
	const baseCounts = {
		...list.metrics,
		watching: 0,
	};
	const catalogRepo = {
		key: `${project.id}:${pull.repository.id}`,
		provider: "ado" as const,
		organization: links.organization,
		project: projectDto,
		repository: {
			id: pull.repository.id,
			name: pull.repository.name,
			url: repositoryUrl,
			projectExternalId: null,
		},
		identityResolved: true,
		lastDiscoveredAt: iso(now),
		coverage: envelope.coverage,
		counts: baseCounts,
	};
	const unresolvedRepo = {
		...catalogRepo,
		key: `${project.id}:unscoped`,
		repository: {
			id: null,
			name: "unscoped",
			url: repositoryUrl.replace(/[^/]+$/, "unscoped"),
			projectExternalId: null,
		},
		identityResolved: false,
	};
	reply = (url, body) => {
		if (url.pathname.endsWith("repos"))
			return Response.json({
				...catalog,
				data: [catalogRepo, unresolvedRepo],
				projects: [{ ...projectDto, repositories: [pull.repository.name] }],
			});
		if (url.pathname.includes("projects")) {
			return Response.json({ ...project, ...body });
		}
		return Response.json({ jobs: [] });
	};
	// Matches existing repository in catalog by provider ID without issuing a PATCH.
	await cli("repo", "add", repoIdUrl);
	expect(calls.every((c) => c.method === "GET")).toBe(true);

	// Registering a distinct repo triggers PATCH after evaluating catalog entries.
	calls = [];
	await cli("repo", "add", repositoryUrl.replace(/[^/]+$/, "brand-new-repo"));
	expect(calls.some((c) => c.method === "PATCH")).toBe(true);

	// Multiple matching projects fail with REFERENCE_AMBIGUOUS.
	reply = () =>
		Response.json({
			...catalog,
			projects: [projectDto, { ...projectDto, id: "project-duplicate" }],
		});
	await expect(cli("repo", "add", repositoryUrl)).rejects.toMatchObject({
		code: "REFERENCE_AMBIGUOUS",
		exitCode: 3,
	});
});
test("daemon shuts down cleanly while an empty watch list stays idle", async () => {
	const listeners = process.listenerCount("SIGTERM");
	reply = (url) => {
		if (url.pathname === "/api/collector/avatars/claim")
			return Response.json([]);
		if (url.pathname.endsWith("schedule"))
			return Response.json({
				kind: "details",
				cooldownSeconds: 300,
				lastCompletedAt: null,
				roundId: null,
				requested: false,
				foregroundUntil: 0,
				totalJobs: 0,
				completedJobs: 0,
			});
		if (url.pathname.endsWith("claim")) {
			process.emit("SIGTERM");
			return Response.json(null);
		}
		return Response.json({});
	};
	await cli("daemon");
	expect(process.listenerCount("SIGTERM")).toBe(listeners);
	expect(
		calls.every(
			(c) =>
				c.url.pathname.startsWith("/api/collector/") ||
				c.url.pathname === "/api/ai/tick",
		),
	).toBe(true);
	expect(calls.filter((c) => c.url.pathname === "/api/ai/tick")).toHaveLength(
		1,
	);
	// A shutdown arriving with a claim constructs no Azure process and exits after recording failure.
	const idleReply = reply;
	reply = (url, body, method) => {
		if (url.pathname !== "/api/collector/claim")
			return idleReply(url, body, method);
		process.emit("SIGTERM");
		return Response.json({
			project,
			leaseToken: "6135303f-09e3-4d29-b7aa-9f09a958c8a8",
			observation: { ...observation, source: "cli", addedAt: now },
			scope: [pull.repository.id],
			targets: [pull],
			job: {
				id: job.id,
				projectId: project.id,
				revision: project.revision,
				state: "running",
				kind: "details",
				pullIds: [pull.id],
				requestedAt: now,
				startedAt: now,
				updatedAt: now,
				completedAt: null,
				completedPulls: 0,
				totalPulls: null,
				message: "",
			},
		});
	};
	await cli("daemon");
	expect(stderr).toContain("aborted");
	expect(process.listenerCount("SIGTERM")).toBe(listeners);
});

test("prints blockers in summary table output", async () => {
	const blockedDto = {
		...pullDto,
		policies: [
			{
				id: "pol-1",
				name: "Build",
				kind: "build" as const,
				state: "failed" as const,
				required: true,
				detail: "Required build",
				owner: "CI",
			},
		],
	};
	reply = () => Response.json({ ...list, data: [blockedDto] });
	await cli("pr", "list", "--summary", "--format", "table");
	expect(stdout).toContain("Build");
});

test("daemon --local bypasses a saved remote connector config and targets loopback", async () => {
	const { mkdirSync, mkdtempSync, rmSync, writeFileSync } =
		await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const xdgDir = mkdtempSync(path.join(tmpdir(), "signoff-local-daemon-"));
	const cfgDir = path.join(xdgDir, "signoff");
	mkdirSync(cfgDir, { recursive: true });
	// Write an expired remote connector config that would throw if read by daemon.
	writeFileSync(
		path.join(cfgDir, "connector.json"),
		JSON.stringify({
			webOrigin: "https://signoff.hexly.ai",
			apiOrigin: "https://signoff-ingest.hexly.ai",
			connectorId: "conn-1",
			token: `sfc_${"a".repeat(43)}`,
			owner: "alice",
			expiresAt: 1,
		}),
	);
	const prevXdg = process.env.XDG_CONFIG_HOME;
	const prevApiBase = process.env.SIGNOFF_QUERY_API_BASE;
	process.env.XDG_CONFIG_HOME = xdgDir;
	delete process.env.SIGNOFF_QUERY_API_BASE;
	try {
		reply = (url) => {
			if (url.pathname.endsWith("claim")) {
				process.emit("SIGTERM");
				return Response.json(null);
			}
			if (url.pathname.endsWith("schedule")) {
				return Response.json({
					kind: "details",
					cooldownSeconds: 300,
					lastCompletedAt: null,
					roundId: null,
					requested: false,
					foregroundUntil: 0,
					totalJobs: 0,
					completedJobs: 0,
				});
			}
			return Response.json({});
		};
		const program = new Command().exitOverride();
		registerWorkbenchCommands(program);
		await program.parseAsync(["daemon", "--local"], { from: "user" });
		expect(calls.length).toBeGreaterThan(0);
		expect(calls.every((c) => c.url.origin === "http://127.0.0.1:7042")).toBe(
			true,
		);
	} finally {
		if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = prevXdg;
		if (prevApiBase !== undefined)
			process.env.SIGNOFF_QUERY_API_BASE = prevApiBase;
		rmSync(xdgDir, { recursive: true, force: true });
	}
});
