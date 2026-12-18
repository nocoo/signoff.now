import {
	type AiMode,
	DEFAULT_MAGPIE_GROUP,
	DEFAULT_MAGPIE_URL,
	MAGPIE_DEFAULT_GROUPS,
} from "@signoff/domain/ai-readiness";
import { useEffect, useRef, useState } from "react";
import {
	loadAiSettings,
	retryAiEvaluations,
	saveAiSettings,
	testAiConnection,
} from "@/models/aiSettingsApi";
import { useQueryBlock } from "./useQueryBlock";

export const CUSTOM_MAGPIE_GROUP = "__custom__";

export type AiSettingsFeedback = {
	tone: "success" | "info" | "error";
	title: string;
	detail?: string;
};

function resolvePreset(group: string, presets: readonly string[]) {
	return presets.includes(group) ? group : CUSTOM_MAGPIE_GROUP;
}

export function useAiSettingsViewModel() {
	const settings = useQueryBlock(
		"ai-settings",
		(signal) => loadAiSettings(signal),
		0,
	);
	const data = settings.data;
	const presets = data?.magpiePresets.length
		? data.magpiePresets
		: [...MAGPIE_DEFAULT_GROUPS];
	const [mode, setMode] = useState<AiMode>("api_key");
	const [key, setKeyState] = useState("");
	const [magpieUrl, setMagpieUrlState] = useState(DEFAULT_MAGPIE_URL);
	const [magpiePreset, setMagpiePreset] =
		useState<string>(DEFAULT_MAGPIE_GROUP);
	const [customMagpieGroup, setCustomMagpieGroupState] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [feedback, setFeedback] = useState<AiSettingsFeedback | null>(null);

	const lastSnapshot = useRef<string | null>(null);
	useEffect(() => {
		if (!data) return;
		const snapshotKey = `${data.revision}:${data.mode}:${data.magpieUrl}:${data.magpieGroup}`;
		if (lastSnapshot.current === snapshotKey) return;
		lastSnapshot.current = snapshotKey;
		const nextPresets = data.magpiePresets.length
			? data.magpiePresets
			: [...MAGPIE_DEFAULT_GROUPS];
		const nextPreset = resolvePreset(data.magpieGroup, nextPresets);
		setMode(data.mode);
		setMagpieUrlState(data.magpieUrl);
		setMagpiePreset(nextPreset);
		setCustomMagpieGroupState(
			nextPreset === CUSTOM_MAGPIE_GROUP ? data.magpieGroup : "",
		);
	}, [data]);

	const clearTransientFeedback = () => {
		setFeedback(null);
		setError(null);
		setNotice(null);
	};

	const resolvedMagpieGroup =
		magpiePreset === CUSTOM_MAGPIE_GROUP
			? customMagpieGroup.trim()
			: magpiePreset;
	const dirty = data
		? mode === "api_key"
			? mode !== data.mode || Boolean(key.trim())
			: mode !== data.mode ||
				magpieUrl.trim() !== data.magpieUrl ||
				resolvedMagpieGroup !== data.magpieGroup
		: false;
	const canSave = data
		? mode === "api_key"
			? Boolean(
					key.trim()
						? data.storageReady
						: data.mode === "magpie" && data.hasApiKey,
				)
			: Boolean(magpieUrl.trim()) && Boolean(resolvedMagpieGroup) && dirty
		: false;

	const selectMode = (next: AiMode) => {
		setMode(next);
		clearTransientFeedback();
	};

	const setKey = (next: string) => {
		setKeyState(next);
		clearTransientFeedback();
	};

	const setMagpieUrl = (next: string) => {
		setMagpieUrlState(next);
		clearTransientFeedback();
	};

	const selectMagpiePreset = (next: string) => {
		setMagpiePreset(next);
		if (next === CUSTOM_MAGPIE_GROUP && !customMagpieGroup && data) {
			const current = data.magpieGroup;
			if (!presets.includes(current)) setCustomMagpieGroupState(current);
		}
		clearTransientFeedback();
	};

	const setCustomMagpieGroup = (next: string) => {
		setCustomMagpieGroupState(next);
		clearTransientFeedback();
	};

	const act = async (kind: "save" | "clear" | "test" | "retry") => {
		if (busy || !data) return;
		setBusy(kind);
		clearTransientFeedback();
		try {
			if (kind === "clear") {
				await saveAiSettings({
					mode: "api_key",
					revision: data.revision,
					apiKey: null,
				});
				setKeyState("");
				setNotice("Jev key cleared.");
				setFeedback({ tone: "info", title: "Jev key cleared." });
			} else if (kind === "save") {
				if (mode === "magpie") {
					await saveAiSettings({
						mode: "magpie",
						revision: data.revision,
						magpieUrl: magpieUrl.trim(),
						magpieGroup: resolvedMagpieGroup,
					});
					setNotice(
						"Magpie settings saved. Run a connection test to verify the route group.",
					);
					setFeedback({
						tone: "info",
						title: "Magpie settings saved",
						detail: "Run a connection test to verify the route group.",
					});
				} else if (key.trim()) {
					await saveAiSettings({
						mode: "api_key",
						revision: data.revision,
						apiKey: key.trim(),
					});
					setKeyState("");
					setNotice("Jev key saved. Run a connection test to verify it.");
					setFeedback({
						tone: "info",
						title: "Jev key saved",
						detail: "Run a connection test to verify it.",
					});
				} else {
					await saveAiSettings({
						mode: "api_key",
						revision: data.revision,
					});
					setNotice(
						"Switched to API key mode. Run a connection test to verify it.",
					);
					setFeedback({
						tone: "info",
						title: "Switched to API key mode",
						detail: "Run a connection test to verify it.",
					});
				}
			} else if (kind === "test") {
				const tested = await testAiConnection();
				const title =
					data.mode === "magpie"
						? "Magpie Jev connection verified."
						: "Jev connection verified.";
				const detail =
					data.mode === "magpie"
						? tested?.model
							? `Route ${data.magpieGroup} responded via ${data.magpieUrl} (model: ${tested.model}).`
							: `Route ${data.magpieGroup} responded via ${data.magpieUrl}.`
						: tested?.model
							? `Model ${tested.model} responded to the synthetic check.`
							: "Synthetic connection check succeeded.";
				setNotice(title);
				setFeedback({ tone: "success", title, detail });
			} else {
				await retryAiEvaluations();
				const title = "Failed evaluations queued for retry.";
				setNotice(title);
				setFeedback({ tone: "success", title });
			}
		} catch (e) {
			const message =
				e instanceof Error ? e.message : "AI Settings request failed.";
			setError(message);
			setFeedback({
				tone: "error",
				title:
					kind === "test"
						? data.mode === "magpie"
							? "Magpie connection test failed"
							: "Jev connection test failed"
						: "Could not update AI Settings",
				detail: message,
			});
		} finally {
			await settings.reload();
			setBusy(null);
		}
	};

	return {
		settings,
		presets,
		mode,
		selectMode,
		key,
		setKey,
		magpieUrl,
		setMagpieUrl,
		magpiePreset,
		selectMagpiePreset,
		customMagpieGroup,
		setCustomMagpieGroup,
		resolvedMagpieGroup,
		dirty,
		canSave,
		busy,
		error,
		notice,
		feedback,
		act,
	};
}
