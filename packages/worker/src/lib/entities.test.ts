import { describe, expect, test } from "bun:test";
import {
	AVATAR_URL_MAX,
	batchChanges,
	normalizeAvatarUrl,
	normalizeColor,
} from "./entities.js";
import { asObjectBody } from "./http-body.js";

describe("normalizeColor", () => {
	test("accepts hex", () => {
		expect(normalizeColor("#3b82f6")).toBe("#3B82F6");
	});
	test("rejects short", () => {
		expect(normalizeColor("#fff")).toBeNull();
		expect(normalizeColor(1)).toBeNull();
	});
});

describe("asObjectBody", () => {
	test("rejects null array primitive", () => {
		expect(asObjectBody(null)).toBeNull();
		expect(asObjectBody([])).toBeNull();
		expect(asObjectBody("x")).toBeNull();
	});
	test("accepts object", () => {
		expect(asObjectBody({ a: 1 })).toEqual({ a: 1 });
	});
});

describe("batchChanges", () => {
	test("reads changes defensively", () => {
		expect(batchChanges(undefined)).toBe(0);
		expect(
			batchChanges({ success: true, meta: { changes: 1 } } as D1Result),
		).toBe(1);
		expect(batchChanges({ success: true, meta: {} } as D1Result)).toBe(0);
	});
});

describe("normalizeAvatarUrl", () => {
	const kind = (r: ReturnType<typeof normalizeAvatarUrl>) =>
		"absent" in r ? "absent" : "error" in r ? "error" : r.value;

	test("distinguishes absent, cleared, and canonical http(s) URLs", () => {
		expect(kind(normalizeAvatarUrl(undefined))).toBe("absent");
		expect(kind(normalizeAvatarUrl(null))).toBeNull();
		expect(kind(normalizeAvatarUrl(""))).toBeNull();
		expect(kind(normalizeAvatarUrl("   "))).toBeNull();
		expect(kind(normalizeAvatarUrl("https://x/a.png"))).toBe("https://x/a.png");
		expect(kind(normalizeAvatarUrl("  http://x/a.png  "))).toBe(
			"http://x/a.png",
		);
		expect(kind(normalizeAvatarUrl("https:\\\\evil/x"))).toBe("https://evil/x");
		expect(kind(normalizeAvatarUrl("HTTPS://X/A.PNG"))).toBe("https://x/A.PNG");
	});

	test("rejects credentials, scripting schemes, bad inputs, and overlong URLs", () => {
		const TAB = String.fromCharCode(9);
		const NL = String.fromCharCode(10);
		for (const bad of [
			"https://user:pw@evil/x.png",
			"https://user@evil/x.png",
			"https://:pw@evil/x.png",
			"JaVaScRiPt:alert(1)",
			` java${TAB}script:alert(1)`,
			`java${NL}script:alert(1)`,
			" javascript:alert(1)",
			"vbscript:msgbox(1)",
			"DATA:text/html,<script>",
			"javascript%3Aalert(1)",
			"//evil/x",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"data:image/png;base64,AAA",
			"not a url",
			`https://x/${"a".repeat(AVATAR_URL_MAX)}`,
		]) {
			expect(kind(normalizeAvatarUrl(bad))).toBe("error");
		}
		expect(kind(normalizeAvatarUrl(42))).toBe("error");
	});
});
