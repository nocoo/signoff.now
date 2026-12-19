import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

interface Suite {
	name: string;
	cwd: string;
	args: string[];
}

const rootDir = resolve(import.meta.dirname, "..");

const suites: Suite[] = [
	{
		name: "scripts",
		cwd: ".",
		args: [
			"scripts/dev-worker-health.test.ts",
			"scripts/dev-worker-log.test.ts",
		],
	},
	{ name: "packages/domain", cwd: "packages/domain", args: ["src/"] },
	{ name: "packages/db", cwd: "packages/db", args: ["src/"] },
	{ name: "packages/worker", cwd: "packages/worker", args: ["src/"] },
	{ name: "apps/collect", cwd: "apps/collect", args: ["src/"] },
	{
		name: "apps/gitinfo",
		cwd: "apps/gitinfo",
		args: ["src/", "--path-ignore-patterns", "**/__integration__/**"],
	},
	{ name: "apps/pulse", cwd: "apps/pulse", args: ["src/"] },
	{ name: "apps/web", cwd: "apps/web", args: ["--isolate", "src/"] },
];

function normalizeSf(suiteCwd: string, rawPath: string): string {
	const cleaned = rawPath.trim();
	const abs = isAbsolute(cleaned)
		? resolve(cleaned)
		: resolve(rootDir, suiteCwd, cleaned);
	const rel = relative(rootDir, abs).split(sep).join("/");
	return rel.startsWith("..") ? cleaned.split(sep).join("/") : rel;
}

function parseRecords(
	lcovText: string,
	suiteCwd: string,
): Map<string, { text: string; isOwner: boolean }> {
	const map = new Map<string, { text: string; isOwner: boolean }>();
	const ownerPrefix = suiteCwd === "." ? "scripts/" : `${suiteCwd}/`;
	let currentFile: string | null = null;
	let currentLines: string[] = [];

	for (const rawLine of lcovText.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		if (line.startsWith("SF:")) {
			currentFile = normalizeSf(suiteCwd, line.slice(3));
			currentLines = [`SF:${currentFile}`];
			continue;
		}
		if (currentFile === null) continue;
		currentLines.push(line);
		if (line === "end_of_record") {
			const isOwner = currentFile.startsWith(ownerPrefix);
			map.set(currentFile, { text: currentLines.join("\n"), isOwner });
			currentFile = null;
			currentLines = [];
		}
	}
	return map;
}

const merged = new Map<string, { text: string; isOwner: boolean }>();

for (const suite of suites) {
	const suiteDir = resolve(rootDir, suite.cwd);
	const covDir = resolve(suiteDir, "coverage");
	rmSync(covDir, { recursive: true, force: true });

	const proc = Bun.spawnSync(
		[
			"bun",
			"test",
			"--coverage",
			"--coverage-reporter=text",
			"--coverage-reporter=lcov",
			"--coverage-dir=./coverage",
			...suite.args,
		],
		{
			cwd: suiteDir,
			stdout: "inherit",
			stderr: "inherit",
		},
	);
	if (proc.exitCode !== 0) {
		process.exit(proc.exitCode || 1);
	}

	const lcovPath = resolve(covDir, "lcov.info");
	if (!existsSync(lcovPath)) {
		console.error(`Missing coverage output for ${suite.name}: ${lcovPath}`);
		process.exit(1);
	}

	const records = parseRecords(readFileSync(lcovPath, "utf8"), suite.cwd);
	for (const [file, rec] of records) {
		const existing = merged.get(file);
		if (!existing || (rec.isOwner && !existing.isOwner)) {
			merged.set(file, rec);
		}
	}
}

const rootCovDir = resolve(rootDir, "coverage");
mkdirSync(rootCovDir, { recursive: true });
const out = [...merged.entries()]
	.sort(([a], [b]) => a.localeCompare(b))
	.map(([, rec]) => rec.text)
	.join("\n");
writeFileSync(resolve(rootCovDir, "lcov.info"), `${out}\n`, "utf8");
console.log(`Merged ${merged.size} LCOV file records into coverage/lcov.info`);
