import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openBunD1 } from "../packages/db/src/bun-d1.ts";
import {
	applyMigrations,
	defaultMigrationsDir,
	listMigrationFiles,
} from "../packages/db/src/migrate.ts";
import { sealKey } from "../packages/worker/src/ai/secrets.ts";
import {
	adoptLocalDb,
	findMiniflareD1File,
	REQUIRED_ADOPTION_MIGRATION_FLOOR,
} from "./adopt-local-db.ts";
import {
	expectedMiniflareD1Path,
	miniflareD1Filename,
	openLocalDbForWrite,
} from "./local-db.ts";

function readTripletBytes(sqlitePath: string) {
	return {
		main: readFileSync(sqlitePath),
		wal: existsSync(`${sqlitePath}-wal`)
			? readFileSync(`${sqlitePath}-wal`)
			: null,
		shm: existsSync(`${sqlitePath}-shm`)
			? readFileSync(`${sqlitePath}-shm`)
			: null,
	};
}

describe("scripts/adopt-local-db", () => {
	test("adopts uncheckpointed WAL row safely, verifies AI ciphertext offline, and leaves source triplet untouched", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "signoff-adopt-test-"));
		const d1Dir = path.join(root, "d1");
		const sourcePath = expectedMiniflareD1Path(d1Dir);
		mkdirSync(path.dirname(sourcePath), { recursive: true });
		const metadataPath = path.join(path.dirname(sourcePath), "metadata.sqlite");
		const targetPath = path.join(root, "data/signoff.sqlite");
		const devVarsPath = path.join(root, ".dev.vars");
		const masterKey = btoa("k".repeat(32));

		let pinnedReader: Database | undefined;
		try {
			// Metadata distraction must be ignored.
			const metaDb = new Database(metadataPath);
			metaDb.exec("CREATE TABLE _mf_meta (k TEXT PRIMARY KEY);");
			metaDb.close();

			// Create realistic WAL-mode DB with an active row + encrypted AI key.
			const handle = openBunD1(sourcePath, { migrate: true });
			const sealed = await sealKey("jev-secret-token", masterKey);
			handle.raw
				.query(
					`INSERT INTO projects (id, provider, name, organization, project_key, owner, source, created_at, updated_at)
					 VALUES ('p1', 'ado', 'Core', 'org', 'Core', 'alice', 'cli', 1, 1)`,
				)
				.run();
			handle.raw
				.query("UPDATE ai_settings SET encrypted_key = ? WHERE id = 1")
				.run(sealed);

			// Pin WAL with a read transaction on a second connection so the committed WAL-only row stays uncheckpointed.
			pinnedReader = new Database(sourcePath);
			pinnedReader.exec("BEGIN");
			pinnedReader.query("SELECT COUNT(*) FROM projects").get();
			handle.raw.exec("PRAGMA wal_autocheckpoint = 0;");
			handle.raw
				.query(
					`INSERT INTO projects (id, provider, name, organization, project_key, owner, source, created_at, updated_at)
					 VALUES ('p2-wal-only', 'ado', 'WalOnly', 'org', 'WalOnly', 'bob', 'cli', 2, 2)`,
				)
				.run();
			handle.close();
			pinnedReader.exec("ROLLBACK");
			// Keep WAL uncheckpointed on disk by closing without TRUNCATE checkpoint.
			pinnedReader.close();
			pinnedReader = undefined;

			// Verify WAL file exists with committed bytes before adoption.
			expect(existsSync(`${sourcePath}-wal`)).toBe(true);
			const tripletBefore = readTripletBytes(sourcePath);

			writeFileSync(
				devVarsPath,
				`SIGNOFF_AI_ENCRYPTION_KEY=${masterKey}\n`,
				"utf8",
			);

			const report = await adoptLocalDb({
				sourceDir: d1Dir,
				targetPath,
				devVarsPath,
				processEnv: {},
				skipProcessCheck: true,
			});

			expect(report.sourcePath).toBe(sourcePath);
			expect(report.targetPath).toBe(targetPath);
			expect(report.rowCounts.projects).toBe(2);
			expect(report.rowCounts.ai_settings).toBe(1);
			expect(report.verifiedAiCiphertext).toBe(true);
			expect(existsSync(report.backupDir)).toBe(true);

			// Source triplet bytes (.sqlite, -wal, -shm) must remain byte-for-byte untouched.
			const tripletAfter = readTripletBytes(sourcePath);
			expect(tripletAfter.main.equals(tripletBefore.main)).toBe(true);
			expect(
				tripletBefore.wal === null
					? tripletAfter.wal === null
					: tripletAfter.wal?.equals(tripletBefore.wal),
			).toBe(true);
			expect(
				tripletBefore.shm === null
					? tripletAfter.shm === null
					: tripletAfter.shm?.equals(tripletBefore.shm),
			).toBe(true);

			// Adopted DB contains the WAL-only row.
			const adopted = new Database(targetPath, { readonly: true });
			try {
				const rows = adopted
					.query<{ id: string }, []>("SELECT id FROM projects ORDER BY id")
					.all();
				expect(rows.map((r) => r.id)).toEqual(["p1", "p2-wal-only"]);
			} finally {
				adopted.close();
			}

			// Refuses to overwrite existing target.
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath,
					devVarsPath,
					skipProcessCheck: true,
				}),
			).rejects.toThrow("already exists");
		} finally {
			pinnedReader?.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("enforces binding ID match, 0050 migration floor, cutover lock, atomic no-replace, and source freeze", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "signoff-adopt-guards-"));
		const d1Dir = path.join(root, "d1");
		const objDir = path.join(d1Dir, "miniflare-D1DatabaseObject");
		mkdirSync(objDir, { recursive: true });

		try {
			// A single unrelated/wrong-ID database must NOT be accepted.
			const wrongDb = path.join(objDir, miniflareD1Filename("wrong-id"));
			const wrongHandle = openBunD1(wrongDb, { migrate: true });
			wrongHandle.close();
			expect(() => findMiniflareD1File(d1Dir)).toThrow(/not found/);

			// Create the real binding-matched source DB at exact 0050 floor (0050 -> 0051 upgrade path).
			const sourcePath = expectedMiniflareD1Path(d1Dir);
			const migDir = defaultMigrationsDir();
			const allMigs = listMigrationFiles(migDir);
			const floorIdx = allMigs.indexOf(REQUIRED_ADOPTION_MIGRATION_FLOOR);
			const floorOnlyDir = path.join(root, "migs-0050");
			mkdirSync(floorOnlyDir, { recursive: true });
			for (const name of allMigs.slice(0, floorIdx + 1)) {
				writeFileSync(
					path.join(floorOnlyDir, name),
					readFileSync(path.join(migDir, name), "utf8"),
				);
			}
			const db50 = new Database(sourcePath);
			applyMigrations(db50, floorOnlyDir);
			db50.close();

			// Pre-create guard refuses silent fresh DB creation while legacy source exists.
			const guardedTarget = path.join(root, "data/guarded.sqlite");
			expect(() =>
				openLocalDbForWrite({
					dbPath: guardedTarget,
					mode: "prod",
					legacySourceDir: d1Dir,
					processEnv: {},
				}),
			).toThrow(/db:adopt-local/);

			// Legitimate 0050 source passes adoption against full 0051 migrationsDir.
			const okTarget = path.join(root, "data/ok50.sqlite");
			const okReport = await adoptLocalDb({
				sourceDir: d1Dir,
				targetPath: okTarget,
				migrationsDir: migDir,
				skipProcessCheck: true,
			});
			expect(okReport.appliedMigrations).toBe(floorIdx + 1);

			// Insufficient disk space is rejected before copying.
			const lowSpaceTarget = path.join(root, "data/low-space.sqlite");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: lowSpaceTarget,
					skipProcessCheck: true,
					getFreeBytes: () => 1024,
				}),
			).rejects.toThrow(/Insufficient free disk space/);

			// Cutover lock blocks concurrent local writers, and unexpected destination cannot be overwritten (EEXIST).
			const raceTarget = path.join(root, "data/race.sqlite");
			const sentinel = Buffer.from("existing-user-bytes");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: raceTarget,
					skipProcessCheck: true,
					onBeforeInstall: () => {
						// Local writer is blocked by shared cutover lock.
						expect(() =>
							openLocalDbForWrite({
								dbPath: raceTarget,
								mode: "prod",
								allowFresh: true,
							}),
						).toThrow(/cutover lock is already held/i);
						// Even if an external process drops a file at targetPath, linkSync refuses overwrite.
						writeFileSync(raceTarget, sentinel);
					},
				}),
			).rejects.toThrow();
			expect(readFileSync(raceTarget).equals(sentinel)).toBe(true);

			// Mid-adoption source mutation aborts without publishing target.
			const mutatedTarget = path.join(root, "data/mutated.sqlite");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: mutatedTarget,
					skipProcessCheck: true,
					onBeforeInstall: ({ sourcePath: src }) => {
						writeFileSync(`${src}-wal`, "late-commit-bytes");
					},
				}),
			).rejects.toThrow(/modified during adoption/);
			expect(existsSync(mutatedTarget)).toBe(false);
			rmSync(`${sourcePath}-wal`, { force: true });

			// Truncated migration ledger (49 entries on 0050+ schema) must be rejected.
			const truncDb = new Database(sourcePath);
			truncDb
				.query("DELETE FROM d1_migrations WHERE name = ?")
				.run(REQUIRED_ADOPTION_MIGRATION_FLOOR);
			truncDb.close();
			const truncTarget = path.join(root, "data/trunc.sqlite");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: truncTarget,
					migrationsDir: migDir,
					skipProcessCheck: true,
				}),
			).rejects.toThrow(/0050_ai_magpie_mode\.sql/);
			expect(existsSync(truncTarget)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
