import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Field,
	Input,
} from "@nocoo/basalt";
import { Toggle } from "@nocoo/basalt/components/toggle";
import { AlertBanner } from "@/components/AlertBanner";
import { EntityAvatar } from "@/components/EntityAvatar";
import { TagPicker } from "@/components/TagPicker";
import type { Developer, Tag, Team } from "@/models/entities";
import { useDeveloperEditViewModel } from "@/viewmodels/useDeveloperEditViewModel";
import type { DeveloperDraft } from "@/viewmodels/useDevelopersViewModel";

export type { DeveloperDraft };

export type DeveloperDialogProps = {
	/** `null` means this is a create, not an edit. */
	developer: Developer | null;
	teams: Team[];
	tags: Tag[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSubmit: (draft: DeveloperDraft) => Promise<void>;
	onCreateTag: (name: string) => Promise<string>;
};

/**
 * Create or edit one developer: identity, avatar, teams and tags.
 *
 * One component for both, because the fields are identical — a separate "add"
 * form would drift, and the old inline one already had, offering neither an
 * avatar nor a team.
 */
export function DeveloperDialog({
	developer,
	teams,
	tags,
	open,
	onOpenChange,
	onSubmit,
	onCreateTag,
}: DeveloperDialogProps) {
	const vm = useDeveloperEditViewModel(developer, onSubmit, () =>
		onOpenChange(false),
	);
	const creating = developer === null;

	return (
		<Dialog
			open={open}
			// Closing is blocked while a save is in flight: letting it through
			// would resolve onto whichever entity the user opened next.
			onOpenChange={(next) => {
				if (!vm.busy) {
					onOpenChange(next);
				}
			}}
		>
			<DialogContent className="max-h-[85vh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>
						{creating ? "Add developer" : "Edit developer"}
					</DialogTitle>
					<DialogDescription>
						The alias drives identity matching; changing it re-runs scoring.
					</DialogDescription>
				</DialogHeader>

				<div className="flex items-center gap-3">
					<EntityAvatar
						name={vm.draft.name}
						avatarUrl={vm.draft.avatarUrl}
						size="lg"
					/>
					<p className="text-xs text-basalt-muted-foreground">
						Falls back to an initial on a colour derived from the name.
					</p>
				</div>

				<div className="flex flex-col gap-4">
					<Field label="Name">
						<Input
							value={vm.draft.name}
							placeholder="Display name"
							onChange={(e) => vm.setField("name", e.target.value)}
						/>
					</Field>
					<Field label="Alias">
						<Input
							value={vm.draft.alias}
							placeholder="ada"
							onChange={(e) => vm.setField("alias", e.target.value)}
						/>
					</Field>
					<Field label="Avatar URL">
						<Input
							value={vm.draft.avatarUrl}
							placeholder="https://…"
							onChange={(e) => vm.setField("avatarUrl", e.target.value)}
						/>
					</Field>

					{teams.length > 0 ? (
						<fieldset className="flex flex-col gap-1.5">
							<legend className="text-sm font-medium">Teams</legend>
							<div className="flex flex-wrap gap-2">
								{teams.map((t) => {
									const on = vm.draft.teamIds.includes(t.id);
									return (
										<Toggle
											type="button"
											key={t.id}
											variant="outline"
											size="sm"
											pressed={on}
											disabled={vm.busy}
											onPressedChange={() => vm.toggleTeam(t.id)}
											className="h-auto min-h-8 max-w-full gap-1.5 whitespace-normal py-1.5 text-left [overflow-wrap:anywhere]"
										>
											<EntityAvatar
												name={t.name}
												avatarUrl={t.avatarUrl}
												size="sm"
											/>
											{t.name}
										</Toggle>
									);
								})}
							</div>
						</fieldset>
					) : null}

					<fieldset className="flex flex-col gap-1.5">
						<legend className="text-sm font-medium">Tags</legend>
						<TagPicker
							tags={tags}
							selected={vm.draft.tagIds}
							onToggle={vm.toggleTag}
							disabled={vm.busy}
							onCreate={async (name) => {
								vm.selectTag(await onCreateTag(name));
							}}
						/>
					</fieldset>
				</div>

				{vm.error ? (
					<AlertBanner variant="error">{vm.error}</AlertBanner>
				) : null}

				<DialogFooter>
					<Button
						variant="outline"
						disabled={vm.busy}
						onClick={() => onOpenChange(false)}
					>
						Cancel
					</Button>
					<Button disabled={vm.busy} onClick={() => void vm.save()}>
						{vm.busy ? "Saving…" : creating ? "Create" : "Save"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
