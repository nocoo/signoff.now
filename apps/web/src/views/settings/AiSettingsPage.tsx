import {
	Badge,
	Button,
	Field,
	Input,
	LayerCard,
	SegmentControl,
} from "@nocoo/basalt";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { type AiMode, DEFAULT_MAGPIE_URL } from "@signoff/domain/ai-readiness";
import { AlertBanner } from "@/components/AlertBanner";
import { SelectControl } from "@/components/SelectControl";
import {
	CUSTOM_MAGPIE_GROUP,
	useAiSettingsViewModel,
} from "@/viewmodels/useAiSettingsViewModel";
import { AiRulesEditor } from "./AiRulesEditor";

type AiSettingsVm = ReturnType<typeof useAiSettingsViewModel>;
type AiSettingsData = AiSettingsVm["settings"]["data"];

function testBadgeProps(data: AiSettingsData) {
	if (data?.testState === "valid")
		return {
			tone: "success" as const,
			variant: "soft" as const,
			dot: true,
			label: "Connection verified",
		};
	if (data?.testState === "error")
		return {
			tone: "danger" as const,
			variant: "soft" as const,
			dot: true,
			label: "Test failed",
		};
	return {
		tone: "neutral" as const,
		variant: "outline" as const,
		dot: false,
		label: "Not tested",
	};
}

function ConnectionFeedback({
	vm,
	data,
}: {
	vm: AiSettingsVm;
	data: AiSettingsData;
}) {
	if (vm.feedback) {
		return (
			<AlertBanner
				variant={vm.feedback.tone}
				title={vm.feedback.detail ? vm.feedback.title : undefined}
			>
				{vm.feedback.detail ?? vm.feedback.title}
			</AlertBanner>
		);
	}
	if (data?.testState === "error" && data.testError) {
		return (
			<AlertBanner variant="error" title="Last connection test failed">
				{data.testError}
			</AlertBanner>
		);
	}
	if (data?.testState === "valid" && data.testedAt && !vm.dirty) {
		return (
			<AlertBanner variant="success" title="Connection verified">
				{data.mode === "magpie"
					? `Magpie route ${data.magpieGroup} verified at ${new Date(data.testedAt).toLocaleString()}.`
					: `Jev API key verified at ${new Date(data.testedAt).toLocaleString()}.`}
			</AlertBanner>
		);
	}
	return null;
}

function ApiKeySection({
	vm,
	data,
}: {
	vm: AiSettingsVm;
	data: AiSettingsData;
}) {
	const saveLabel =
		vm.busy === "save"
			? "Saving…"
			: !vm.key.trim() && data?.mode === "magpie" && data.hasApiKey
				? "Use saved key"
				: "Save key";
	return (
		<>
			<p className="text-sm text-basalt-muted-foreground">
				Stored encrypted on the server. Saving a key enables automatic
				evaluation of watched PR facts, including PR and policy descriptions.
				Running means wait for progress. Ready still requires confirming the
				provider merge requirements.
			</p>
			{Boolean(data && !data.storageReady) && (
				<AlertBanner variant="error">
					Server secret storage needs configuration before a key can be saved.
				</AlertBanner>
			)}
			<Field
				label={data?.hasApiKey ? "Replace API key" : "API key"}
				htmlFor="jev-key"
			>
				<Input
					id="jev-key"
					type="password"
					autoComplete="off"
					value={vm.key}
					onChange={(e) => vm.setKey(e.target.value)}
					placeholder="Enter your Jev API key"
					disabled={Boolean(vm.busy)}
				/>
			</Field>
			<div className="flex flex-wrap gap-2">
				<Button
					loading={vm.busy === "save"}
					disabled={!vm.canSave || Boolean(vm.busy)}
					onClick={() => void vm.act("save")}
				>
					{saveLabel}
				</Button>
				<Button
					variant="outline"
					loading={vm.busy === "test"}
					disabled={!data?.configured || vm.dirty || Boolean(vm.busy)}
					onClick={() => void vm.act("test")}
				>
					{vm.busy === "test" ? "Testing…" : "Test connection"}
				</Button>
				<Button
					variant="outline"
					disabled={!data?.hasApiKey || Boolean(vm.busy)}
					onClick={() => void vm.act("clear")}
				>
					Clear key
				</Button>
				<Button
					variant="ghost"
					disabled={Boolean(vm.busy) || !data}
					onClick={() => void vm.act("retry")}
				>
					Retry failed evaluations
				</Button>
			</div>
		</>
	);
}

function MagpieSection({
	vm,
	data,
}: {
	vm: AiSettingsVm;
	data: AiSettingsData;
}) {
	return (
		<>
			<p className="text-sm text-basalt-muted-foreground">
				Route System One requests through your local Magpie gateway without
				storing a Jev API key here. Choose a default TypeSafe Jev route or enter
				any Magpie decision group or model.
			</p>
			<Field label="Magpie gateway URL" htmlFor="magpie-url">
				<Input
					id="magpie-url"
					type="url"
					autoComplete="off"
					value={vm.magpieUrl}
					onChange={(e) => vm.setMagpieUrl(e.target.value)}
					placeholder={DEFAULT_MAGPIE_URL}
					disabled={Boolean(vm.busy)}
				/>
			</Field>
			<Field label="Magpie route group" htmlFor="magpie-group">
				<SelectControl
					id="magpie-group"
					aria-label="Magpie route group"
					value={vm.magpiePreset}
					onChange={vm.selectMagpiePreset}
					disabled={Boolean(vm.busy)}
					className="w-full sm:w-80"
				>
					{vm.presets.map((preset) => (
						<option key={preset} value={preset}>
							{preset}
						</option>
					))}
					<option value={CUSTOM_MAGPIE_GROUP}>Custom group or model…</option>
				</SelectControl>
			</Field>
			{vm.magpiePreset === CUSTOM_MAGPIE_GROUP && (
				<Field label="Custom Magpie group" htmlFor="magpie-custom-group">
					<Input
						id="magpie-custom-group"
						autoComplete="off"
						value={vm.customMagpieGroup}
						onChange={(e) => vm.setCustomMagpieGroup(e.target.value)}
						placeholder="group/gemini-decision or provider/model"
						disabled={Boolean(vm.busy)}
					/>
				</Field>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					loading={vm.busy === "save"}
					disabled={!vm.canSave || Boolean(vm.busy)}
					onClick={() => void vm.act("save")}
				>
					{vm.busy === "save" ? "Saving…" : "Save Magpie settings"}
				</Button>
				<Button
					variant="outline"
					loading={vm.busy === "test"}
					disabled={!data?.configured || vm.dirty || Boolean(vm.busy)}
					onClick={() => void vm.act("test")}
				>
					{vm.busy === "test" ? "Testing…" : "Test connection"}
				</Button>
				<Button
					variant="ghost"
					disabled={Boolean(vm.busy) || !data}
					onClick={() => void vm.act("retry")}
				>
					Retry failed evaluations
				</Button>
			</div>
		</>
	);
}

export function AiSettingsPage() {
	const vm = useAiSettingsViewModel(),
		data = vm.settings.data;
	const statusBadge = !data?.configured
		? "Not configured"
		: data.mode === "magpie"
			? `Magpie · ${data.magpieGroup}`
			: "Configured · ••••••••";
	const testBadge = testBadgeProps(data);

	return (
		<div className="space-y-4">
			<PageHeader
				title="AI Settings"
				description="Jev classifies whether watched PRs need human intervention."
			/>
			{Boolean(vm.settings.error) && (
				<AlertBanner variant="error">{vm.settings.error}</AlertBanner>
			)}
			<LayerCard className="max-w-3xl space-y-4">
				<div className="flex flex-wrap items-center gap-2">
					<h2 className="font-semibold">Jev connection</h2>
					<Badge
						tone={data?.configured ? "neutral" : "warning"}
						variant="soft"
						dot={!data?.configured}
					>
						{statusBadge}
					</Badge>
					<Badge
						tone={testBadge.tone}
						variant={testBadge.variant}
						dot={testBadge.dot}
					>
						{testBadge.label}
					</Badge>
				</div>
				<SegmentControl
					appearance="surface"
					legend="Connection mode"
					value={vm.mode}
					onValueChange={(next) => vm.selectMode(next as AiMode)}
					disabled={Boolean(vm.busy)}
					options={[
						{ value: "api_key", label: "API key" },
						{ value: "magpie", label: "Magpie" },
					]}
				/>
				{vm.mode === "api_key" ? (
					<ApiKeySection vm={vm} data={data} />
				) : (
					<MagpieSection vm={vm} data={data} />
				)}
				<ConnectionFeedback vm={vm} data={data} />
				<p className="text-xs text-basalt-muted-foreground">
					{data?.mode === "magpie"
						? `Route: ${data.magpieGroup} · Gateway: ${data.magpieUrl}`
						: `Model: ${data?.model ?? "—"}`}{" "}
					· Rubric: {data?.rubric ?? "—"}
					{data?.testedAt
						? ` · Last tested: ${new Date(data.testedAt).toLocaleString()}`
						: ""}
				</p>
				<p className="text-xs text-basalt-muted-foreground">
					Connection tests use synthetic data and do not reclassify PRs. Changed
					facts or policy instructions automatically queue a new evaluation;
					unchanged facts reuse the saved result. Confidence describes the
					model's distribution, not accuracy.
				</p>
			</LayerCard>
			<AiRulesEditor />
		</div>
	);
}
