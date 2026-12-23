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
import { sealKey } from "../packages/worker/src/ai/secrets.ts";
import { adoptLocalDb, findMiniflareD1File } from "./adopt-local-db.ts";

describe("scripts/adopt-local-db", () => {
	test("adopts WAL DB safely, verifies AI ciphertext offline, and leaves source untouched", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "signoff-adopt-test-"));
		const d1Dir = path.join(root, "d1/miniflare-D1DatabaseObject");
		mkdirSync(d1Dir, { recursive: true });
		const sourcePath = path.join(d1Dir, "app-hash.sqlite");
		const metadataPath = path.join(d1Dir, "metadata.sqlite");
		const targetPath = path.join(root, "data/signoff.sqlite");
		const devVarsPath = path.join(root, ".dev.vars");
		const masterKey = btoa("k".repeat(32));

		try {
			// Create metadata.sqlite distraction that must be ignored.
			const metaDb = new Database(metadataPath);
			metaDb.exec("CREATE TABLE _mf_meta (k TEXT PRIMARY KEY);");
			metaDb.close();

			// Create realistic WAL-mode application DB with active rows + encrypted AI key.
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
			handle.close();

			writeFileSync(
				devVarsPath,
				`SIGNOFF_AI_ENCRYPTION_KEY=${masterKey}\n`,
				"utf8",
			);
			const sourceBytesBefore = readFileSync(sourcePath);

			const report = await adoptLocalDb({
				sourceDir: path.join(root, "d1"),
				targetPath,
				devVarsPath,
				processEnv: {},
				skipProcessCheck: true,
			});

			expect(report.sourcePath).toBe(sourcePath);
			expect(report.targetPath).toBe(targetPath);
			expect(report.rowCounts.projects).toBe(1);
			expect(report.rowCounts.ai_settings).toBe(1);
			expect(report.verifiedAiCiphertext).toBe(true);
			expect(existsSync(report.backupDir)).toBe(true);
			expect(readFileSync(sourcePath).equals(sourceBytesBefore)).toBe(true);

			// Refuses to overwrite existing target.
			await expect(
				adoptLocalDb({
					sourceDir: path.join(root, "d1"),
					targetPath,
					devVarsPath,
					skipProcessCheck: true,
				}),
			).rejects.toThrow("already exists");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refuses ambiguous multiple application SQLite sources", () => {
		const root = mkdtempSync(path.join(tmpdir(), "signoff-adopt-ambig-"));
		try {
			for (const name of ["a.sqlite", "b.sqlite"]) {
				const h = openBunD1(path.join(root, name), { migrate: true });
				h.close();
			}
			expect(() => findMiniflareD1File(root)).toThrow("Ambiguous SQLite");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
