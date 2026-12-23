import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import {
	defaultMigrationsDir,
	listMigrationFiles,
	validateMigrationLedger,
} from "../packages/db/src/migrate.ts";
import { D1_DATABASE_ID } from "../packages/worker/cloudflare.config.ts";
import { openKey } from "../packages/worker/src/ai/secrets.ts";
import {
	acquireExclusiveLock,
	canonicalFilePath,
	DEFAULT_MINIFLARE_D1_DIR,
	expectedMiniflareD1Path,
	resolveLocalDbPath,
	withLocalDbCutoverLock,
} from "./local-db.ts";
import { DEFAULT_DEV_VARS_PATH, readDevVarsFile } from "./serve.ts";

const rootDir = path.resolve(import.meta.dir, "..");
export const REQUIRED_ADOPTION_MIGRATION_FLOOR = "0050_ai_magpie_mode.sql";

const ACTIVE_TABLES = [
	"projects",
	"pull_requests",
	"developers",
	"developer_identities",
	"teams",
	"pr_collections",
	"pr_observations",
	"avatar_cache",
	"ai_settings",
] as const;

const SAFETY_MARGIN_BYTES = 64 * 1024 * 1024;

export type AdoptOptions = {
	sourceDir?: string;
	databaseId?: string;
	targetPath?: string;
	backupRoot?: string;
	migrationsDir?: string;
	devVarsPath?: string;
	processEnv?: NodeJS.ProcessEnv;
	checkPorts?: number[];
	skipProcessCheck?: boolean;
	getFreeBytes?: (dirPath: string) => number;
	chmodImpl?: (target: string, mode: number) => void;
	onBeforeInstall?: (ctx: {
		sourcePath: string;
		targetPath: string;
		tmpTarget: string;
	}) => void | Promise<void>;
};

export class AdoptionInterruptedError extends Error {
	readonly signal: NodeJS.Signals;
	readonly exitCode: number;
	constructor(signal: NodeJS.Signals) {
		super(`Database adoption interrupted by ${signal}`);
		this.name = "AdoptionInterruptedError";
		this.signal = signal;
		this.exitCode = signal === "SIGINT" ? 130 : 143;
	}
}

export type AdoptReport = {
	sourcePath: string;
	targetPath: string;
	backupDir: string;
	appliedMigrations: number;
	rowCounts: Record<string, number>;
	verifiedAiCiphertext: boolean;
};

type FileDigest = {
	exists: boolean;
	size: number;
	mtimeMs: number;
	sha256: string;
};

type TripletFingerprint = {
	main: FileDigest;
	wal: FileDigest;
	shm: FileDigest;
};

function digestFile(filePath: string): FileDigest {
	if (!existsSync(filePath)) {
		return { exists: false, size: 0, mtimeMs: 0, sha256: "" };
	}
	const st = statSync(filePath);
	const sha256 = createHash("sha256")
		.update(readFileSync(filePath))
		.digest("hex");
	return { exists: true, size: st.size, mtimeMs: st.mtimeMs, sha256 };
}

function fingerprintTriplet(sqlitePath: string): TripletFingerprint {
	return {
		main: digestFile(sqlitePath),
		wal: digestFile(`${sqlitePath}-wal`),
		shm: digestFile(`${sqlitePath}-shm`),
	};
}

function sameDigest(a: FileDigest, b: FileDigest, checkMtime = true): boolean {
	return (
		a.exists === b.exists &&
		a.size === b.size &&
		a.sha256 === b.sha256 &&
		(!checkMtime || a.mtimeMs === b.mtimeMs)
	);
}

function sameTriplet(
	a: TripletFingerprint,
	b: TripletFingerprint,
	checkMtime = true,
): boolean {
	return (
		sameDigest(a.main, b.main, checkMtime) &&
		sameDigest(a.wal, b.wal, checkMtime) &&
		sameDigest(a.shm, b.shm, checkMtime)
	);
}

/**
 * Resolves the exact Miniflare D1 SQLite path for the configured D1 UUID.
 * Never opens SQLite against the source directory so rollback sidecars remain untouched.
 */
export function findMiniflareD1File(
	sourceDir: string,
	databaseId = D1_DATABASE_ID,
): string {
	if (!existsSync(sourceDir)) {
		throw new Error(`Miniflare D1 directory does not exist: ${sourceDir}`);
	}
	const expected = expectedMiniflareD1Path(sourceDir, databaseId);
	if (!existsSync(expected) || !statSync(expected).isFile()) {
		throw new Error(
			`Expected Miniflare D1 database for binding ${databaseId} not found at ${expected}`,
		);
	}
	return expected;
}

async function assertPortFree(port: number): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const srv = createServer();
		srv.once("error", () =>
			reject(
				new Error(
					`Port ${port} is active. Stop running local SignOff servers before adopting the database.`,
				),
			),
		);
		srv.listen(port, "127.0.0.1", () => {
			srv.close((err) => (err ? reject(err) : resolve()));
		});
	});
}

function assertFileNotOpen(sqlitePath: string): void {
	const paths = [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`].filter(
		(p) => existsSync(p),
	);
	const proc = Bun.spawnSync(["lsof", "-F", "p", "--", ...paths], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = proc.stdout.toString().trim();
	const stderr = proc.stderr.toString().trim();
	if (proc.exitCode === 0 && stdout.length > 0) {
		throw new Error(
			`Another process currently holds ${sqlitePath}. Stop workerd/cf dev before adoption.`,
		);
	}
	if (proc.exitCode !== 1 || stderr.length > 0) {
		throw new Error(
			`Could not verify that ${sqlitePath} has no active file handles (lsof exit ${proc.exitCode}${stderr ? `: ${stderr}` : ""}).`,
		);
	}
}

type SavedFreezeModes = {
	version: 1;
	sourcePath: string;
	parentDir: string;
	parentMode: number;
	files: { filePath: string; mode: number }[];
};

/**
 * Derives stable source lock and recovery journal paths directly from the
 * canonical source database path (parent of its directory, outside the frozen
 * directory), independent of caller TMPDIR or target destination.
 */
export function sourceLockPaths(sqlitePath: string): {
	lockPath: string;
	modesPath: string;
} {
	const canon = canonicalFilePath(sqlitePath);
	const id = createHash("sha256").update(canon).digest("hex").slice(0, 24);
	const anchorDir = path.dirname(path.dirname(canon));
	return {
		lockPath: path.join(anchorDir, `.signoff-adopt-source-${id}.lock`),
		modesPath: path.join(anchorDir, `.signoff-adopt-source-${id}.modes.json`),
	};
}

function readSavedModes(modesPath: string): SavedFreezeModes | null {
	if (!existsSync(modesPath)) return null;
	try {
		const parsed = JSON.parse(
			readFileSync(modesPath, "utf8"),
		) as Partial<SavedFreezeModes>;
		if (
			parsed.version === 1 &&
			typeof parsed.parentDir === "string" &&
			typeof parsed.parentMode === "number" &&
			Array.isArray(parsed.files)
		) {
			return parsed as SavedFreezeModes;
		}
	} catch {
		/* Ignore malformed recovery record; caller will re-record or fail safely. */
	}
	return null;
}

function restoreSavedModes(
	saved: SavedFreezeModes,
	modesPath: string,
	chmod: (target: string, mode: number) => void = chmodSync,
): void {
	const failures: string[] = [];
	// Restore directory writability first, then file modes.
	try {
		chmod(saved.parentDir, saved.parentMode);
	} catch (err) {
		failures.push(
			`chmod ${saved.parentMode.toString(8)} ${saved.parentDir} (${err instanceof Error ? err.message : String(err)})`,
		);
	}
	for (const entry of saved.files) {
		if (!existsSync(entry.filePath)) continue;
		try {
			chmod(entry.filePath, entry.mode);
		} catch (err) {
			failures.push(
				`chmod ${entry.mode.toString(8)} ${entry.filePath} (${err instanceof Error ? err.message : String(err)})`,
			);
		}
	}
	if (failures.length === 0) {
		// Verify restored modes before removing recovery record.
		if ((statSync(saved.parentDir).mode & 0o777) !== saved.parentMode) {
			failures.push(
				`verify chmod ${saved.parentMode.toString(8)} ${saved.parentDir}`,
			);
		}
		for (const entry of saved.files) {
			if (
				existsSync(entry.filePath) &&
				(statSync(entry.filePath).mode & 0o777) !== entry.mode
			) {
				failures.push(
					`verify chmod ${entry.mode.toString(8)} ${entry.filePath}`,
				);
			}
		}
	}
	if (failures.length > 0) {
		throw new Error(
			`Failed to restore original source permissions (recovery record retained at ${modesPath}; run 'bun run db:adopt-local -- --restore-source'): ${failures.join("; ")}`,
		);
	}
	rmSync(modesPath, { force: true });
}

/**
 * Restores frozen source permissions from the persisted recovery record under
 * the canonical source lock, even if the destination database is already installed.
 */
export function restoreFrozenSource(
	opts: {
		sourceDir?: string;
		databaseId?: string;
		chmodImpl?: (target: string, mode: number) => void;
	} = {},
): boolean {
	const sourceDir = path.resolve(opts.sourceDir ?? DEFAULT_MINIFLARE_D1_DIR);
	const sourcePath = findMiniflareD1File(
		sourceDir,
		opts.databaseId ?? D1_DATABASE_ID,
	);
	const { lockPath, modesPath } = sourceLockPaths(sourcePath);
	const releaseSourceLock = acquireExclusiveLock(
		lockPath,
		"Source DB adoption",
	);
	try {
		const saved = readSavedModes(modesPath);
		if (!saved) return false;
		restoreSavedModes(saved, modesPath, opts.chmodImpl);
		return true;
	} finally {
		releaseSourceLock();
	}
}

/**
 * Freezes the source SQLite triplet and its parent directory read-only so no
 * legacy workerd/SQLite writer can open, create WAL sidecars, or commit during
 * copy, rehearsal, verification, or final publication — without touching a byte
 * of the rollback source.
 *
 * Persists true original permissions to a source-scoped recovery file outside
 * the frozen directory before the first chmod so interrupted runs can always
 * restore original modes instead of mistaking frozen modes as originals.
 */
function freezeSourceReadOnly(
	sqlitePath: string,
	modesPath: string,
	chmod: (target: string, mode: number) => void = chmodSync,
): () => void {
	const parentDir = path.dirname(sqlitePath);
	const existingRecovery = readSavedModes(modesPath);
	const saved: SavedFreezeModes = existingRecovery ?? {
		version: 1,
		sourcePath: canonicalFilePath(sqlitePath),
		parentDir,
		parentMode: statSync(parentDir).mode & 0o777,
		files: [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`]
			.filter((p) => existsSync(p))
			.map((filePath) => ({
				filePath,
				mode: statSync(filePath).mode & 0o777,
			})),
	};

	mkdirSync(path.dirname(modesPath), { recursive: true });
	writeFileSync(modesPath, `${JSON.stringify(saved, null, "\t")}\n`, "utf8");

	try {
		for (const entry of saved.files) {
			if (existsSync(entry.filePath)) {
				chmod(entry.filePath, entry.mode & ~0o222);
			}
		}
		chmod(saved.parentDir, saved.parentMode & ~0o222);
	} catch (freezeErr) {
		try {
			restoreSavedModes(saved, modesPath, chmod);
		} catch (restoreErr) {
			const fMsg =
				freezeErr instanceof Error ? freezeErr.message : String(freezeErr);
			const rMsg =
				restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
			throw new Error(
				`Failed to freeze source (${fMsg}); additionally failed to restore permissions (${rMsg})`,
				{ cause: restoreErr },
			);
		}
		throw freezeErr;
	}

	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		restoreSavedModes(saved, modesPath, chmod);
	};
}

function defaultGetFreeBytes(dirPath: string): number {
	const fsStat = statfsSync(dirPath);
	return Number(fsStat.bavail) * Number(fsStat.bsize);
}

function sameFilesystem(dirA: string, dirB: string): boolean {
	return statSync(dirA).dev === statSync(dirB).dev;
}

function countActiveRows(db: Database): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const table of ACTIVE_TABLES) {
		const row = db
			.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`)
			.get();
		counts[table] = Number(row?.n ?? 0);
	}
	return counts;
}

function copyWalTriplet(
	srcSqlite: string,
	dstSqlite: string,
	writable = false,
): void {
	copyFileSync(srcSqlite, dstSqlite);
	if (writable) chmodSync(dstSqlite, 0o600);
	for (const suffix of ["-wal", "-shm"]) {
		const srcSide = `${srcSqlite}${suffix}`;
		if (existsSync(srcSide)) {
			const dstSide = `${dstSqlite}${suffix}`;
			copyFileSync(srcSide, dstSide);
			if (writable) chmodSync(dstSide, 0o600);
		}
	}
}

function assertMigrationFloor(
	applied: Set<string>,
	migrationsDir: string,
): void {
	const files = listMigrationFiles(migrationsDir);
	const floorIndex = files.indexOf(REQUIRED_ADOPTION_MIGRATION_FLOOR);
	if (floorIndex === -1) {
		throw new Error(
			`Required adoption floor migration ${REQUIRED_ADOPTION_MIGRATION_FLOOR} missing in ${migrationsDir}`,
		);
	}
	const requiredPrefix = files.slice(0, floorIndex + 1);
	for (const name of requiredPrefix) {
		if (!applied.has(name)) {
			throw new Error(
				`Adoption requires complete migration ledger through ${REQUIRED_ADOPTION_MIGRATION_FLOOR}; missing ${name}`,
			);
		}
	}
}

export async function adoptLocalDb(
	opts: AdoptOptions = {},
): Promise<AdoptReport> {
	const sourceDir = path.resolve(opts.sourceDir ?? DEFAULT_MINIFLARE_D1_DIR);
	const targetPath = resolveLocalDbPath(opts.targetPath, opts.processEnv);
	if (targetPath === ":memory:") {
		throw new Error("Cannot adopt local database into :memory:");
	}
	const backupRoot = path.resolve(
		opts.backupRoot ?? path.join(path.dirname(targetPath), "backups"),
	);
	const migrationsDir = path.resolve(
		opts.migrationsDir ?? defaultMigrationsDir(),
	);
	const getFreeBytes = opts.getFreeBytes ?? defaultGetFreeBytes;

	let interruptedSignal: NodeJS.Signals | null = null;
	const checkInterrupted = () => {
		if (interruptedSignal) {
			throw new AdoptionInterruptedError(interruptedSignal);
		}
	};
	const yieldForSignals = async () => {
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		checkInterrupted();
	};
	const onSigInt = () => {
		interruptedSignal = "SIGINT";
	};
	const onSigTerm = () => {
		interruptedSignal = "SIGTERM";
	};
	// Install signal handlers BEFORE acquiring target cutover lock so preflight signals unwind cleanly.
	process.once("SIGINT", onSigInt);
	process.once("SIGTERM", onSigTerm);

	try {
		return await withLocalDbCutoverLock(targetPath, async () => {
			checkInterrupted();
			for (const existing of [
				targetPath,
				`${targetPath}-wal`,
				`${targetPath}-shm`,
			]) {
				if (existsSync(existing)) {
					throw new Error(
						`Target database or sidecar already exists: ${existing}. Refusing to overwrite.`,
					);
				}
			}

			if (!opts.skipProcessCheck) {
				for (const port of opts.checkPorts ?? [7042, 37042]) {
					await assertPortFree(port);
					await yieldForSignals();
				}
			}

			const sourcePath = findMiniflareD1File(
				sourceDir,
				opts.databaseId ?? D1_DATABASE_ID,
			);
			const { lockPath: sourceLockPath, modesPath } =
				sourceLockPaths(sourcePath);
			const releaseSourceLock = acquireExclusiveLock(
				sourceLockPath,
				"Source DB adoption",
			);
			const tmpTarget = `${targetPath}.tmp.${process.pid}`;
			let rehearsalDir: string | undefined;
			let unfreezeSource: (() => void) | undefined;

			try {
				try {
					checkInterrupted();
					if (!opts.skipProcessCheck) {
						assertFileNotOpen(sourcePath);
					}

					// Freeze source triplet + directory read-only under canonical source lock, then re-verify lsof.
					unfreezeSource = freezeSourceReadOnly(
						sourcePath,
						modesPath,
						opts.chmodImpl,
					);
					await yieldForSignals();
					if (!opts.skipProcessCheck) {
						assertFileNotOpen(sourcePath);
					}

					const beforeFp = fingerprintTriplet(sourcePath);
					const sourceBytes =
						beforeFp.main.size + beforeFp.wal.size + beforeFp.shm.size;

					mkdirSync(path.dirname(targetPath), { recursive: true });
					mkdirSync(backupRoot, { recursive: true });
					const targetDir = path.dirname(targetPath);
					if (sameFilesystem(backupRoot, targetDir)) {
						const needed = Math.ceil(sourceBytes * 3.1) + SAFETY_MARGIN_BYTES;
						const free = getFreeBytes(targetDir);
						if (free < needed) {
							throw new Error(
								`Insufficient free disk space for safe adoption (need ${Math.ceil(needed / 1024 / 1024)} MiB, have ${Math.floor(free / 1024 / 1024)} MiB).`,
							);
						}
					} else {
						const neededBackup =
							Math.ceil(sourceBytes * 2.1) + SAFETY_MARGIN_BYTES;
						const freeBackup = getFreeBytes(backupRoot);
						if (freeBackup < neededBackup) {
							throw new Error(
								`Insufficient free disk space on backup volume (need ${Math.ceil(neededBackup / 1024 / 1024)} MiB, have ${Math.floor(freeBackup / 1024 / 1024)} MiB).`,
							);
						}
						const neededTarget =
							Math.ceil(sourceBytes * 1.1) + SAFETY_MARGIN_BYTES;
						const freeTarget = getFreeBytes(targetDir);
						if (freeTarget < neededTarget) {
							throw new Error(
								`Insufficient free disk space on target volume (need ${Math.ceil(neededTarget / 1024 / 1024)} MiB, have ${Math.floor(freeTarget / 1024 / 1024)} MiB).`,
							);
						}
					}

					const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
					const backupDir = path.join(backupRoot, `pre-adopt-${stamp}`);
					mkdirSync(backupDir, { recursive: true });
					const backupSqlite = path.join(backupDir, path.basename(sourcePath));
					copyWalTriplet(sourcePath, backupSqlite, false);

					const backupFp = fingerprintTriplet(backupSqlite);
					if (!sameTriplet(beforeFp, backupFp, false)) {
						throw new Error(
							"Source SQLite triplet changed while creating backup. Stop all writers and retry adoption.",
						);
					}

					// Restore rehearsal on a separate writable copy so neither source nor backup is mutated.
					rehearsalDir = path.join(backupRoot, `.rehearsal-${process.pid}`);
					mkdirSync(rehearsalDir, { recursive: true });
					const rehearsalSqlite = path.join(rehearsalDir, "rehearsal.sqlite");
					copyWalTriplet(backupSqlite, rehearsalSqlite, true);

					let expectedCounts: Record<string, number>;
					const rehearsalDb = new Database(rehearsalSqlite);
					try {
						const tables = new Set(
							rehearsalDb
								.query<{ name: string }, []>(
									"SELECT name FROM sqlite_master WHERE type='table'",
								)
								.all()
								.map((r) => r.name),
						);
						for (const reqTable of [
							"d1_migrations",
							"projects",
							"pull_requests",
						]) {
							if (!tables.has(reqTable)) {
								throw new Error(
									`Source database at ${sourcePath} is missing required SignOff table: ${reqTable}`,
								);
							}
						}
						const integrity = rehearsalDb
							.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
							.get();
						if (integrity?.integrity_check !== "ok") {
							throw new Error(
								`Backup restore rehearsal failed integrity_check: ${integrity?.integrity_check ?? "unknown"}`,
							);
						}
						expectedCounts = countActiveRows(rehearsalDb);
						const escaped = tmpTarget.replaceAll("'", "''");
						rehearsalDb.exec(`VACUUM INTO '${escaped}';`);
					} finally {
						rehearsalDb.close();
					}

					let appliedCount = 0;
					let actualCounts: Record<string, number>;
					let verifiedAiCiphertext = false;
					const verifyDb = new Database(tmpTarget, { readonly: true });
					try {
						const integrity = verifyDb
							.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
							.get();
						if (integrity?.integrity_check !== "ok") {
							throw new Error(
								`Adopted snapshot failed integrity_check: ${integrity?.integrity_check ?? "unknown"}`,
							);
						}
						const fkErrors = verifyDb.query("PRAGMA foreign_key_check").all();
						if (fkErrors.length > 0) {
							throw new Error(
								`Adopted snapshot failed foreign_key_check (${fkErrors.length} violations)`,
							);
						}
						const { applied } = validateMigrationLedger(
							verifyDb,
							migrationsDir,
						);
						assertMigrationFloor(applied, migrationsDir);
						appliedCount = applied.size;

						// Representative read of 0050 Magpie columns before cutover.
						verifyDb
							.query(
								"SELECT mode, magpie_url, magpie_group FROM ai_settings LIMIT 1",
							)
							.get();

						actualCounts = countActiveRows(verifyDb);
						for (const table of ACTIVE_TABLES) {
							if (actualCounts[table] !== expectedCounts[table]) {
								throw new Error(
									`Row count mismatch on ${table}: expected ${expectedCounts[table]}, got ${actualCounts[table]}`,
								);
							}
						}

						const aiRow = verifyDb
							.query<{ encrypted_key: string | null }, []>(
								"SELECT encrypted_key FROM ai_settings WHERE encrypted_key IS NOT NULL LIMIT 1",
							)
							.get();
						if (aiRow?.encrypted_key) {
							const devVars = readDevVarsFile(
								opts.devVarsPath ?? DEFAULT_DEV_VARS_PATH,
							);
							const master =
								devVars.SIGNOFF_AI_ENCRYPTION_KEY ??
								(opts.processEnv ?? process.env).SIGNOFF_AI_ENCRYPTION_KEY;
							await openKey(aiRow.encrypted_key, master);
							verifiedAiCiphertext = true;
						}
					} finally {
						verifyDb.close();
					}

					await opts.onBeforeInstall?.({ sourcePath, targetPath, tmpTarget });
					await yieldForSignals();

					// Verify source triplet stayed byte-identical throughout the entire frozen cutover.
					const afterFp = fingerprintTriplet(sourcePath);
					if (!sameTriplet(beforeFp, afterFp, true)) {
						throw new Error(
							"Source SQLite triplet was modified during adoption; aborting without publishing target.",
						);
					}

					// Yield one event-loop turn after synchronous fingerprinting so pending OS signals fire before linkSync.
					await yieldForSignals();

					// Atomic POSIX no-replace installation: fails with EEXIST if anything created targetPath.
					linkSync(tmpTarget, targetPath);
					unlinkSync(tmpTarget);

					// Restore and verify original source permissions before returning success.
					unfreezeSource?.();

					return {
						sourcePath,
						targetPath,
						backupDir,
						appliedMigrations: appliedCount,
						rowCounts: actualCounts,
						verifiedAiCiphertext,
					};
				} catch (primaryErr) {
					if (unfreezeSource) {
						try {
							unfreezeSource();
						} catch (restoreErr) {
							const pMsg =
								primaryErr instanceof Error
									? primaryErr.message
									: String(primaryErr);
							const rMsg =
								restoreErr instanceof Error
									? restoreErr.message
									: String(restoreErr);
							throw new Error(`${pMsg}; additionally: ${rMsg}`, {
								cause: restoreErr,
							});
						}
					}
					throw primaryErr;
				} finally {
					try {
						if (rehearsalDir) {
							rmSync(rehearsalDir, { recursive: true, force: true });
						}
					} catch {
						/* Best-effort temp rehearsal cleanup; never mask errors or skip lock release. */
					}
					try {
						if (existsSync(tmpTarget)) rmSync(tmpTarget, { force: true });
					} catch {
						/* Best-effort temp target cleanup; never mask errors or skip lock release. */
					}
				}
			} finally {
				releaseSourceLock();
			}
		});
	} finally {
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
	}
}

if (import.meta.main) {
	if (process.argv.includes("--restore-source")) {
		const restored = restoreFrozenSource();
		console.log(
			restored
				? "Restored source database permissions from recovery record."
				: "No pending source permission recovery record found.",
		);
		process.exit(0);
	}
	try {
		const report = await adoptLocalDb();
		console.log(
			`Adopted local DB → ${path.relative(rootDir, report.targetPath)} (${report.appliedMigrations} migrations, backup: ${path.relative(rootDir, report.backupDir)})`,
		);
		console.log(`Active row counts: ${JSON.stringify(report.rowCounts)}`);
		if (report.verifiedAiCiphertext) {
			console.log("Verified stored AI ciphertext decrypts offline.");
		}
		console.log(
			"Original .cloudflare/state was left untouched as rollback source.",
		);
	} catch (err) {
		if (err instanceof AdoptionInterruptedError) {
			console.error(err.message);
			process.exit(err.exitCode);
		}
		throw err;
	}
}
