import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWeb } from "./build.ts";

describe("apps/web Bun native build", () => {
	test("emits hashed JS, complete app+Basalt+XYFlow CSS, and public assets", async () => {
		const outDir = mkdtempSync(path.join(tmpdir(), "signoff-web-build-"));
		try {
			const res = await buildWeb({ outDir, clean: true });
			expect(res.entryJs).toMatch(/^\/assets\/main-[a-z0-9]+\.js$/);
			expect(res.stylesheets[0]).toMatch(/^\/assets\/main-[a-z0-9]+\.css$/);
			expect(res.stylesheets.length).toBeGreaterThanOrEqual(2);

			const html = readFileSync(path.join(outDir, "index.html"), "utf8");
			expect(html).not.toContain("/src/main.tsx");
			expect(html).not.toContain("/__dev/reload");
			expect(html).toContain(`src="${res.entryJs}"`);
			for (const href of res.stylesheets) {
				expect(html).toContain(`href="${href}"`);
			}

			const mainCss = readFileSync(
				path.join(outDir, res.stylesheets[0]!.slice(1)),
				"utf8",
			);
			expect(mainCss).not.toContain("@apply");
			// Both app utility selectors and Basalt component selectors must be present.
			expect(mainCss).toContain(".col-span-2");
			expect(mainCss).toContain(".start-basalt-menu-x");

			const allCss = res.stylesheets
				.map((href) => readFileSync(path.join(outDir, href.slice(1)), "utf8"))
				.join("\n");
			expect(allCss).toContain(".react-flow");
			expect(allCss).toContain(".machine-canvas");
			expect(allCss.indexOf(".react-flow")).toBeLessThan(
				allCss.indexOf(".machine-canvas"),
			);

			expect(existsSync(path.join(outDir, "favicon.png"))).toBe(true);
			expect(existsSync(path.join(outDir, "learn/jev-input.html"))).toBe(true);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});

	test("dev mode injects SSE reload listener and preserves existing assets", async () => {
		const outDir = mkdtempSync(path.join(tmpdir(), "signoff-web-dev-"));
		try {
			const first = await buildWeb({ outDir, dev: true, clean: true });
			const second = await buildWeb({ outDir, dev: true, clean: false });
			const html = readFileSync(path.join(outDir, "index.html"), "utf8");
			expect(html).toContain("/__dev/reload");
			expect(existsSync(path.join(outDir, first.entryJs.slice(1)))).toBe(true);
			expect(existsSync(path.join(outDir, second.entryJs.slice(1)))).toBe(true);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});
});
