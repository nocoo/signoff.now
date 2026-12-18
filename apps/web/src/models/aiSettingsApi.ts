import {
	type AiSettingsWrite,
	aiRulesSchema,
	aiSettingsSchema,
} from "@signoff/domain/ai-readiness";
import { apiFetch } from "@/lib/api";
export const loadAiSettings = async (signal?: AbortSignal) =>
	aiSettingsSchema.parse(await apiFetch("/api/ai/settings", { signal }));
export const saveAiSettings = (input: AiSettingsWrite) =>
	apiFetch("/api/ai/settings", {
		method: "PUT",
		body: JSON.stringify(input),
	});
export const testAiConnection = async () => {
	const result = await apiFetch("/api/ai/test", { method: "POST" });
	if (!result || typeof result !== "object") return null;
	const record = result as { tested?: unknown; model?: unknown };
	return {
		tested: typeof record.tested === "boolean" ? record.tested : undefined,
		model: typeof record.model === "string" ? record.model : undefined,
	};
};
export const retryAiEvaluations = () =>
	apiFetch("/api/ai/retry", { method: "POST" });

export const loadAiRules = async (signal?: AbortSignal) =>
	aiRulesSchema.parse(await apiFetch("/api/ai/rules", { signal }));
export const saveAiRule = (scope: string, revision: number, text: string) =>
	apiFetch("/api/ai/rules", {
		method: "PUT",
		body: JSON.stringify({ scope, revision, text }),
	});
