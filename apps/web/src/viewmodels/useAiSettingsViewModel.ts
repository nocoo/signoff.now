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
	const [key, setKey] = useState("");
	const [magpieUrl, setMagpieUrl] = useState(DEFAULT_MAGPIE_URL);
	const [magpiePreset, setMagpiePreset] =
		useState<string>(DEFAULT_MAGPIE_GROUP);
	const [customMagpieGroup, setCustomMagpieGroup] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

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
		setMagpieUrl(data.magpieUrl);
		setMagpiePreset(nextPreset);
		setCustomMagpieGroup(
			nextPreset === CUSTOM_MAGPIE_GROUP ? data.magpieGroup : "",
		);
	}, [data]);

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
		setError(null);
		setNotice(null);
	};

	const selectMagpiePreset = (next: string) => {
		setMagpiePreset(next);
		if (next === CUSTOM_MAGPIE_GROUP && !customMagpieGroup && data) {
			const current = data.magpieGroup;
			if (!presets.includes(current)) setCustomMagpieGroup(current);
		}
	};

	const act = async (kind: "save" | "clear" | "test" | "retry") => {
		if (busy || !data) return;
		setBusy(kind);
		setError(null);
		setNotice(null);
		try {
			if (kind === "clear") {
				await saveAiSettings({
					mode: "api_key",
					revision: data.revision,
					apiKey: null,
				});
				setKey("");
				setNotice("Jev key cleared.");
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
				} else if (key.trim()) {
					await saveAiSettings({
						mode: "api_key",
						revision: data.revision,
						apiKey: key.trim(),
					});
					setKey("");
					setNotice("Jev key saved. Run a connection test to verify it.");
				} else {
					await saveAiSettings({
						mode: "api_key",
						revision: data.revision,
					});
					setNotice(
						"Switched to API key mode. Run a connection test to verify it.",
					);
				}
			} else if (kind === "test") {
				await testAiConnection();
				setNotice(
					data.mode === "magpie"
						? "Magpie Jev connection verified."
						: "Jev connection verified.",
				);
			} else {
				await retryAiEvaluations();
				setNotice("Failed evaluations queued for retry.");
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : "AI Settings request failed.");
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
		act,
	};
}
