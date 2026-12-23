import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createConcurrentBunD1,
	createMemoryBunD1,
	openBunD1,
	wrapSqliteAsD1,
} from "./bun-d1.ts";
import {
	applyMigrations,
	D1_MIGRATIONS_TABLE,
	readAppliedMigrations,
} from "./migrate.ts";

describe("bun-d1 D1 contract", () => {
	test("supports empty results, first(), first(col), missing column, and raw()", async () => {
		const raw = new Database(":memory:");
		raw.exec(
			"CREATE TABLE items (id TEXT PRIMARY KEY, count INTEGER, data BLOB)",
		);
		const { db, close } = wrapSqliteAsD1(raw);
		try {
			const empty = await db.prepare("SELECT * FROM items").all();
			expect(empty.success).toBe(true);
			expect(empty.results).toEqual([]);
			expect(empty.meta.changes).toBe(0);
			expect(await db.prepare("SELECT * FROM items").first()).toBeNull();
			expect(await db.prepare("SELECT * FROM items").first("id")).toBeNull();

			const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
			const ins = await db
				.prepare("INSERT INTO items (id, count, data) VALUES (?, ?, ?)")
				.bind("a", 7, payload)
				.run();
			expect(ins.results).toEqual([]);
			expect(ins.meta.changes).toBe(1);

			expect(
				await db
					.prepare("SELECT id, count FROM items WHERE id = ?")
					.bind("a")
					.first<{ id: string; count: number }>(),
			).toEqual({ id: "a", count: 7 });
			expect(
				await db
					.prepare("SELECT id, count FROM items WHERE id = ?")
					.bind("a")
					.first<number>("count"),
			).toBe(7);
			await expect(
				db.prepare("SELECT id FROM items WHERE id = ?").bind("a").first("nope"),
			).rejects.toThrow("D1_COLUMN_NOTFOUND");
			await expect(
				db
					.prepare("SELECT id FROM items WHERE id = ?")
					.bind("a")
					.first("toString"),
			).rejects.toThrow("D1_COLUMN_NOTFOUND");

			const blobRow = await db
				.prepare("SELECT data FROM items WHERE id = ?")
				.bind("a")
				.first<{ data: Uint8Array }>();
			expect(Array.from(new Uint8Array(blobRow?.data ?? []))).toEqual([
				0x89, 0x50, 0x4e, 0x47,
			]);

			const rawRows = await db
				.prepare("SELECT id, count FROM items ORDER BY id")
				.raw();
			expect(rawRows).toEqual([["a", 7]]);
			const rawWithCols = await db
				.prepare("SELECT id, count FROM items ORDER BY id")
				.raw({ columnNames: true });
			expect(rawWithCols).toEqual([
				["id", "count"],
				["a", 7],
			]);
			const emptyRawWithCols = await db
				.prepare("SELECT id, count FROM items WHERE id = ?")
				.bind("missing")
				.raw({ columnNames: true });
			expect(emptyRawWithCols).toEqual([["id", "count"]]);
		} finally {
			close();
		}
	});

	test("rejects undefined bindings and handles comments, CTEs, RETURNING, and trigger changes", async () => {
		const raw = new Database(":memory:");
		raw.exec(`
			CREATE TABLE t (id TEXT PRIMARY KEY, v INTEGER);
			CREATE TABLE audit (msg TEXT);
			CREATE TRIGGER t_ins AFTER INSERT ON t BEGIN
				INSERT INTO audit VALUES (NEW.id);
			END;
		`);
		const { db, close } = wrapSqliteAsD1(raw);
		try {
			expect(() =>
				db.prepare("INSERT INTO t VALUES (?, ?)").bind("x", undefined),
			).toThrow("D1_TYPE_ERROR");

			const ins = await db
				.prepare("/* comment */ INSERT INTO t VALUES (?, ?) RETURNING id, v")
				.bind("k1", 10)
				.all<{ id: string; v: number }>();
			expect(ins.results).toEqual([{ id: "k1", v: 10 }]);
			expect(ins.meta.changes).toBe(1);

			const cte = await db
				.prepare(
					"-- read CTE\nWITH c AS (SELECT id, v FROM t) SELECT id, v FROM c WHERE v > ?",
				)
				.bind(5)
				.all<{ id: string; v: number }>();
			expect(cte.results).toEqual([{ id: "k1", v: 10 }]);
			expect(cte.meta.changes).toBe(0);

			const noop = await db
				.prepare("UPDATE t SET v = 20 WHERE id = ?")
				.bind("missing")
				.run();
			expect(noop.meta.changes).toBe(0);
		} finally {
			close();
		}
	});

	test("batch rolls back atomically without masking original error", async () => {
		const raw = new Database(":memory:");
		raw.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
		const { db, close } = wrapSqliteAsD1(raw);
		try {
			await expect(
				db.batch([
					db.prepare("INSERT INTO t VALUES (?)").bind("ok"),
					db.prepare("INSERT INTO t VALUES (?)").bind("ok"),
				]),
			).rejects.toThrow(/UNIQUE/i);
			const rows = await db.prepare("SELECT id FROM t").all();
			expect(rows.results).toEqual([]);
		} finally {
			close();
		}
	});

	test("openBunD1 configures WAL, pragmas, and idempotent d1_migrations on disk", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-bun-d1-"));
		const file = path.join(dir, "app.sqlite");
		const handle = openBunD1(file, { migrate: true, busyTimeoutMs: 1500 });
		try {
			expect(handle.raw.query("PRAGMA journal_mode").get()).toEqual({
				journal_mode: "wal",
			});
			expect(handle.raw.query("PRAGMA foreign_keys").get()).toEqual({
				foreign_keys: 1,
			});
			expect(handle.raw.query("PRAGMA busy_timeout").get()).toEqual({
				timeout: 1500,
			});
			expect(readAppliedMigrations(handle.raw).length).toBeGreaterThan(0);
			const live = await handle.db
				.prepare("SELECT 1 AS healthy")
				.first<{ healthy: number }>();
			expect(live).toEqual({ healthy: 1 });
		} finally {
			handle.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("createMemoryBunD1 supports beforeBatch hooks and createConcurrentBunD1 handles write contention", async () => {
		const mem = createMemoryBunD1();
		try {
			let hooked = false;
			mem.beforeBatch("SELECT 1", () => {
				hooked = true;
			});
			await mem.db.batch([mem.db.prepare("SELECT 1 AS n")]);
			expect(hooked).toBe(true);
		} finally {
			mem.close();
		}

		const concurrent = createConcurrentBunD1(2);
		try {
			const [c1, c2] = concurrent.connections;
			concurrent.barrierBeforeBatch("INSERT INTO tenants", 2);
			const results = await Promise.allSettled([
				c1!.batch([
					c1!
						.prepare(
							"INSERT INTO tenants (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
						)
						.bind("t-race", "Race 1"),
				]),
				c2!.batch([
					c2!
						.prepare(
							"INSERT INTO tenants (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)",
						)
						.bind("t-race", "Race 2"),
				]),
			]);
			expect(concurrent.barrierArrivals()).toBe(2);
			expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
			expect(results.filter((r) => r.status === "rejected").length).toBe(1);
		} finally {
			concurrent.close();
		}
	});

	test("surfaces SQLITE_BUSY when a competing connection holds BEGIN IMMEDIATE and closes handle on init failure", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-lock-"));
		const file = path.join(dir, "locked.sqlite");
		const h1 = openBunD1(file, { busyTimeoutMs: 50 });
		const h2 = openBunD1(file, { busyTimeoutMs: 50 });
		try {
			h1.raw.exec("CREATE TABLE k (id TEXT PRIMARY KEY)");
			h1.raw.exec("BEGIN IMMEDIATE");
			h1.raw.query("INSERT INTO k VALUES (?)").run("row-1");
			await expect(
				h2.db.batch([h2.db.prepare("INSERT INTO k VALUES (?)").bind("row-2")]),
			).rejects.toThrow(/busy|locked/i);
			h1.raw.exec("COMMIT");
			await h2.db.batch([
				h2.db.prepare("INSERT INTO k VALUES (?)").bind("row-2"),
			]);
			const rows = await h1.db
				.prepare("SELECT id FROM k ORDER BY id")
				.all<{ id: string }>();
			expect(rows.results).toEqual([{ id: "row-1" }, { id: "row-2" }]);
		} finally {
			h1.close();
			h2.close();
		}

		const badMigDir = path.join(dir, "bad-migs");
		writeFileSync(path.join(dir, "init-fail.sqlite"), "");
		expect(() =>
			openBunD1(path.join(dir, "init-fail.sqlite"), {
				migrate: true,
				migrationsDir: badMigDir,
			}),
		).toThrow();
		rmSync(dir, { recursive: true, force: true });
	});

	test("handles exec, boolean/view bindings, and cached memory templates", async () => {
		const m1 = createMemoryBunD1();
		const m2 = createMemoryBunD1();
		try {
			await m1.db.exec("CREATE TABLE tmp_cov (id TEXT, flag INT, raw BLOB)");
			await m1.db
				.prepare("INSERT INTO tmp_cov VALUES (?, ?, ?)")
				.bind("x", true, new Uint16Array([0x1234]))
				.run();
			const row = await m1.db
				.prepare("SELECT id, flag, length(raw) AS len FROM tmp_cov")
				.first<{ id: string; flag: number; len: number }>();
			expect(row).toEqual({ id: "x", flag: 1, len: 2 });
			expect(await m2.db.prepare("SELECT 1 AS ok").first<number>("ok")).toBe(1);
		} finally {
			m1.close();
			m2.close();
		}
	});

	test("rejects conflicting schema_migrations ledger and unknown applied migration prefix", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "signoff-ledger-"));
		writeFileSync(path.join(dir, "0001_init.sql"), "CREATE TABLE x(id INT);");
		const db1 = new Database(":memory:");
		const db2 = new Database(":memory:");
		try {
			db1.exec(
				"CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT);",
			);
			expect(() => applyMigrations(db1, dir)).toThrow(
				"Conflicting migration ledger",
			);

			db2.exec(`CREATE TABLE ${D1_MIGRATIONS_TABLE} (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT UNIQUE,
				applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
			);`);
			db2
				.query(`INSERT INTO ${D1_MIGRATIONS_TABLE} (name) VALUES (?)`)
				.run("0001_wrong.sql");
			expect(() => applyMigrations(db2, dir)).toThrow(
				"Migration ledger mismatch",
			);
		} finally {
			db1.close();
			db2.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
