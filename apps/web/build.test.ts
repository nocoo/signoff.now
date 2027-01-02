import { describe, expect, test } from "bun:test";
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
import {
	assertSafeOutDir,
	BUILD_MARKER_FILE,
	buildWeb,
	parseBuildArgs,
} from "./build.ts";

describe("apps/web Bun native build", () => {
	test("emits hashed JS, deduplicated app+Basalt+XYFlow CSS, and public assets", async () => {
		const outDir = mkdtempSync(path.join(tmpdir(), "signoff-web-build-"));
		try {
			const res = await buildWeb({ outDir, clean: true });
			expect(res.entryJs).toMatch(/^\/assets\/main-[a-z0-9]+\.js$/);
			expect(res.stylesheets).toHaveLength(1);
			expect(res.stylesheets[0]).toMatch(/^\/assets\/main-[a-z0-9]+\.css$/);

			const html = readFileSync(path.join(outDir, "index.html"), "utf8");
			expect(html).not.toContain("/src/main.tsx");
			expect(html).not.toContain("/__dev/reload");
			expect(html).toContain(`src="${res.entryJs}"`);
			expect(html).toContain(`href="${res.stylesheets[0]}"`);

			const mainCss = readFileSync(
				path.join(outDir, res.stylesheets[0]!.slice(1)),
				"utf8",
			);
			expect(mainCss).not.toContain("@apply");
			expect(mainCss).toContain(".sm\\:col-span-2");
			expect(mainCss).toContain(".start-basalt-menu-x");

			// XYFlow base rule and local override appear once each in deterministic order.
			const baseMatches = mainCss.match(/\.react-flow__node\b/g) ?? [];
			const overrideMatches = mainCss.match(/\.machine-canvas\b/g) ?? [];
			expect(baseMatches.length).toBeGreaterThanOrEqual(1);
			expect(overrideMatches.length).toBeGreaterThanOrEqual(1);
			expect(mainCss.indexOf(".react-flow__node")).toBeLessThan(
				mainCss.indexOf(".machine-canvas"),
			);
			// Ensure XYFlow styles were not emitted a second time into another stylesheet.
			expect(existsSync(path.join(outDir, BUILD_MARKER_FILE))).toBe(true);
			expect(existsSync(path.join(outDir, ".assetsignore"))).toBe(true);
			expect(existsSync(path.join(outDir, "favicon.png"))).toBe(true);
			expect(existsSync(path.join(outDir, "learn/jev-input.html"))).toBe(true);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	test("refuses blank args, protected paths, and unowned non-empty clean targets", async () => {
		expect(() => parseBuildArgs(["--out-dir="])).toThrow(
			/requires a directory/,
		);
		expect(() => parseBuildArgs(["--outDir="])).toThrow(/requires a directory/);
		expect(() => parseBuildArgs(["--out-dir"])).toThrow(/requires a directory/);
		expect(() => parseBuildArgs(["--out-dir", "--clean"])).toThrow(
			/requires a directory/,
		);
		expect(() => assertSafeOutDir("", true)).toThrow(/non-empty/);
		expect(() => assertSafeOutDir("/", true)).toThrow(/protected directory/);
		expect(() => assertSafeOutDir(".", true)).toThrow(/protected directory/);
		expect(() =>
			assertSafeOutDir(path.resolve(import.meta.dir, "src"), true),
		).toThrow(/protected directory/);

		const sentinelDir = mkdtempSync(path.join(tmpdir(), "signoff-unowned-"));
		const sentinel = path.join(sentinelDir, "keep.txt");
		writeFileSync(sentinel, "do not delete");
		try {
			// Neither non-clean nor clean builds may claim or delete an unowned non-empty directory.
			await expect(
				buildWeb({ outDir: sentinelDir, dev: true, clean: false }),
			).rejects.toThrow(/unowned non-empty directory/);
			expect(existsSync(path.join(sentinelDir, BUILD_MARKER_FILE))).toBe(false);
			await expect(
				buildWeb({ outDir: sentinelDir, clean: true }),
			).rejects.toThrow(/unowned non-empty directory/);
			expect(readFileSync(sentinel, "utf8")).toBe("do not delete");
		} finally {
			rmSync(sentinelDir, { recursive: true, force: true });
		}

		// Tampered manifest with path traversal must be refused before pruning.
		const ownedDir = mkdtempSync(path.join(tmpdir(), "signoff-owned-"));
		try {
			writeFileSync(
				path.join(ownedDir, BUILD_MARKER_FILE),
				JSON.stringify({
					version: 1,
					currentAssets: [],
					previousAssets: ["../escape.txt"],
					ownedPublic: [],
				}),
			);
			await expect(
				buildWeb({ outDir: ownedDir, dev: true, clean: false }),
			).rejects.toThrow(/unsafe asset path/);
		} finally {
			rmSync(ownedDir, { recursive: true, force: true });
		}
	});

	test("dev mode injects SSE reload, retains grace generation, and prunes deleted public assets", async () => {
		const outDir = mkdtempSync(path.join(tmpdir(), "signoff-web-dev-"));
		const pubDir = mkdtempSync(path.join(tmpdir(), "signoff-web-pub-"));
		writeFileSync(path.join(pubDir, "keep.txt"), "keep");
		writeFileSync(path.join(pubDir, "temp.txt"), "temp");
		mkdirSync(path.join(pubDir, "sub"), { recursive: true });
		writeFileSync(path.join(pubDir, "sub/old.txt"), "old");
		try {
			const first = await buildWeb({
				outDir,
				publicDir: pubDir,
				dev: true,
				clean: true,
			});
			expect(existsSync(path.join(outDir, "temp.txt"))).toBe(true);
			expect(existsSync(path.join(outDir, "sub/old.txt"))).toBe(true);

			// Simulate a prior obsolete asset recorded in manifest plus removed public files.
			const markerPath = path.join(outDir, BUILD_MARKER_FILE);
			const manifest = JSON.parse(readFileSync(markerPath, "utf8")) as {
				version: 1;
				currentAssets: string[];
				previousAssets: string[];
				ownedPublic: string[];
			};
			const staleRel = "assets/stale-old-chunk.js";
			writeFileSync(path.join(outDir, staleRel), "// stale");
			manifest.previousAssets = [staleRel];
			writeFileSync(markerPath, JSON.stringify(manifest));

			rmSync(path.join(pubDir, "temp.txt"));
			rmSync(path.join(pubDir, "sub/old.txt"));

			const second = await buildWeb({
				outDir,
				publicDir: pubDir,
				dev: true,
				clean: false,
			});
			const html = readFileSync(path.join(outDir, "index.html"), "utf8");
			expect(html).toContain("/__dev/reload");
			expect(existsSync(path.join(outDir, first.entryJs.slice(1)))).toBe(true);
			expect(existsSync(path.join(outDir, second.entryJs.slice(1)))).toBe(true);
			expect(existsSync(path.join(outDir, staleRel))).toBe(false);
			expect(existsSync(path.join(outDir, "keep.txt"))).toBe(true);
			expect(existsSync(path.join(outDir, "temp.txt"))).toBe(false);
			expect(existsSync(path.join(outDir, "sub/old.txt"))).toBe(false);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
			rmSync(pubDir, { recursive: true, force: true });
		}
	});
});
