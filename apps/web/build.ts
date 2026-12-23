import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import type { BunPlugin } from "bun";

const webDir = import.meta.dir;
const repoRoot = path.resolve(webDir, "../..");
const indexCssPath = path.join(webDir, "src/index.css");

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
	const outDir = path.resolve(opts.outDir ?? path.join(webDir, "dist"));
	const dev = Boolean(opts.dev);
	const clean = opts.clean ?? !dev;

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

	const publicDir = path.join(webDir, "public");
	if (existsSync(publicDir)) {
		await cp(publicDir, outDir, { recursive: true });
	}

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

function parseArgs(argv: string[]): BuildWebOptions {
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
			if (!value) throw new Error(`${arg} requires a directory path`);
			opts.outDir = value;
		} else if (arg?.startsWith("--out-dir=")) {
			opts.outDir = arg.slice("--out-dir=".length);
		} else if (arg?.startsWith("--outDir=")) {
			opts.outDir = arg.slice("--outDir=".length);
		}
	}
	return opts;
}

if (import.meta.main) {
	if (!existsSync(indexCssPath)) {
		throw new Error(`Missing ${indexCssPath}`);
	}
	const result = await buildWeb(parseArgs(process.argv.slice(2)));
	process.stdout.write(
		`Built web → ${path.relative(repoRoot, result.outDir)} (${result.entryJs}, ${result.stylesheets.length} css) in ${result.durationMs}ms\n`,
	);
}
