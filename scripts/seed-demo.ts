import { mkdirSync } from "node:fs";
import path from "node:path";
import { openBunD1 } from "../packages/db/src/bun-d1.ts";
import { demoWorkspace } from "../packages/domain/src/demo.js";
import { demoDirectoryStatements } from "../packages/worker/src/lib/demo-directory";
import { DEFAULT_LOCAL_DB_PATH } from "./serve.ts";

// This command has no remote option. Directory-only preserves project settings.
const directoryOnly =
	process.argv.length === 3 && process.argv[2] === "--directory-only";
if (process.argv.length > 2 && !directoryOnly)
	throw new Error(
		"db:seed:local only accepts --directory-only and writes local SQLite",
	);
const fixture = demoWorkspace(Math.floor(Date.now() / 1000));
const sql = (value: string | number | null) =>
	value === null
		? "NULL"
		: typeof value === "number"
			? String(value)
			: `'${value.replaceAll("'", "''")}'`;
const statements = [
	`DELETE FROM projects WHERE source = 'demo' AND id IN (${fixture.projects.map((p) => sql(p.id)).join(",")});`,
	...fixture.projects.map(
		(
			p,
		) => `INSERT INTO projects (id, provider, name, organization, project_key, repositories_json, description, owner, enabled, source, revision, created_at, updated_at, last_scanned_at, scan_state, scan_message)
		VALUES (${[p.id, p.provider, p.name, p.organization, p.projectKey, JSON.stringify(p.repositories), p.description, p.owner, Number(p.enabled), p.source, p.revision, p.createdAt, p.updatedAt, p.lastScannedAt, p.scanState, p.scanMessage].map(sql).join(",")});`,
	),
	...fixture.pullRequests.map(
		(
			pr,
		) => `INSERT INTO pull_requests (id, project_id, repository_id, external_id, state, updated_at, snapshot)
		VALUES (${[pr.id, pr.projectId, pr.repository.id, pr.externalId, pr.state, pr.updatedAt, JSON.stringify(pr)].map(sql).join(",")});`,
	),
	...fixture.scans.map(
		(
			s,
		) => `INSERT INTO scan_runs (id, project_id, source, state, started_at, completed_at, pull_request_count, advanced_stages, message)
		VALUES (${[s.id, s.projectId, s.source, s.state, s.startedAt, s.completedAt, s.pullRequestCount, s.advancedStages, s.message].map(sql).join(",")});`,
	),
];
const seedSql = [
	...(directoryOnly ? [] : statements),
	...demoDirectoryStatements(fixture),
].join("\n");

const dbPath = path.resolve(
	process.env.SIGNOFF_LOCAL_DB_PATH ?? DEFAULT_LOCAL_DB_PATH,
);
mkdirSync(path.dirname(dbPath), { recursive: true });
const handle = openBunD1(dbPath, { migrate: true });
try {
	handle.raw.exec("BEGIN IMMEDIATE");
	try {
		handle.raw.exec(seedSql);
		handle.raw.exec("COMMIT");
	} catch (error) {
		try {
			handle.raw.exec("ROLLBACK");
		} catch {
			/* Keep original seed error. */
		}
		throw error;
	}
} finally {
	handle.close();
}

console.log(
	directoryOnly
		? "Initialized Sample directory in local SQLite; project settings and PRs preserved."
		: `Seeded ${fixture.projects.length} demo projects, ${fixture.pullRequests.length} PRs, and Sample directory in local SQLite.`,
);
