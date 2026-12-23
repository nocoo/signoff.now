import { describe, expect, mock, test } from "bun:test";
import { presentReadiness } from "@signoff/domain/ai-readiness";
import { pullProgress } from "@signoff/domain/workbench";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import type { PullRow } from "@/models/workbench";
import { fixtureProject, fixturePull } from "@/test/monitoring-fixture";

mock.module("./PullDescription", () => {
	throw new Error("Failed to fetch dynamically imported module");
});

const { loadPullDescription, PullDetailSheet } =
	await import("./PullDetailSheet");

describe("PullDetailSheet lazy description fallback", () => {
	test("falls back to plain text when the markdown chunk fails and keeps sheet usable", async () => {
		const mod = await loadPullDescription(async () => {
			throw new Error("chunk 404");
		});
		const Fallback = mod.default;
		const plain = render(
			<Fallback
				description="Plain fallback body text"
				sourceUrl="https://dev.azure.com/o/p/_git/r/pullrequest/1"
			/>,
		);
		expect(plain.getByText("Plain fallback body text")).toBeTruthy();
		plain.unmount();

		const pull = {
			...fixturePull,
			description: "Resilient plain body under chunk failure",
		};
		const row: PullRow = {
			project: fixtureProject,
			pull,
			readiness: presentReadiness("not_watched"),
			progress: pullProgress(pull),
		};
		let closed = false;
		const sheet = render(
			<PullDetailSheet
				row={row}
				missing={false}
				onClose={() => {
					closed = true;
				}}
				returnFocus={createRef<HTMLElement>()}
				onScan={() => {}}
				canScan={false}
				busy={false}
				onToggleWatch={() => {}}
			/>,
		);
		await waitFor(() => {
			expect(
				sheet.getByText("Resilient plain body under chunk failure"),
			).toBeTruthy();
		});
		const closeButton = sheet.getByRole("button", {
			name: "Close pull request details",
		});
		fireEvent.click(closeButton);
		expect(closed).toBe(true);
		sheet.unmount();
	});
});
