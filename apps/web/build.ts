import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import type { BunPlugin } from "bun";

const webDir = import.meta.dir;
const repoRoot = path.resolve(webDir, "../..");
const defaultOutDir = path.join(webDir, "dist");
const indexCssPath = path.join(webDir, "src/index.css");
export const BUILD_MARKER_FILE = ".signoff-web-dist";

type BuildManifest = {
	version: 1;
	currentAssets: string[];
	previousAssets: string[];
	ownedPublic: string[];
};

function isSameOrParent(candidate: string, target: string): boolean {
	const rel = path.relative(candidate, target);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function listRelativeFiles(dir: string, prefix = ""): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		const abs = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...listRelativeFiles(abs, rel));
		} else if (entry.isFile()) {
			out.push(rel);
		}
	}
	return out.sort();
}

function readManifest(outDir: string): BuildManifest | null {
	const markerPath = path.join(outDir, BUILD_MARKER_FILE);
	if (!existsSync(markerPath)) return null;
	try {
		const parsed = JSON.parse(
			readFileSync(markerPath, "utf8"),
		) as Partial<BuildManifest>;
		if (parsed.version !== 1) return null;
		return {
			version: 1,
			currentAssets: Array.isArray(parsed.currentAssets)
				? parsed.currentAssets
				: [],
			previousAssets: Array.isArray(parsed.previousAssets)
				? parsed.previousAssets
				: [],
			ownedPublic: Array.isArray(parsed.ownedPublic) ? parsed.ownedPublic : [],
		};
	} catch {
		return null;
	}
}

function isSafeRelativeChild(rootDirAbs: string, rel: string): boolean {
	if (!rel || path.isAbsolute(rel)) return false;
	const resolved = path.resolve(rootDirAbs, rel);
	return (
		resolved !== rootDirAbs && resolved.startsWith(`${rootDirAbs}${path.sep}`)
	);
}

export function assertSafeOutDir(rawOutDir: string, _clean: boolean): string {
	if (!rawOutDir || !rawOutDir.trim()) {
		throw new Error("Web build outDir must be a non-empty directory path");
	}
	const resolved = path.resolve(rawOutDir);
	const fsRoot = path.parse(resolved).root;
	const forbiddenExact = [
		fsRoot,
		repoRoot,
		webDir,
		path.join(webDir, "src"),
		path.join(webDir, "public"),
		path.join(repoRoot, ".data"),
	];
	if (
		forbiddenExact.includes(resolved) ||
		isSameOrParent(resolved, repoRoot) ||
		isSameOrParent(resolved, path.join(webDir, "src"))
	) {
		throw new Error(
			`Refusing to use protected directory as web build output: ${resolved}`,
		);
	}
	if (existsSync(resolved) && resolved !== defaultOutDir) {
		const st = statSync(resolved);
		if (!st.isDirectory()) {
			throw new Error(
				`Refusing to use non-directory as web build output: ${resolved}`,
			);
		}
		const entries = readdirSync(resolved);
		if (entries.length > 0 && readManifest(resolved) === null) {
			throw new Error(
				`Refusing to write or clean unowned non-empty directory: ${resolved}`,
			);
		}
	}
	return resolved;
}

function readAppVersion(): string {
	const pkg = JSON.parse(
		readFileSync(path.join(repoRoot, "package.json"), "utf8"),
	) as { version: string };
	return pkg.version;
}

function tailwindPlugin(): BunPlugin {
	return {
		name: "signoff-tailwind-v4",
		setup(build) {
			build.onLoad({ filter: /[/\\]src[/\\]index\.css$/ }, async (args) => {
				const raw = readFileSync(args.path, "utf8");
				const compiled = await compile(raw, {
					base: path.dirname(args.path),
					onDependency: () => {
						/* Static build scans sources explicitly below. */
					},
				});
				const appSources = [
					{
						base: path.join(webDir, "src"),
						pattern: "**/*.{ts,tsx}",
						negated: false,
					},
					{
						base: webDir,
						pattern: "index.html",
						negated: false,
					},
				];
				const scanner = new Scanner({
					sources: [...appSources, ...compiled.sources],
				});
				const candidates = scanner.scan();
				return {
					contents: compiled.build(candidates),
					loader: "css",
				};
			});
		},
	};
}

const DEV_RELOAD_SNIPPET = `<script type="module">
(() => {
	let es;
	const connect = () => {
		es = new EventSource("/__dev/reload");
		es.addEventListener("reload", () => location.reload());
		es.onerror = () => {
			es?.close();
			setTimeout(connect, 1000);
		};
	};
	connect();
})();
</script>`;

export type BuildWebOptions = {
	outDir?: string;
	publicDir?: string;
	dev?: boolean;
	clean?: boolean;
};

export type BuildWebResult = {
	outDir: string;
	entryJs: string;
	stylesheets: string[];
	durationMs: number;
};

export async function buildWeb(
	opts: BuildWebOptions = {},
): Promise<BuildWebResult> {
	const started = performance.now();
	const dev = Boolean(opts.dev);
	const clean = opts.clean ?? !dev;
	const outDir = assertSafeOutDir(
		opts.outDir === undefined ? defaultOutDir : opts.outDir,
		clean,
	);
	const priorManifest = clean ? null : readManifest(outDir);

	if (clean) {
		await rm(outDir, { recursive: true, force: true });
	}
	await mkdir(outDir, { recursive: true });

	const version = readAppVersion();
	const result = await Bun.build({
		entrypoints: [path.join(webDir, "src/main.tsx")],
		outdir: outDir,
		target: "browser",
		format: "esm",
		splitting: true,
		minify: !dev,
		sourcemap: dev ? "linked" : "none",
		tsconfig: path.join(webDir, "tsconfig.app.json"),
		define: {
			__APP_VERSION__: JSON.stringify(version),
			"process.env.NODE_ENV": JSON.stringify(
				dev ? "development" : "production",
			),
		},
		naming: {
			entry: "assets/[name]-[hash].[ext]",
			chunk: "assets/[name]-[hash].[ext]",
			asset: "assets/[name]-[hash].[ext]",
		},
		plugins: [tailwindPlugin()],
	});

	if (!result.success) {
		const details = result.logs.map((log) => String(log)).join("\n");
		throw new Error(`Web build failed:\n${details}`);
	}

	const rel = (abs: string) =>
		`/${path.relative(outDir, abs).split(path.sep).join("/")}`;

	const entryOutput = result.outputs.find(
		(o) => o.kind === "entry-point" && o.path.endsWith(".js"),
	);
	if (!entryOutput) {
		throw new Error("Web build produced no JS entry-point");
	}
	const entryJs = rel(entryOutput.path);

	const cssFiles = result.outputs
		.filter((o) => o.path.endsWith(".css"))
		.map((o) => rel(o.path))
		.sort((a, b) => {
			const aMain = a.startsWith("/assets/main-") ? 0 : 1;
			const bMain = b.startsWith("/assets/main-") ? 0 : 1;
			return aMain - bMain || a.localeCompare(b);
		});

	const publicDir = opts.publicDir ?? path.join(webDir, "public");
	const ownedPublic = existsSync(publicDir) ? listRelativeFiles(publicDir) : [];
	if (existsSync(publicDir)) {
		await cp(publicDir, outDir, { recursive: true });
	}

	const currentAssets = result.outputs
		.map((o) => path.relative(outDir, o.path).split(path.sep).join("/"))
		.sort();
	const previousAssets = priorManifest?.currentAssets ?? [];

	if (!clean && priorManifest) {
		const keepAssets = new Set([...currentAssets, ...previousAssets]);
		for (const stale of [
			...priorManifest.previousAssets,
			...priorManifest.currentAssets,
		]) {
			if (!keepAssets.has(stale)) {
				if (!isSafeRelativeChild(outDir, stale)) {
					throw new Error(
						`Refusing to prune unsafe asset path from build manifest: ${stale}`,
					);
				}
				await rm(path.join(outDir, stale), { force: true });
			}
		}
		const currentPublicSet = new Set(ownedPublic);
		for (const stalePub of priorManifest.ownedPublic) {
			if (!currentPublicSet.has(stalePub)) {
				if (!isSafeRelativeChild(outDir, stalePub)) {
					throw new Error(
						`Refusing to prune unsafe public path from build manifest: ${stalePub}`,
					);
				}
				await rm(path.join(outDir, stalePub), { force: true });
			}
		}
	}

	const manifest: BuildManifest = {
		version: 1,
		currentAssets,
		previousAssets: clean ? [] : previousAssets,
		ownedPublic,
	};
	await writeFile(
		path.join(outDir, BUILD_MARKER_FILE),
		`${JSON.stringify(manifest, null, "\t")}\n`,
		"utf8",
	);
	await writeFile(
		path.join(outDir, ".assetsignore"),
		`${BUILD_MARKER_FILE}\n.index.*.html\n`,
		"utf8",
	);

	const template = readFileSync(path.join(webDir, "index.html"), "utf8");
	const cssLinks = cssFiles
		.map((href) => `\t\t<link rel="stylesheet" href="${href}" />`)
		.join("\n");
	const headInjection = cssLinks ? `${cssLinks}\n\t</head>` : "</head>";
	const scriptReplacement = dev
		? `<script type="module" src="${entryJs}"></script>\n\t\t${DEV_RELOAD_SNIPPET}`
		: `<script type="module" src="${entryJs}"></script>`;

	const html = template
		.replace("</head>", headInjection)
		.replace(
			'<script type="module" src="/src/main.tsx"></script>',
			scriptReplacement,
		);

	const tmpHtml = path.join(outDir, `.index.${process.pid}.html`);
	await writeFile(tmpHtml, html, "utf8");
	await rename(tmpHtml, path.join(outDir, "index.html"));

	return {
		outDir,
		entryJs,
		stylesheets: cssFiles,
		durationMs: Math.round(performance.now() - started),
	};
}

export function parseBuildArgs(argv: string[]): BuildWebOptions {
	const opts: BuildWebOptions = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dev") {
			opts.dev = true;
		} else if (arg === "--no-clean") {
			opts.clean = false;
		} else if (arg === "--clean") {
			opts.clean = true;
		} else if (arg === "--out-dir" || arg === "--outDir") {
			const value = argv[++i];
			if (!value || !value.trim() || value.startsWith("-")) {
				throw new Error(`${arg} requires a directory path`);
			}
			opts.outDir = value;
		} else if (arg?.startsWith("--out-dir=")) {
			const value = arg.slice("--out-dir=".length);
			if (!value.trim())
				throw new Error("--out-dir= requires a directory path");
			opts.outDir = value;
		} else if (arg?.startsWith("--outDir=")) {
			const value = arg.slice("--outDir=".length);
			if (!value.trim()) throw new Error("--outDir= requires a directory path");
			opts.outDir = value;
		}
	}
	return opts;
}

if (import.meta.main) {
	if (!existsSync(indexCssPath)) {
		throw new Error(`Missing ${indexCssPath}`);
	}
	const result = await buildWeb(parseBuildArgs(process.argv.slice(2)));
	process.stdout.write(
		`Built web → ${path.relative(repoRoot, result.outDir)} (${result.entryJs}, ${result.stylesheets.length} css) in ${result.durationMs}ms\n`,
	);
}
