import path from "node:path";
import { readAppliedMigrations } from "../packages/db/src/migrate.ts";
import { openLocalDbForWrite } from "./local-db.ts";

const allowFresh = process.argv.includes("--fresh");
const { handle, dbPath } = openLocalDbForWrite({
	migrate: true,
	allowFresh,
});
try {
	const applied = readAppliedMigrations(handle.raw);
	console.log(
		`Local SQLite ready at ${dbPath === ":memory:" ? ":memory:" : path.relative(process.cwd(), dbPath)} (${applied.length} migrations applied).`,
	);
} finally {
	handle.close();
}
