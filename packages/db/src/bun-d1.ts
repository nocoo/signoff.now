import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyMigrations, defaultMigrationsDir } from "./migrate.ts";

export const DEFAULT_BUSY_TIMEOUT_MS = 1500;
export const DEFAULT_CACHE_SIZE_KIB = 16_000;

export type SqlitePragmaOptions = {
	wal?: boolean;
	busyTimeoutMs?: number;
	cacheSizeKib?: number;
};

export function configureSqlite(
	db: Database,
	opts: SqlitePragmaOptions = {},
): void {
	const busyTimeoutMs = opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
	const cacheSizeKib = opts.cacheSizeKib ?? DEFAULT_CACHE_SIZE_KIB;
	if (opts.wal) {
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA synchronous = NORMAL;");
	}
	db.exec("PRAGMA foreign_keys = ON;");
	db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
	db.exec("PRAGMA temp_store = MEMORY;");
	db.exec(`PRAGMA cache_size = -${Math.max(512, Math.trunc(cacheSizeKib))};`);
}

function normalizeArg(value: unknown, index: number): unknown {
	if (value === undefined) {
		throw new TypeError(
			`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${index}`,
		);
	}
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (typeof value === "boolean") return value ? 1 : 0;
	return value;
}

type BoundStatement = {
	sql: string;
	args: unknown[];
	bind: (...values: unknown[]) => BoundStatement;
	execute: () => D1Result;
	all: () => Promise<D1Result>;
	run: () => Promise<D1Result>;
	first: <T = Record<string, unknown>>(colName?: string) => Promise<T | null>;
	raw: <T = unknown[]>(options?: { columnNames?: boolean }) => Promise<T[]>;
};

function totalChanges(db: Database): number {
	const row = db.query<{ n: number }, []>("SELECT total_changes() AS n").get();
	return Number(row?.n ?? 0);
}

function directChanges(db: Database): number {
	const row = db.query<{ n: number }, []>("SELECT changes() AS n").get();
	return Number(row?.n ?? 0);
}

function makeStatement(
	db: Database,
	sql: string,
	args: unknown[] = [],
): BoundStatement {
	const stmt: BoundStatement = {
		sql,
		args,
		bind(...values: unknown[]) {
			return makeStatement(db, sql, values.map(normalizeArg));
		},
		execute() {
			const query = db.query(sql);
			if (query.columnNames.length > 0) {
				const before = totalChanges(db);
				const results = query.all(...(args as never[]));
				const mutated = totalChanges(db) > before;
				const changes = mutated ? directChanges(db) : 0;
				return {
					success: true,
					results,
					meta: {
						changes,
						rows_read: results.length,
						rows_written: changes,
					},
				} as unknown as D1Result;
			}
			const res = query.run(...(args as never[]));
			const changes = Number(res.changes ?? 0);
			return {
				success: true,
				results: [],
				meta: {
					changes,
					rows_read: 0,
					rows_written: changes,
					last_row_id: Number(res.lastInsertRowid ?? 0),
				},
			} as unknown as D1Result;
		},
		async all() {
			return stmt.execute();
		},
		async run() {
			return stmt.execute();
		},
		async first<T = Record<string, unknown>>(colName?: string) {
			const query = db.query(sql);
			const row = query.get(...(args as never[])) as Record<
				string,
				unknown
			> | null;
			if (row === null) return null;
			if (colName !== undefined) {
				if (!Object.hasOwn(row, colName)) {
					throw new Error(`D1_COLUMN_NOTFOUND: Column not found: ${colName}`);
				}
				return row[colName] as T;
			}
			return row as T;
		},
		async raw<T = unknown[]>(options?: { columnNames?: boolean }) {
			const query = db.query(sql);
			const rows = query.values(...(args as never[])) as T[];
			if (options?.columnNames) {
				return [query.columnNames, ...rows] as unknown as T[];
			}
			return rows;
		},
	};
	return stmt;
}

export type BunD1Handle = {
	db: D1Database;
	raw: Database;
	close: () => void;
	beforeBatch: (match: string, fn: () => void) => void;
};

export function wrapSqliteAsD1(raw: Database): BunD1Handle {
	const hooks: { match: string; fn: () => void }[] = [];

	const db = {
		prepare(sql: string) {
			return makeStatement(raw, sql);
		},
		async batch(statements: BoundStatement[]) {
			const joined = statements.map((s) => s.sql).join("\n");
			for (let i = hooks.length - 1; i >= 0; i--) {
				const hook = hooks[i];
				if (hook && joined.includes(hook.match)) {
					hooks.splice(i, 1);
					hook.fn();
				}
			}
			raw.exec("BEGIN IMMEDIATE");
			try {
				const out: D1Result[] = [];
				for (const s of statements) {
					// Synchronous loop: yielding inside BEGIN IMMEDIATE would let another request interleave.
					out.push(s.execute());
				}
				raw.exec("COMMIT");
				return out;
			} catch (err) {
				try {
					raw.exec("ROLLBACK");
				} catch {
					/* Keep original batch failure if transaction was never opened. */
				}
				throw err;
			}
		},
		async exec(sql: string) {
			raw.exec(sql);
			return { count: 0, duration: 0 };
		},
	} as unknown as D1Database;

	return {
		db,
		raw,
		close: () => raw.close(),
		beforeBatch: (match, fn) => hooks.push({ match, fn }),
	};
}

export function openBunD1(
	filePath: string,
	opts: SqlitePragmaOptions & {
		migrate?: boolean;
		migrationsDir?: string;
	} = {},
): BunD1Handle {
	const raw = new Database(filePath, { create: true });
	try {
		configureSqlite(raw, {
			wal: filePath !== ":memory:" && (opts.wal ?? true),
			busyTimeoutMs: opts.busyTimeoutMs,
			cacheSizeKib: opts.cacheSizeKib,
		});
		if (opts.migrate) {
			applyMigrations(raw, opts.migrationsDir ?? defaultMigrationsDir());
		}
		return wrapSqliteAsD1(raw);
	} catch (err) {
		try {
			raw.close();
		} catch {
			/* Keep original initialization error. */
		}
		throw err;
	}
}

const templateCache = new Map<string, Uint8Array>();

function migratedTemplate(migrationsDir: string): Uint8Array {
	const cached = templateCache.get(migrationsDir);
	if (cached) return cached;
	const raw = new Database(":memory:");
	raw.exec("PRAGMA foreign_keys = ON;");
	applyMigrations(raw, migrationsDir);
	const serialized = raw.serialize();
	raw.close();
	templateCache.set(migrationsDir, serialized);
	return serialized;
}

export function createMemoryBunD1(
	migrationsDir = defaultMigrationsDir(),
): BunD1Handle {
	const raw = Database.deserialize(migratedTemplate(migrationsDir));
	raw.exec("PRAGMA foreign_keys = ON;");
	return wrapSqliteAsD1(raw);
}

export type ConcurrentBunD1 = {
	connections: D1Database[];
	raw: Database;
	close: () => void;
	barrierBeforeBatch: (match: string, count: number) => void;
	barrierArrivals: () => number;
};

export function createConcurrentBunD1(
	count = 2,
	migrationsDir = defaultMigrationsDir(),
): ConcurrentBunD1 {
	const dir = mkdtempSync(path.join(tmpdir(), "signoff-d1-"));
	const file = path.join(dir, "test.sqlite");

	const setup = new Database(file);
	configureSqlite(setup, { wal: true, busyTimeoutMs: 150 });
	applyMigrations(setup, migrationsDir);

	const handles: Database[] = [];
	let arrivals = 0;
	let barrier: {
		match: string;
		needed: number;
		arrived: number;
		release?: () => void;
		gate: Promise<void>;
	} | null = null;

	const connections = Array.from({ length: count }, () => {
		const handle = new Database(file);
		configureSqlite(handle, { wal: false, busyTimeoutMs: 150 });
		handles.push(handle);

		return {
			prepare(sql: string) {
				return makeStatement(handle, sql);
			},
			async batch(statements: BoundStatement[]) {
				const joined = statements.map((s) => s.sql).join("\n");
				if (barrier && joined.includes(barrier.match)) {
					const current = barrier;
					current.arrived++;
					arrivals = current.arrived;
					if (current.arrived >= current.needed) {
						barrier = null;
						current.release?.();
					}
					await current.gate;
				}
				handle.exec("BEGIN IMMEDIATE");
				try {
					const out: D1Result[] = [];
					for (const s of statements) {
						out.push(s.execute());
					}
					handle.exec("COMMIT");
					return out;
				} catch (err) {
					try {
						handle.exec("ROLLBACK");
					} catch {
						/* Keep original lock or SQL error. */
					}
					throw err;
				}
			},
		} as unknown as D1Database;
	});

	return {
		connections,
		raw: setup,
		close: () => {
			for (const h of handles) h.close();
			setup.close();
			rmSync(dir, { recursive: true, force: true });
		},
		barrierBeforeBatch: (match, needed) => {
			let release: (() => void) | undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			arrivals = 0;
			barrier = { match, needed, arrived: 0, release, gate };
		},
		barrierArrivals: () => arrivals,
	};
}
