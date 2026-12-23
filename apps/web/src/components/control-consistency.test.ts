/**
 * A lint rule that lives in the test suite.
 *
 * The layout bugs this fixes were not one mistake; they were the same mistake
 * made independently on five pages, because nothing stopped a page from
 * hand-rolling a control. These checks fail the build when that starts again.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const viewsRoot = path.resolve(import.meta.dir, "../views");
const glob = new Bun.Glob("**/*.tsx");
const entries: [string, string][] = Array.from(glob.scanSync(viewsRoot))
	.sort((a, b) => a.localeCompare(b))
	.map((rel) => [
		`views/${rel.split(path.sep).join("/")}`,
		readFileSync(path.join(viewsRoot, rel), "utf8"),
	]);

/** Paths whose source matches, so a failure names the file to fix. */
function offenders(match: (src: string) => boolean): string[] {
	return entries.filter(([, src]) => match(src)).map(([filePath]) => filePath);
}

describe("views use the shared controls", () => {
	it("sees every view", () => {
		// Without this, a glob that silently matched nothing would make every
		// check below pass by looking at an empty list.
		expect(entries.length).toBeGreaterThan(5);
	});

	it("pages use Basalt for common controls and tables", () => {
		expect(
			offenders((src) =>
				/<(button|select|input|textarea|table)(\s|>)/.test(src),
			),
		).toEqual([]);
	});

	it("no page hand-rolls a control with border + height utilities", () => {
		// e.g. `h-9 rounded-md border border-basalt-border px-2` — one
		// page's idea of a control, drifting from Input by a padding step.
		expect(
			offenders((src) =>
				/className="[^"]*\bh-9\b[^"]*\bborder-basalt-border\b/.test(src),
			),
		).toEqual([]);
	});

	it("no page sets its own label gap", () => {
		// Basalt Field owns label spacing. A page choosing space-y-1.5 next to another
		// choosing space-y-2 is how the same form ended up with two gaps.
		expect(
			offenders(
				(src) => /space-y-1(\.5)?"/.test(src) && src.includes("<Label"),
			),
		).toEqual([]);
	});

	it("no page pairs a Label with a control without htmlFor", () => {
		// `<Label>Org</Label>` above an Input is a label in appearance only:
		// clicking the text does nothing and it announces no name.
		expect(offenders((src) => /<Label>(?!\s*<)/.test(src))).toEqual([]);
	});
});
