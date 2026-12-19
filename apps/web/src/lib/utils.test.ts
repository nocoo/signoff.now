import { describe, expect, it } from "bun:test";
import { cn } from "./utils";

describe("cn", () => {
	it("merges class names", () => {
		expect(cn("px-2", "py-1")).toBe("px-2 py-1");
	});

	it("resolves tailwind conflicts", () => {
		expect(cn("px-2", "px-4")).toBe("px-4");
	});
});
