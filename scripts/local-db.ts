import { createHash, createHmac } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	realpathSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import { type BunD1Handle, openBunD1 } from "../packages/db/src/bun-d1.ts";
import { D1_DATABASE_ID } from "../packages/worker/cloudflare.config.ts";

const rootDir = path.resolve(import.meta.dir, "..");

export const DEFAULT_LOCAL_DB_PATH = path.join(rootDir, ".data/signoff.sqlite");
export const DEFAULT_MINIFLARE_D1_DIR = path.join(
	rootDir,
	"packages/worker/.cloudflare/state/v3/d1",
);
export const MINIFLARE_D1_OBJECT_DIR = "miniflare-D1DatabaseObject";

/**
 * Derives the exact 64-hex Miniflare D1 SQLite filename for a Cloudflare D1 UUID.
 * Matches Miniflare's Durable Object uniqueKey derivation without touching SQLite.
 */
export function miniflareD1Filename(databaseId = D1_DATABASE_ID): string {
	const key = createHash("sha256").update(MINIFLARE_D1_OBJECT_DIR).digest();
	const nameHmac = createHmac("sha256", key)
		.update(databaseId)
		.digest()
		.subarray(0, 16);
	const hmac = createHmac("sha256", key)
		.update(nameHmac)
		.digest()
		.subarray(0, 16);
	return `${Buffer.concat([nameHmac, hmac]).toString("hex")}.sqlite`;
}

export function expectedMiniflareD1Path(
	sourceDir = DEFAULT_MINIFLARE_D1_DIR,
	databaseId = D1_DATABASE_ID,
): string {
	const resolved = path.resolve(sourceDir);
	const filename = miniflareD1Filename(databaseId);
	if (path.basename(resolved) === MINIFLARE_D1_OBJECT_DIR) {
		return path.join(resolved, filename);
	}
	return path.join(resolved, MINIFLARE_D1_OBJECT_DIR, filename);
}

/** Canonicalize path (including symlinked parents like /var -> /private/var) for identity comparisons. */
export function canonicalFilePath(filePath: string): string {
	if (filePath === ":memory:") return ":memory:";
	const resolved = path.resolve(filePath);
	try {
		return realpathSync(resolved);
	} catch {
		// Target does not exist yet: canonicalize deepest existing ancestor.
		const parts: string[] = [];
		let cur = resolved;
		while (!existsSync(cur)) {
			const parent = path.dirname(cur);
			if (parent === cur) break;
			parts.unshift(path.basename(cur));
			cur = parent;
		}
		try {
			return path.join(realpathSync(cur), ...parts);
		} catch {
			return resolved;
		}
	}
}

export function resolveConfiguredDailyDbPath(
	processEnv: NodeJS.ProcessEnv = process.env,
): string {
	const raw = processEnv.SIGNOFF_LOCAL_DB_PATH ?? DEFAULT_LOCAL_DB_PATH;
	if (!raw || !raw.trim()) {
		throw new Error(
			"SIGNOFF_LOCAL_DB_PATH must be a non-empty path or :memory:",
		);
	}
	if (raw.trim() === ":memory:") return ":memory:";
	return path.resolve(raw);
}

export function resolveLocalDbPath(
	explicitPath?: string,
	processEnv: NodeJS.ProcessEnv = process.env,
): string {
	const raw =
		explicitPath !== undefined
			? explicitPath
			: (processEnv.SIGNOFF_LOCAL_DB_PATH ?? DEFAULT_LOCAL_DB_PATH);
	if (!raw || !raw.trim()) {
		throw new Error("Local database path must be a non-empty path or :memory:");
	}
	if (raw.trim() === ":memory:") return ":memory:";
	return path.resolve(raw);
}

export function isProtectedDailyDbPath(
	candidatePath: string,
	processEnv: NodeJS.ProcessEnv = process.env,
): boolean {
	if (candidatePath === ":memory:") return false;
	const targetCanon = canonicalFilePath(candidatePath);
	if (targetCanon === canonicalFilePath(DEFAULT_LOCAL_DB_PATH)) return true;
	const configured = resolveConfiguredDailyDbPath(processEnv);
	if (
		configured !== ":memory:" &&
		targetCanon === canonicalFilePath(configured)
	)
		return true;
	return false;
}

export function cutoverLockPathFor(targetPath: string): string {
	return `${targetPath}.cutover.lock`;
}

export function acquireExclusiveLock(
	lockPath: string,
	label: string,
): () => void {
	mkdirSync(path.dirname(lockPath), { recursive: true });
	let fd: number;
	try {
		fd = openSync(lockPath, "wx");
	} catch {
		throw new Error(
			`${label} lock is already held (${lockPath}). Another adoption or local writer is active.`,
		);
	}
	try {
		writeSync(fd, `${process.pid}\n`);
	} catch {
		/* Best-effort diagnostic PID write. */
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			closeSync(fd);
		} catch {
			/* Already closed. */
		}
		try {
			unlinkSync(lockPath);
		} catch {
			/* Lock already removed. */
		}
	};
}

export async function withLocalDbCutoverLock<T>(
	targetPath: string,
	fn: () => T | Promise<T>,
): Promise<T> {
	if (targetPath === ":memory:") return await fn();
	const release = acquireExclusiveLock(
		cutoverLockPathFor(targetPath),
		"Local DB cutover",
	);
	try {
		return await fn();
	} finally {
		release();
	}
}

export type OpenLocalDbOptions = {
	dbPath?: string;
	mode?: "prod" | "dev" | "test";
	migrate?: boolean;
	migrationsDir?: string;
	allowFresh?: boolean;
	legacySourceDir?: string;
	hasLegacySource?: () => boolean;
	databaseId?: string;
	processEnv?: NodeJS.ProcessEnv;
};

export function openLocalDbForWrite(opts: OpenLocalDbOptions = {}): {
	handle: BunD1Handle;
	dbPath: string;
} {
	const mode = opts.mode ?? "prod";
	const procEnv = opts.processEnv ?? process.env;
	const dbPath =
		mode === "test" && opts.dbPath === undefined
			? ":memory:"
			: resolveLocalDbPath(opts.dbPath, procEnv);

	if (mode === "test" && isProtectedDailyDbPath(dbPath, procEnv)) {
		throw new Error(
			`Refusing to open daily local database (${dbPath}) in --test mode. Pass an isolated --db path or omit --db for :memory:.`,
		);
	}

	if (dbPath === ":memory:") {
		return {
			handle: openBunD1(":memory:", {
				migrate: opts.migrate ?? true,
				migrationsDir: opts.migrationsDir,
			}),
			dbPath,
		};
	}

	const release = acquireExclusiveLock(
		cutoverLockPathFor(dbPath),
		"Local DB cutover",
	);
	try {
		if (
			mode !== "test" &&
			!existsSync(dbPath) &&
			isProtectedDailyDbPath(dbPath, procEnv) &&
			!opts.allowFresh &&
			procEnv.SIGNOFF_ALLOW_FRESH_DB !== "1"
		) {
			const legacyPath = expectedMiniflareD1Path(
				opts.legacySourceDir ?? DEFAULT_MINIFLARE_D1_DIR,
				opts.databaseId ?? D1_DATABASE_ID,
			);
			const legacyExists = opts.hasLegacySource
				? opts.hasLegacySource()
				: existsSync(legacyPath);
			if (legacyExists) {
				throw new Error(
					`Legacy Miniflare D1 database exists (${legacyPath}) while ${dbPath} has not been adopted yet. Stop old servers and run 'bun run db:adopt-local' first, or set SIGNOFF_ALLOW_FRESH_DB=1 to create an empty database.`,
				);
			}
		}

		mkdirSync(path.dirname(dbPath), { recursive: true });
		const handle = openBunD1(dbPath, {
			migrate: opts.migrate ?? true,
			migrationsDir: opts.migrationsDir,
		});
		return { handle, dbPath };
	} finally {
		release();
	}
}
