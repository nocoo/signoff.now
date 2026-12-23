import { Database } from "bun:sqlite";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import {
	defaultMigrationsDir,
	validateMigrationLedger,
} from "../packages/db/src/migrate.ts";
import { openKey } from "../packages/worker/src/ai/secrets.ts";
import {
	DEFAULT_DEV_VARS_PATH,
	DEFAULT_LOCAL_DB_PATH,
	readDevVarsFile,
} from "./serve.ts";

const rootDir = path.resolve(import.meta.dir, "..");
export const DEFAULT_MINIFLARE_D1_DIR = path.join(
	rootDir,
	"packages/worker/.cloudflare/state/v3/d1",
);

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

export type AdoptOptions = {
	sourceDir?: string;
	targetPath?: string;
	backupRoot?: string;
	migrationsDir?: string;
	devVarsPath?: string;
	processEnv?: NodeJS.ProcessEnv;
	checkPorts?: number[];
	skipProcessCheck?: boolean;
};

export type AdoptReport = {
	sourcePath: string;
	targetPath: string;
	backupDir: string;
	appliedMigrations: number;
	rowCounts: Record<string, number>;
	verifiedAiCiphertext: boolean;
};

function hasCoreTables(filePath: string): boolean {
	const db = new Database(filePath, { readonly: true });
	try {
		const names = new Set(
			db
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type='table'",
				)
				.all()
				.map((r) => r.name),
		);
		return (
			names.has("d1_migrations") &&
			names.has("projects") &&
			names.has("pull_requests")
		);
	} catch {
		return false;
	} finally {
		db.close();
	}
}

export function findMiniflareD1File(sourceDir: string): string {
	if (!existsSync(sourceDir)) {
		throw new Error(`Miniflare D1 directory does not exist: ${sourceDir}`);
	}
	const candidates: string[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (
				entry.isFile() &&
				entry.name.endsWith(".sqlite") &&
				entry.name !== "metadata.sqlite" &&
				hasCoreTables(full)
			) {
				candidates.push(full);
			}
		}
	};
	walk(sourceDir);
	if (candidates.length === 0) {
		throw new Error(`No SignOff application SQLite found under ${sourceDir}`);
	}
	if (candidates.length > 1) {
		throw new Error(
			`Ambiguous SQLite sources under ${sourceDir}: ${candidates.join(", ")}`,
		);
	}
	return candidates[0] as string;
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

function assertFileNotOpen(filePath: string): void {
	const proc = Bun.spawnSync(["lsof", "-F", "p", filePath], {
		stdout: "pipe",
		stderr: "ignore",
	});
	if (proc.exitCode === 0 && proc.stdout.toString().trim().length > 0) {
		throw new Error(
			`Another process currently holds ${filePath}. Stop workerd/cf dev before adoption.`,
		);
	}
}

function totalSourceBytes(filePath: string): number {
	let bytes = statSync(filePath).size;
	for (const suffix of ["-wal", "-shm"]) {
		const side = `${filePath}${suffix}`;
		if (existsSync(side)) bytes += statSync(side).size;
	}
	return bytes;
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

function copyWalTriplet(srcSqlite: string, dstSqlite: string): void {
	copyFileSync(srcSqlite, dstSqlite);
	for (const suffix of ["-wal", "-shm"]) {
		const srcSide = `${srcSqlite}${suffix}`;
		if (existsSync(srcSide)) {
			copyFileSync(srcSide, `${dstSqlite}${suffix}`);
		}
	}
}

export async function adoptLocalDb(
	opts: AdoptOptions = {},
): Promise<AdoptReport> {
	const sourceDir = path.resolve(opts.sourceDir ?? DEFAULT_MINIFLARE_D1_DIR);
	const targetPath = path.resolve(opts.targetPath ?? DEFAULT_LOCAL_DB_PATH);
	const backupRoot = path.resolve(
		opts.backupRoot ?? path.join(path.dirname(targetPath), "backups"),
	);
	const migrationsDir = path.resolve(
		opts.migrationsDir ?? defaultMigrationsDir(),
	);

	if (existsSync(targetPath)) {
		throw new Error(
			`Target database already exists: ${targetPath}. Refusing to overwrite.`,
		);
	}

	mkdirSync(path.dirname(targetPath), { recursive: true });
	const lockPath = path.join(path.dirname(targetPath), ".adopt.lock");
	let lockFd: number;
	try {
		lockFd = openSync(lockPath, "wx");
	} catch {
		throw new Error(
			`Adoption lock already held (${lockPath}). Another adoption or writer is active.`,
		);
	}

	const tmpTarget = `${targetPath}.tmp.${process.pid}`;
	let rehearsalDir: string | undefined;
	try {
		if (!opts.skipProcessCheck) {
			for (const port of opts.checkPorts ?? [7042, 37042]) {
				await assertPortFree(port);
			}
		}

		const sourcePath = findMiniflareD1File(sourceDir);
		if (!opts.skipProcessCheck) {
			assertFileNotOpen(sourcePath);
		}

		const neededBytes = Math.ceil(totalSourceBytes(sourcePath) * 2.5);
		const fsStat = statfsSync(path.dirname(targetPath));
		const freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
		if (freeBytes < neededBytes) {
			throw new Error(
				`Insufficient free disk space for safe adoption (need ${Math.ceil(neededBytes / 1024 / 1024)} MiB, have ${Math.floor(freeBytes / 1024 / 1024)} MiB).`,
			);
		}

		const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
		const backupDir = path.join(backupRoot, `pre-adopt-${stamp}`);
		mkdirSync(backupDir, { recursive: true });
		const backupSqlite = path.join(backupDir, path.basename(sourcePath));
		copyWalTriplet(sourcePath, backupSqlite);

		// Restore rehearsal on a separate copy so neither source nor backup is mutated.
		rehearsalDir = path.join(backupRoot, `.rehearsal-${process.pid}`);
		mkdirSync(rehearsalDir, { recursive: true });
		const rehearsalSqlite = path.join(rehearsalDir, "rehearsal.sqlite");
		copyWalTriplet(backupSqlite, rehearsalSqlite);

		let expectedCounts: Record<string, number>;
		const rehearsalDb = new Database(rehearsalSqlite);
		try {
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
			const { applied } = validateMigrationLedger(verifyDb, migrationsDir);
			appliedCount = applied.size;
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

		renameSync(tmpTarget, targetPath);
		return {
			sourcePath,
			targetPath,
			backupDir,
			appliedMigrations: appliedCount,
			rowCounts: actualCounts,
			verifiedAiCiphertext,
		};
	} finally {
		if (rehearsalDir) rmSync(rehearsalDir, { recursive: true, force: true });
		if (existsSync(tmpTarget)) rmSync(tmpTarget, { force: true });
		closeSync(lockFd);
		try {
			unlinkSync(lockPath);
		} catch {
			/* Lock already removed. */
		}
	}
}

if (import.meta.main) {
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
}
