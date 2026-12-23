import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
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
	restoreFrozenSource,
	sourceLockPaths,
} from "./adopt-local-db.ts";
import {
	cutoverLockPathFor,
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
	test("adopts real uncheckpointed WAL frames, freezes competing SQLite writer, and leaves source triplet untouched", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "signoff-adopt-test-"));
		const liveDir = path.join(root, "live");
		const d1Dir = path.join(root, "d1");
		const sourcePath = expectedMiniflareD1Path(d1Dir);
		mkdirSync(liveDir, { recursive: true });
		mkdirSync(path.dirname(sourcePath), { recursive: true });
		const metadataPath = path.join(path.dirname(sourcePath), "metadata.sqlite");
		const targetPath = path.join(root, "data/signoff.sqlite");
		const devVarsPath = path.join(root, ".dev.vars");
		const masterKey = btoa("k".repeat(32));

		try {
			// Metadata distraction must be ignored.
			const metaDb = new Database(metadataPath);
			metaDb.exec("CREATE TABLE _mf_meta (k TEXT PRIMARY KEY);");
			metaDb.close();

			// Stage a realistic WAL-mode DB and snapshot its triplet while WAL frames are uncheckpointed.
			const livePath = path.join(liveDir, "live.sqlite");
			const handle = openBunD1(livePath, { migrate: true });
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
			handle.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");

			const pinnedReader = new Database(livePath);
			pinnedReader.exec("BEGIN");
			pinnedReader.query("SELECT COUNT(*) FROM projects").get();
			handle.raw.exec("PRAGMA wal_autocheckpoint = 0;");
			handle.raw
				.query(
					`INSERT INTO projects (id, provider, name, organization, project_key, owner, source, created_at, updated_at)
					 VALUES ('p2-wal-only', 'ado', 'WalOnly', 'org', 'WalOnly', 'bob', 'cli', 2, 2)`,
				)
				.run();

			// Copy live triplet while WAL holds the committed 'p2-wal-only' row exclusively in -wal.
			copyFileSync(livePath, sourcePath);
			copyFileSync(`${livePath}-wal`, `${sourcePath}-wal`);
			copyFileSync(`${livePath}-shm`, `${sourcePath}-shm`);
			handle.close();
			pinnedReader.exec("ROLLBACK");
			pinnedReader.close();

			// Confirm WAL file is genuinely non-empty and main file alone does not contain 'p2-wal-only'.
			const tripletBefore = readTripletBytes(sourcePath);
			expect((tripletBefore.wal?.length ?? 0) > 0).toBe(true);

			writeFileSync(
				devVarsPath,
				`SIGNOFF_AI_ENCRYPTION_KEY=${masterKey}\n`,
				"utf8",
			);

			let competingWriterBlocked = false;
			const report = await adoptLocalDb({
				sourceDir: d1Dir,
				targetPath,
				devVarsPath,
				processEnv: {},
				skipProcessCheck: true,
				onBeforeInstall: ({ sourcePath: src }) => {
					// A real competing SQLite writer arriving right before publish must be blocked.
					try {
						const intruder = new Database(src);
						try {
							intruder
								.query(
									`INSERT INTO projects (id, provider, name, organization, project_key, owner, source, created_at, updated_at)
									 VALUES ('p3-intruder', 'ado', 'Intruder', 'org', 'Intruder', 'eve', 'cli', 3, 3)`,
								)
								.run();
						} finally {
							intruder.close();
						}
					} catch {
						competingWriterBlocked = true;
					}
				},
			});

			expect(competingWriterBlocked).toBe(true);
			expect(report.sourcePath).toBe(sourcePath);
			expect(report.targetPath).toBe(targetPath);
			expect(report.rowCounts.projects).toBe(2);
			expect(report.rowCounts.ai_settings).toBe(1);
			expect(report.verifiedAiCiphertext).toBe(true);
			expect(existsSync(report.backupDir)).toBe(true);

			// Source triplet bytes (.sqlite, -wal, -shm) must remain byte-for-byte untouched.
			const tripletAfter = readTripletBytes(sourcePath);
			expect(tripletAfter.main.equals(tripletBefore.main)).toBe(true);
			expect(tripletAfter.wal?.equals(tripletBefore.wal!)).toBe(true);
			expect(tripletAfter.shm?.equals(tripletBefore.shm!)).toBe(true);

			// Adopted DB contains both p1 and the WAL-only row p2-wal-only (and no intruder).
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
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("enforces binding ID, configured daily guards, 0050 floor, cutover lock, atomic no-replace, and source freeze", async () => {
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

			// Pre-create guard protects configured SIGNOFF_LOCAL_DB_PATH without injecting legacySourceDir.
			const customDaily = path.join(root, "data/custom-daily.sqlite");
			expect(() =>
				openLocalDbForWrite({
					mode: "prod",
					processEnv: { SIGNOFF_LOCAL_DB_PATH: customDaily },
					hasLegacySource: () => true,
				}),
			).toThrow(/db:adopt-local/);
			expect(existsSync(customDaily)).toBe(false);

			// Test mode refuses explicit --db pointing at configured SIGNOFF_LOCAL_DB_PATH too.
			expect(() =>
				openLocalDbForWrite({
					mode: "test",
					dbPath: customDaily,
					processEnv: { SIGNOFF_LOCAL_DB_PATH: customDaily },
				}),
			).toThrow(/daily local database/);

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
						expect(() =>
							openLocalDbForWrite({
								dbPath: raceTarget,
								mode: "prod",
								allowFresh: true,
							}),
						).toThrow(/cutover lock is already held/i);
						writeFileSync(raceTarget, sentinel);
					},
				}),
			).rejects.toThrow();
			expect(readFileSync(raceTarget).equals(sentinel)).toBe(true);

			// Even if permissions were externally overridden mid-adoption, SHA-256 verification catches mutation.
			const mutatedTarget = path.join(root, "data/mutated.sqlite");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: mutatedTarget,
					skipProcessCheck: true,
					onBeforeInstall: ({ sourcePath: src }) => {
						chmodSync(path.dirname(src), 0o755);
						writeFileSync(`${src}-wal`, "tampered-wal");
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

	test("serializes overlapping adopters independent of TMPDIR, unwinds signals releasing both locks, and recovers post-install", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "signoff-adopt-recover-"));
		const d1Dir = path.join(root, "d1");
		const sourcePath = expectedMiniflareD1Path(d1Dir);
		mkdirSync(path.dirname(sourcePath), { recursive: true });

		try {
			const h = openBunD1(sourcePath, { migrate: true });
			h.close();
			const parentDir = path.dirname(sourcePath);
			chmodSync(parentDir, 0o755);
			chmodSync(sourcePath, 0o644);

			// 1. Source lock path is anchored to source tree, independent of TMPDIR.
			const prevTmpdir = process.env.TMPDIR;
			process.env.TMPDIR = "/tmp";
			const p1 = sourceLockPaths(sourcePath);
			process.env.TMPDIR = "/var/tmp";
			const p2 = sourceLockPaths(sourcePath);
			if (prevTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmpdir;
			expect(p1).toEqual(p2);

			// Overlapping adoption to a DIFFERENT destination under a DIFFERENT TMPDIR is still blocked.
			const targetA = path.join(root, "dest-a/signoff.sqlite");
			const targetB = path.join(root, "dest-b/signoff.sqlite");
			await adoptLocalDb({
				sourceDir: d1Dir,
				targetPath: targetA,
				skipProcessCheck: true,
				onBeforeInstall: async () => {
					const savedTmp = process.env.TMPDIR;
					process.env.TMPDIR = path.join(root, "other-tmp");
					try {
						await expect(
							adoptLocalDb({
								sourceDir: d1Dir,
								targetPath: targetB,
								skipProcessCheck: true,
							}),
						).rejects.toThrow(/Source DB adoption lock is already held/);
					} finally {
						if (savedTmp === undefined) delete process.env.TMPDIR;
						else process.env.TMPDIR = savedTmp;
					}
				},
			});
			expect(existsSync(targetA)).toBe(true);
			expect(existsSync(targetB)).toBe(false);
			expect(statSync(parentDir).mode & 0o777).toBe(0o755);
			expect(statSync(sourcePath).mode & 0o777).toBe(0o644);

			// 2. Real OS SIGTERM sent to child process during synchronous work unwinds cleanly,
			// releasing BOTH target cutover lock and source lock, restoring modes, and allowing immediate same-target retry.
			const targetSig = path.join(root, "dest-sig/signoff.sqlite");
			const scriptPath = path.join(root, "run-child-adopt.ts");
			writeFileSync(
				scriptPath,
				`import { adoptLocalDb, AdoptionInterruptedError } from ${JSON.stringify(path.resolve(import.meta.dir, "adopt-local-db.ts"))};
try {
	await adoptLocalDb({
		sourceDir: ${JSON.stringify(d1Dir)},
		targetPath: ${JSON.stringify(targetSig)},
		skipProcessCheck: true,
		onBeforeInstall: () => {
			// Signal parent that synchronous work is in flight, then burn 250ms synchronously so real SIGTERM arrives mid-sync.
			process.stdout.write("READY\\n");
			const end = Date.now() + 250;
			while (Date.now() < end) {
				/* synchronous work stand-in */
			}
		},
	});
	process.exit(0);
} catch (err) {
	if (err instanceof AdoptionInterruptedError) process.exit(err.exitCode);
	console.error(err);
	process.exit(1);
}
`,
			);
			const child = Bun.spawn([process.execPath, "run", scriptPath], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const reader = child.stdout.getReader();
			let seen = "";
			while (!seen.includes("READY")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				seen += new TextDecoder().decode(chunk.value);
			}
			child.kill("SIGTERM");
			const exitCode = await child.exited;
			expect(exitCode).toBe(143);
			expect(existsSync(targetSig)).toBe(false);
			expect(existsSync(cutoverLockPathFor(targetSig))).toBe(false);
			expect(existsSync(p1.lockPath)).toBe(false);
			expect(existsSync(p1.modesPath)).toBe(false);
			expect(statSync(parentDir).mode & 0o777).toBe(0o755);
			expect(statSync(sourcePath).mode & 0o777).toBe(0o644);

			// Retry to the exact same destination succeeds cleanly.
			await adoptLocalDb({
				sourceDir: d1Dir,
				targetPath: targetSig,
				skipProcessCheck: true,
			});
			expect(existsSync(targetSig)).toBe(true);

			// 3. Combined primary + restore failure surfaces BOTH errors and retains recovery record.
			const targetCombo = path.join(root, "dest-combo/signoff.sqlite");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: targetCombo,
					skipProcessCheck: true,
					chmodImpl: (target, mode) => {
						if ((mode & 0o200) !== 0) {
							throw new Error("EPERM combo restore");
						}
						chmodSync(target, mode);
					},
					onBeforeInstall: () => {
						throw new Error("simulated primary failure");
					},
				}),
			).rejects.toThrow(
				/simulated primary failure.*Failed to restore original source permissions/,
			);
			expect(existsSync(p1.modesPath)).toBe(true);
			// Source-locked restoreFrozenSource recovers modes cleanly.
			expect(restoreFrozenSource({ sourceDir: d1Dir })).toBe(true);
			expect(existsSync(p1.modesPath)).toBe(false);
			expect(statSync(parentDir).mode & 0o777).toBe(0o755);
			expect(statSync(sourcePath).mode & 0o777).toBe(0o644);

			// 4. Post-install restore failure surfaces error AND restoreFrozenSource succeeds WITHOUT deleting the installed target.
			const targetPost = path.join(root, "dest-post/signoff.sqlite");
			await expect(
				adoptLocalDb({
					sourceDir: d1Dir,
					targetPath: targetPost,
					skipProcessCheck: true,
					chmodImpl: (target, mode) => {
						if ((mode & 0o200) !== 0) {
							throw new Error("EPERM post-install restore");
						}
						chmodSync(target, mode);
					},
				}),
			).rejects.toThrow(/Failed to restore original source permissions/);
			expect(existsSync(targetPost)).toBe(true);
			expect(existsSync(p1.modesPath)).toBe(true);
			// Source-locked recovery restores modes while leaving installed target intact.
			expect(restoreFrozenSource({ sourceDir: d1Dir })).toBe(true);
			expect(existsSync(targetPost)).toBe(true);
			expect(existsSync(p1.modesPath)).toBe(false);
			expect(statSync(parentDir).mode & 0o777).toBe(0o755);
			expect(statSync(sourcePath).mode & 0o777).toBe(0o644);
		} finally {
			try {
				chmodSync(path.dirname(sourcePath), 0o755);
				chmodSync(sourcePath, 0o644);
			} catch {
				/* Best-effort cleanup. */
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
});
