import type { Database } from "bun:sqlite";
import {
	type BunD1Handle,
	type ConcurrentBunD1,
	createConcurrentBunD1,
	createMemoryBunD1,
} from "@signoff/db/bun-d1";

export type SqliteD1 = BunD1Handle;
export type ConcurrentSqliteD1 = ConcurrentBunD1;

export function createSqliteD1(): SqliteD1 {
	return createMemoryBunD1();
}

export function createConcurrentSqliteD1(count = 2): ConcurrentSqliteD1 {
	return createConcurrentBunD1(count);
}

/** Seed one developer + one enabled ADO repo, returning their ids. */
export function seedDevAndRepo(
	sqlite: SqliteD1,
	opts: {
		developerId: string;
		alias: string;
		repoId: string;
		org: string;
		project: string;
		repoName: string;
		repoGuid: string;
		projectGuid: string;
	},
): void {
	seedRaw(sqlite.raw, opts);
}

/** Seed a developer + enabled ADO repo on a raw handle (concurrent harness). */
export function seedRaw(
	raw: Database,
	opts: {
		developerId: string;
		alias: string;
		repoId: string;
		org: string;
		project: string;
		repoName: string;
		repoGuid: string;
		projectGuid: string;
	},
): void {
	raw
		.query("INSERT INTO developers (id, name, alias) VALUES (?, ?, ?)")
		.run(opts.developerId, opts.alias, opts.alias);
	raw
		.query(
			`INSERT INTO repos
         (id, provider, org, project, name, external_id, project_external_id, enabled)
       VALUES (?, 'ado', ?, ?, ?, ?, ?, 1)`,
		)
		.run(
			opts.repoId,
			opts.org,
			opts.project,
			opts.repoName,
			opts.repoGuid,
			opts.projectGuid,
		);
}
