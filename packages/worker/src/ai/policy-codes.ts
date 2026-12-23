import { POLICY_CODES } from "@signoff/domain/ai-readiness";

export async function numberPolicies(
	db: D1Database,
	projectId: string,
	gates: { id: string; name?: string; sourceIds?: string[] }[],
) {
	const codes = new Map<string, string>();
	const records = await db
		.prepare(
			"SELECT a.gate_id,p.id,p.code FROM ai_policy_aliases a JOIN ai_policy_codes p ON p.id=a.policy_id WHERE a.project_id=?",
		)
		.bind(projectId)
		.all<{ gate_id: string; id: number; code: string | null }>();
	const known = new Map(records.results.map((r) => [r.gate_id, r]));
	for (const r of records.results) codes.set(r.gate_id, r.code ?? `P${r.id}`);

	const uniqueGates = [...new Map(gates.map((g) => [g.id, g])).values()];
	const missingNames = new Set<string>();
	for (const gate of uniqueGates) {
		if (gate.id === "merge-conflicts") {
			codes.set(gate.id, "C1");
			continue;
		}
		const aliases = [gate.id, ...(gate.sourceIds ?? [])];
		if (!aliases.some((alias) => known.has(alias))) {
			missingNames.add(gate.name ?? gate.id);
		}
	}

	const byName = new Map<string, { id: number; code: string | null }>();
	if (missingNames.size > 0) {
		const names = [...missingNames];
		// Batch code allocation in chunks to stay well inside D1 statement limits.
		for (let i = 0; i < names.length; i += 50) {
			const chunk = names.slice(i, i + 50);
			await db.batch(
				chunk.map((name) =>
					db
						.prepare(
							"INSERT INTO ai_policy_codes(name,code) VALUES(?,?) ON CONFLICT DO NOTHING",
						)
						.bind(name, POLICY_CODES[name] ?? null),
				),
			);
		}
		const fetched = await db
			.prepare(
				"SELECT name,id,code FROM ai_policy_codes WHERE name IN (SELECT value FROM json_each(?))",
			)
			.bind(JSON.stringify(names))
			.all<{ name: string; id: number; code: string | null }>();
		for (const row of fetched.results) {
			byName.set(row.name, { id: row.id, code: row.code });
		}
	}

	const pendingAliases: { alias: string; policyId: number }[] = [];
	for (const gate of uniqueGates) {
		if (gate.id === "merge-conflicts") continue;
		const aliases = [gate.id, ...(gate.sourceIds ?? [])];
		const saved =
			aliases.map((alias) => known.get(alias)).find(Boolean) ??
			byName.get(gate.name ?? gate.id);
		if (!saved) throw new Error("Cannot allocate policy code");
		for (const alias of aliases) {
			if (!known.has(alias)) {
				known.set(alias, { gate_id: alias, ...saved });
				pendingAliases.push({ alias, policyId: saved.id });
			}
			codes.set(alias, saved.code ?? `P${saved.id}`);
		}
	}

	for (let i = 0; i < pendingAliases.length; i += 50) {
		const chunk = pendingAliases.slice(i, i + 50);
		await db.batch(
			chunk.map(({ alias, policyId }) =>
				db
					.prepare(
						"INSERT INTO ai_policy_aliases(project_id,gate_id,policy_id) VALUES(?,?,?) ON CONFLICT DO NOTHING",
					)
					.bind(projectId, alias, policyId),
			),
		);
	}
	return codes;
}
