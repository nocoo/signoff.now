import { mkdirSync } from "node:fs";
import path from "node:path";
import { openBunD1 } from "../packages/db/src/bun-d1.ts";
import { readAppliedMigrations } from "../packages/db/src/migrate.ts";
import { DEFAULT_LOCAL_DB_PATH } from "./serve.ts";

const dbPath = path.resolve(
	process.env.SIGNOFF_LOCAL_DB_PATH ?? DEFAULT_LOCAL_DB_PATH,
);
mkdirSync(path.dirname(dbPath), { recursive: true });
const handle = openBunD1(dbPath, { migrate: true });
try {
	const applied = readAppliedMigrations(handle.raw);
	console.log(
		`Local SQLite ready at ${path.relative(process.cwd(), dbPath)} (${applied.length} migrations applied).`,
	);
} finally {
	handle.close();
}
