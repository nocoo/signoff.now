import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const D1_MIGRATIONS_TABLE = "d1_migrations";

const D1_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS d1_migrations (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT UNIQUE,
	applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
`;

export function listMigrationFiles(migrationsDir: string): string[] {
	return readdirSync(migrationsDir)
		.filter((f) => f.endsWith(".sql"))
		.sort((a, b) => a.localeCompare(b));
}

function hasTable(db: Database, name: string): boolean {
	return Boolean(
		db
			.query<{ name: string }, [string]>(
				"SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
			)
			.get(name),
	);
}

export function readAppliedMigrations(db: Database): string[] {
	if (!hasTable(db, D1_MIGRATIONS_TABLE)) return [];
	return db
		.query<{ name: string }, []>(
			`SELECT name FROM ${D1_MIGRATIONS_TABLE} ORDER BY id ASC`,
		)
		.all()
		.map((r) => r.name);
}

export function validateMigrationLedger(
	db: Database,
	migrationsDir: string,
): { files: string[]; applied: Set<string> } {
	if (hasTable(db, "schema_migrations")) {
		throw new Error(
			"Conflicting migration ledger: legacy schema_migrations table exists; use d1_migrations only.",
		);
	}
	const files = listMigrationFiles(migrationsDir);
	const appliedList = readAppliedMigrations(db);
	for (let i = 0; i < appliedList.length; i++) {
		const recorded = appliedList[i];
		const expected = files[i];
		if (!expected || recorded !== expected) {
			throw new Error(
				`Migration ledger mismatch at index ${i}: database has '${recorded ?? ""}', expected '${expected ?? "(none)"}'`,
			);
		}
	}
	return { files, applied: new Set(appliedList) };
}

export function applyMigrations(
	db: Database,
	migrationsDir = defaultMigrationsDir(),
): string[] {
	const { files, applied } = validateMigrationLedger(db, migrationsDir);
	db.exec(D1_MIGRATIONS_DDL);

	const appliedNow: string[] = [];
	for (const name of files) {
		if (applied.has(name)) continue;
		const sql = readFileSync(path.join(migrationsDir, name), "utf8");
		db.exec("BEGIN IMMEDIATE");
		try {
			db.exec(sql);
			db.query(`INSERT INTO ${D1_MIGRATIONS_TABLE} (name) VALUES (?)`).run(
				name,
			);
			db.exec("COMMIT");
			appliedNow.push(name);
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* Keep original migration error. */
			}
			throw err;
		}
	}
	return appliedNow;
}

export function openMemoryDb(): Database {
	const db = new Database(":memory:");
	db.exec("PRAGMA foreign_keys = ON;");
	return db;
}

export function defaultMigrationsDir(): string {
	const here = path.dirname(fileURLToPath(import.meta.url));
	return path.join(here, "..", "migrations");
}
