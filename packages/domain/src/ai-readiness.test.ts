import { expect, test } from "bun:test";
import {
	AI_MODES,
	aiSettingsSchema,
	aiSettingsWriteSchema,
	CLASSIFICATION,
	COMMON_RULES,
	canonicalJson,
	DEFAULT_MAGPIE_GROUP,
	DEFAULT_MAGPIE_URL,
	decisionFingerprint,
	decisionRouteKey,
	decisionState,
	isMainTarget,
	JEV_MODEL,
	JEV_RUBRIC,
	jevResultSchema,
	MAGPIE_DEFAULT_GROUPS,
	magpieGroupSchema,
	normalizeMagpieUrl,
	partialBuildAdvice,
	policyCatalog,
	policyInstructions,
	presentReadiness,
	readinessBadge,
	readinessShortcut,
} from "./ai-readiness.js";
import { demoWorkspace } from "./demo.js";
import {
	checksValidity,
	evaluatePull,
	interpretPull,
	providerCheckState,
} from "./state-machine.js";
import {
	approvalCount,
	type Policy,
	projectMergeRequirements,
	pullRequirements,
} from "./workbench.js";

const now = 1800000000;
const demo = demoWorkspace(now),
	project = demo.projects[0]!;
const pull = {
	...demo.pullRequests[0]!,
	projectId: project.id,
	state: "open" as const,
	draft: false,
};
const policy: Policy = {
	id: "policy-1",
	name: "Policy",
	kind: "build",
	definitionId: "42",
	state: "running",
	required: true,
	detail: "Resolve X, then rerun",
	owner: "Owner",
	evidence: {
		status: "running",
		isBlocking: true,
		isEnabled: true,
		buildId: "1",
	},
};
const result = jevResultSchema.parse({
	kind: "running",
	model: JEV_MODEL,
	rubric: JEV_RUBRIC,
	fingerprint: "test",
	evaluatedAt: new Date(now * 1000).toISOString(),
	probabilities: { running: 1, attention: 0, unknown: 0 },
	confidence: 1,
});
test("operational states cannot masquerade as a current model judgment", () => {
	expect(readinessBadge(presentReadiness("complete", result))).toMatchObject({
		kind: "running",
		current: result,
		previous: null,
	});
	expect(
		presentReadiness("complete", {
			...result,
			kind: "attention",
		}).nextAction,
	).toContain("inspection");
	expect(
		presentReadiness("complete", { ...result, kind: "waiting" }).kind,
	).toBe("waiting");
	for (const status of [
		"pending",
		"running",
		"error",
		"not_watched",
	] as const) {
		const value = presentReadiness(
			status,
			null,
			status === "error" ? "failed" : null,
			result,
		);
		expect(value.current).toBeNull();
		expect(value.kind).toBe(status === "error" ? "error" : "unknown");
		expect(readinessBadge(value).kind).toBe(
			status === "not_watched" ? "unknown" : result.kind,
		);
		if (status !== "not_watched")
			expect(value.nextAction).toBe("Wait for ongoing work or more evidence.");
		const empty = presentReadiness(status);
		expect(readinessBadge(empty)).toBe(empty);
	}
});
test("provider vocabulary, expiry and review semantics remain raw evidence separate from Jev", () => {
	const states = {
		approved: "passed",
		succeeded: "passed",
		success: "passed",
		notApplicable: "skipped",
		skipped: "skipped",
		failed: "failed",
		failure: "failed",
		error: "failed",
		rejected: "failed",
		broken: "failed",
		partiallySucceeded: "failed",
		running: "running",
		inProgress: "running",
		cancelling: "running",
		queued: "queued",
		notStarted: "queued",
		waiting: "waiting",
		pending: "waiting",
		canceled: "canceled",
		cancelled: "canceled",
		newState: "unknown",
	} as const;
	for (const [raw, state] of Object.entries(states))
		expect(providerCheckState(raw)).toBe(state);
	const interpreted = interpretPull({
		...pull,
		policies: [
			{ ...policy, evidence: { status: "approved", isExpired: true } },
			{ ...policy, id: "status-check", evidence: { status: "pending" } },
			{
				...policy,
				id: "review",
				kind: "review",
				evidence: {
					typeId: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd",
					status: "queued",
					minimumApproverCount: 3,
					creatorVoteCounts: false,
					allowDownvotes: true,
				},
			},
		],
		reviewers: [
			...[-10, -5, 0, 5, 10].map((vote, i) => ({
				id: String(i),
				name: "Reviewer",
				vote: "pending" as const,
				providerVote: vote,
				required: true,
			})),
			{ ...pull.author, vote: "approved" as const, required: true },
		],
	});
	expect(interpreted.policies[0]).toMatchObject({
		expired: true,
		state: "failed",
	});
	expect(interpreted.policies[1]?.state).toBe("running");
	expect(interpreted.requiredApprovals).toBe(3);
	expect(approvalCount(interpreted)).toBe(2);
	expect(checksValidity({ ...pull, checksObservedAt: null })).toBe("missing");
	expect(checksValidity({ ...pull, checksInvalidated: true })).toBe(
		"invalidated",
	);
	expect(evaluatePull(interpreted, project)).not.toHaveProperty("readiness");
	expect(pullRequirements(interpreted, project).length).toBeGreaterThan(0);
});
test("logical catalogs retain source scopes and distinct pipeline definitions including advisory policies", () => {
	const snapshot = {
		...pull,
		policies: [
			policy,
			{
				...policy,
				id: "policy-2",
				evidence: {
					scope: [{ repositoryId: "other", refName: "refs/heads/main" }],
				},
			},
			{
				...policy,
				id: "optional",
				name: "Advisory",
				kind: "policy" as const,
				required: false,
			},
		],
		builds: [
			{
				id: "unlinked",
				name: "Second CI",
				number: 1,
				definitionId: "43",
				state: "unknown" as const,
				required: true,
				stages: [],
			},
		],
	};
	const catalog = policyCatalog(project, [snapshot]);
	expect(catalog.find((g) => g.id === "build:42")?.sourceIds).toEqual([
		"policy-1",
		"policy-2",
	]);
	expect(catalog.some((g) => g.name === "Advisory")).toBe(true);
	expect(catalog.some((g) => g.definitionId === "43")).toBe(true);
	const repeated = projectMergeRequirements(
		{ ...project, mergeRequirements: catalog },
		[snapshot],
	);
	expect(repeated.find((g) => g.definitionId === "42")?.sourceIds).toContain(
		"policy-2",
	);
	for (const mergeable of ["clear", "conflicts", "unknown"] as const)
		expect(
			pullRequirements({ ...snapshot, mergeable }, project).find(
				(g) => g.kind === "conflict",
			)?.state,
		).toBe(
			({ clear: "passed", conflicts: "failed", unknown: "unknown" } as const)[
				mergeable
			],
		);
});
test("renaming a discovered policy retains its stable instruction identity", () => {
	const original = {
		...pull,
		policies: [{ ...policy, kind: "policy" as const, definitionId: undefined }],
		builds: [],
	};
	const catalog = policyCatalog(project, [original]);
	const gate = catalog.find((g) => g.sourceIds?.includes(policy.id))!;
	const renamed = policyCatalog({ ...project, mergeRequirements: catalog }, [
		{
			...original,
			policies: original.policies.map((p) => ({
				...p,
				name: "Renamed policy",
			})),
		},
	]);
	expect(renamed.find((g) => g.id === gate.id)?.name).toBe("Renamed policy");
});

test("only exact main/master target names are eligible for Jev", () => {
	for (const targetBranch of [
		"main",
		"master",
		"refs/heads/main",
		"refs/heads/master",
	])
		expect(isMainTarget({ targetBranch })).toBe(true);
	for (const targetBranch of [
		"release/main",
		"MAIN",
		"master/feature",
		"refs/heads/mainline",
		"users/topic",
		"",
	])
		expect(isMainTarget({ targetBranch })).toBe(false);
});

test("concise evidence retains conflicting conclusions and scoped instructions without operational detail", async () => {
	const snapshot = {
		...pull,
		headSha: "head",
		policies: [
			policy,
			{
				...policy,
				id: "other-evaluation",
				state: "failed" as const,
				evidence: { ...policy.evidence, isExpired: true },
			},
		],
		builds: [
			{
				id: "b",
				name: "CI",
				number: 1,
				definitionId: "42",
				state: "passed" as const,
				required: true,
				evidence: { sourceSha: "head", result: "succeeded" },
				stages: [],
			},
		],
	};
	const config = {
		...project,
		policyContext: {
			default: [
				{ gateId: "build:42", description: "Inspect expiry; otherwise wait." },
			],
			repositories: {},
		},
	};
	const state = decisionState(snapshot, config);
	expect(
		structuredClone(
			state.evidence.requirements.find((r) => r.kind === "build"),
		),
	).toMatchObject({
		instructions: "Inspect expiry; otherwise wait.",
		facts: expect.arrayContaining([
			{
				source: "build",
				state: "passed",
				required: true,
				commitMatch: "match",
				providerResult: "succeeded",
			},
			expect.objectContaining({
				source: "policy",
				isExpired: true,
				state: "unsatisfied",
			}),
		]),
	});
	const serialized = JSON.stringify(state);
	for (const omitted of [
		"headSha",
		"stages",
		"durationSeconds",
		"Resolve X",
		"other-evaluation",
	])
		expect(serialized).not.toContain(omitted);
	const later = {
		...snapshot,
		id: "different-pr",
		title: "Different title",
		number: 999,
		observedAt: now + 5000,
		updatedAt: now + 5000,
		policies: [...snapshot.policies].reverse(),
		builds: snapshot.builds.map((b) => ({
			...b,
			id: "new-build-id",
			number: 22,
			stages: [
				{
					id: "x",
					name: "Test",
					state: "failed" as const,
					required: true,
					owner: "someone",
					detail: "Private error",
					durationSeconds: 5,
				},
			],
		})),
	};
	expect(await decisionFingerprint(state)).toBe(
		await decisionFingerprint(decisionState(later, config)),
	);
	expect(await decisionFingerprint(state)).not.toBe(
		await decisionFingerprint(
			decisionState({ ...snapshot, checksInvalidated: true }, config),
		),
	);
	expect(await decisionFingerprint(state)).not.toBe(
		await decisionFingerprint(
			decisionState(
				{
					...snapshot,
					policies: [
						{ ...policy, evidence: { ...policy.evidence, isExpired: false } },
					],
				},
				config,
			),
		),
	);
	const scoped = {
		...config,
		policyContext: {
			...config.policyContext,
			repositories: {
				[pull.repository.id]: [
					{ gateId: "build:42", description: "Repository-specific meaning" },
				],
			},
		},
	};
	expect(JSON.stringify(decisionState(snapshot, scoped))).toContain(
		"Repository-specific meaning",
	);
	expect(
		JSON.stringify(
			decisionState(snapshot, {
				...config,
				policyContext: { default: [], repositories: {} },
			}),
		),
	).not.toContain("Inspect expiry");
	expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
});

test("unmet review conditions remain distinct from build failures and explicit expiry", () => {
	const snapshot = {
		...pull,
		policies: [
			{
				...policy,
				evidence: {
					status: "approved",
					isExpired: false,
					buildIsNotCurrent: true,
				},
			},
			{
				...policy,
				id: "review-compliance",
				name: "Review compliance",
				kind: "status" as const,
				definitionId: undefined,
				evidence: { status: "rejected" },
			},
		],
		builds: [
			{
				id: "ci",
				name: "CI",
				definitionId: "42",
				number: 1,
				state: "failed" as const,
				required: true,
				stages: [],
			},
		],
	};
	const facts = decisionState(snapshot, project).evidence.requirements.flatMap(
		(r) => r.facts,
	);
	expect(facts).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: "policy", state: "unsatisfied" }),
			expect.objectContaining({ source: "build", state: "failed" }),
			expect.objectContaining({
				source: "policy",
				state: "satisfied",
				isExpired: false,
				buildIsNotCurrent: true,
			}),
		]),
	);
	expect(snapshot.policies[1]?.evidence.status).toBe("rejected");
});

test("PoP is a Jev choice with strict Ready and unchanged build failures", () => {
	expect(JEV_RUBRIC).toBe("signoff-evidence-v9");
	expect(CLASSIFICATION.pop_needed).toContain(
		"only the author's final Proof Of Presence",
	);
	expect(COMMON_RULES).toContain("classify PoP Needed, never Ready");
	const popResult = jevResultSchema.parse({
		kind: "pop_needed",
		model: JEV_MODEL,
		rubric: JEV_RUBRIC,
		fingerprint: "pop",
		evaluatedAt: new Date(now * 1000).toISOString(),
		probabilities: { pop_needed: 1 },
		confidence: 1,
	});
	expect(presentReadiness("complete", popResult)).toMatchObject({
		kind: "pop_needed",
		label: "PoP Needed",
	});
	expect(presentReadiness("complete", popResult).nextAction).toContain(
		"in person",
	);
	expect(providerCheckState("partiallySucceeded")).toBe("failed");
});

test("partial build evidence and stage advice preserve failure semantics", () => {
	const build = {
		id: "ci",
		name: "CI",
		number: 1,
		state: "failed" as const,
		required: true,
		evidence: { status: "completed", result: "partiallySucceeded" },
		stages: [
			{
				id: "verification",
				name: "Verification",
				durationSeconds: null,
				state: "unknown" as const,
				required: true,
				owner: "CI",
				detail: "",
				evidence: { result: "succeededWithIssues" },
			},
		],
	};
	const snapshot = { ...pull, builds: [build], policies: [] };
	expect(
		decisionState(snapshot, project).evidence.requirements.flatMap(
			(r) => r.facts,
		),
	).toContainEqual(
		expect.objectContaining({
			source: "build",
			state: "failed",
			providerResult: "partiallySucceeded",
		}),
	);
	expect(partialBuildAdvice(snapshot)?.text).toContain(
		"Rerun the unsuccessful stage(s): Verification.",
	);
	expect(
		partialBuildAdvice({
			...snapshot,
			builds: [
				{
					...build,
					stages: [
						{
							id: "v",
							name: "Verification",
							durationSeconds: null,
							state: "failed",
							required: true,
							owner: "CI",
							detail: "",
						},
						{
							id: "a",
							name: "Alpha",
							durationSeconds: null,
							state: "failed",
							required: true,
							owner: "CI",
							detail: "",
						},
						{
							id: "b",
							name: "Beta",
							durationSeconds: null,
							state: "failed",
							required: true,
							owner: "CI",
							detail: "",
						},
					],
				},
			],
		})?.text,
	).toContain("Rerun the unsuccessful stage(s): Alpha, Beta, Verification.");
	expect(
		partialBuildAdvice({ ...snapshot, builds: [{ ...build, stages: [] }] })
			?.text,
	).toContain("Rerun the failed stage");
	expect(
		partialBuildAdvice({
			...snapshot,
			builds: [{ ...build, evidence: { result: "failed" } }],
		}),
	).toBeNull();
	expect(
		partialBuildAdvice({
			...snapshot,
			builds: [{ ...build, required: false }],
		}),
	).toBeNull();
});

test("shortcuts and repository-scoped policy context are independent of model judgments", () => {
	expect(
		readinessShortcut({ ...pull, targetBranch: "feature/new" }, true),
	).toBe("skipped");
	expect(
		readinessShortcut(
			{ ...pull, targetBranch: "main", mergeable: "conflicts" },
			true,
		),
	).toBe("conflict");
	expect(
		readinessShortcut(
			{ ...pull, targetBranch: "main", mergeable: "conflicts" },
			false,
		),
	).toBeNull();
	expect(readinessShortcut(undefined, true)).toBeNull();
	const config = {
		...project,
		policyContext: {
			default: [{ gateId: "default", description: "Default" }],
			repositories: { [pull.repository.id]: [] },
		},
	};
	expect(policyInstructions(config)).toHaveLength(1);
	expect(policyInstructions(config, pull.repository.id)).toEqual([]);
	expect(policyInstructions({ ...project, policyContext: undefined })).toEqual(
		[],
	);
	const evidence = decisionState(
		{
			...pull,
			policies: [
				{
					...policy,
					kind: "review",
					evidence: {
						status: "rejected",
						minimumApproverCount: 2,
						creatorVoteCounts: false,
					},
				},
			],
		},
		project,
	).evidence;
	expect(evidence.requirements.flatMap((r) => r.facts)).toContainEqual(
		expect.objectContaining({
			source: "policy",
			minimumApprovals: 2,
			authorVoteCounts: false,
		}),
	);
});

test("Magpie URL normalization, route keys, schemas, and per-route fingerprints", async () => {
	expect(AI_MODES).toEqual(["api_key", "magpie"]);
	expect(DEFAULT_MAGPIE_URL).toBe("http://127.0.0.1:3425");
	expect(MAGPIE_DEFAULT_GROUPS).toEqual([
		"typesafe/jev-latest",
		"typesafe/jev-preview",
	]);
	expect(DEFAULT_MAGPIE_GROUP).toBe("typesafe/jev-latest");

	expect(normalizeMagpieUrl(" http://127.0.0.1:3425/ ")).toBe(
		"http://127.0.0.1:3425",
	);
	expect(normalizeMagpieUrl("http://127.0.0.1:3425/v1/")).toBe(
		"http://127.0.0.1:3425",
	);
	expect(normalizeMagpieUrl("https://magpie.dev.hexly.ai/v1/systemone")).toBe(
		"https://magpie.dev.hexly.ai",
	);
	expect(normalizeMagpieUrl("https://proxy.example.com/magpie/v1/")).toBe(
		"https://proxy.example.com/magpie",
	);
	for (const bad of [
		"",
		"   ",
		"not-a-url",
		"ftp://127.0.0.1:3425",
		"http://user@127.0.0.1:3425",
		`http://${["user", "secret"].join(":")}@127.0.0.1:3425`,
		"http://127.0.0.1:3425?foo=bar",
		"http://127.0.0.1:3425#hash",
	])
		expect(normalizeMagpieUrl(bad)).toBeNull();

	expect(magpieGroupSchema.parse(" group/gemini-decision ")).toBe(
		"group/gemini-decision",
	);
	expect(() => magpieGroupSchema.parse("bad group")).toThrow();
	expect(() => magpieGroupSchema.parse("   ")).toThrow();

	expect(
		decisionRouteKey({ mode: "api_key", magpieGroup: "typesafe/jev-latest" }),
	).toBe(JEV_MODEL);
	expect(
		decisionRouteKey({ mode: "magpie", magpieGroup: "typesafe/jev-latest" }),
	).toBe("magpie:typesafe/jev-latest");

	const state = { pr: 1 };
	expect(await decisionFingerprint(state)).toBe(
		await decisionFingerprint(state, JEV_MODEL),
	);
	expect(
		await decisionFingerprint(state, "magpie:typesafe/jev-latest"),
	).not.toBe(await decisionFingerprint(state, "magpie:typesafe/jev-preview"));

	expect(
		jevResultSchema.parse({
			...result,
			route: "magpie:typesafe/jev-latest",
		}).route,
	).toBe("magpie:typesafe/jev-latest");
	expect(jevResultSchema.parse(result).route).toBeUndefined();

	expect(
		aiSettingsSchema.parse({
			mode: "magpie",
			configured: true,
			hasApiKey: false,
			storageReady: false,
			magpieUrl: DEFAULT_MAGPIE_URL,
			magpieGroup: DEFAULT_MAGPIE_GROUP,
			magpiePresets: [...MAGPIE_DEFAULT_GROUPS],
			revision: 2,
			testedAt: null,
			testState: "untested",
			testError: null,
			model: DEFAULT_MAGPIE_GROUP,
			rubric: JEV_RUBRIC,
		}),
	).toMatchObject({ mode: "magpie", magpieGroup: "typesafe/jev-latest" });

	expect(
		aiSettingsWriteSchema.parse({
			mode: "api_key",
			revision: 1,
		}),
	).toEqual({ mode: "api_key", revision: 1 });
	expect(
		aiSettingsWriteSchema.parse({
			mode: "magpie",
			revision: 2,
			magpieUrl: DEFAULT_MAGPIE_URL,
			magpieGroup: "typesafe/jev-preview",
		}),
	).toEqual({
		mode: "magpie",
		revision: 2,
		magpieUrl: DEFAULT_MAGPIE_URL,
		magpieGroup: "typesafe/jev-preview",
	});
});
