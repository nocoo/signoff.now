import { Button, Field } from "@nocoo/basalt";
import { ExternalLink } from "@nocoo/basalt/icons";
import {
	organizationUrl,
	type Project,
	projectUrl,
	repositoryUrl,
} from "@signoff/domain/workbench";
import React, { type ReactNode } from "react";
import { SelectControl } from "@/components/SelectControl";
import type { WorkbenchViewModel } from "@/viewmodels/useWorkbenchViewModel";

export function RepositoryFilters({ vm }: { vm: WorkbenchViewModel }) {
	const scopedProject = vm.projectOptions.find(
		({ project }) => project.id === vm.filter.projectId,
	)?.project;
	const organizationProject = vm.filter.organization
		? vm.projectOptions[0]?.project
		: undefined;
	const selectedRepository = vm.selectedRepository;
	const unavailableRepository =
		!selectedRepository && Boolean(vm.filter.repository);
	return (
		<section aria-label="Repository scope" className="space-y-2">
			<div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1.5fr]">
				<ScopeField
					label="Organization"
					href={
						organizationProject
							? organizationUrl(organizationProject)
							: undefined
					}
				>
					<SelectControl
						value={vm.filter.organization}
						onChange={(organization) => vm.setFilter({ organization })}
						options={[
							{ value: "", label: "All organizations" },
							...vm.organizations.map((organization) => ({
								value: organization,
								label: organization,
							})),
						]}
					/>
				</ScopeField>
				<ScopeField
					label="Project"
					href={scopedProject ? projectUrl(scopedProject) : undefined}
				>
					<SelectControl
						value={vm.filter.projectId}
						onChange={(projectId) => vm.setFilter({ projectId })}
						options={[
							{ value: "", label: "All projects" },
							...vm.projectOptions.map(({ project }) => ({
								value: project.id,
								label: `${project.projectKey}${!vm.filter.organization ? ` · ${project.organization}` : ""}`,
							})),
						]}
					/>
				</ScopeField>
				<div className="min-w-0 sm:col-span-2 lg:col-span-1">
					<ScopeField
						label="Repository"
						href={selectedRepository ? selectedRepository.url : undefined}
					>
						<SelectControl
							value={
								selectedRepository?.key ??
								(unavailableRepository ? "unavailable" : "")
							}
							onChange={vm.selectRepository}
							options={[
								{ value: "", label: "All repositories" },
								...(unavailableRepository
									? [
											{
												value: "unavailable",
												label: "Selected repository unavailable",
												disabled: true,
											},
										]
									: []),
								...vm.repositories.map((repository) => ({
									value: repository.key,
									label: `${repository.name}${!vm.filter.projectId ? ` · ${repository.project.organization} / ${repository.project.projectKey}` : ""}`,
								})),
							]}
						/>
					</ScopeField>
				</div>
			</div>
		</section>
	);
}

function ScopeField({
	label,
	href,
	children,
}: {
	label: string;
	href?: string;
	children: ReactNode;
}) {
	return (
		<div className="relative min-w-0">
			<Field label={label}>{children}</Field>
			{href ? (
				<Button
					asChild
					variant="ghost"
					size="icon"
					className="absolute -top-0.5 right-0 h-5 min-h-0 w-5 min-w-0 text-basalt-muted-foreground"
				>
					<a
						href={href}
						target="_blank"
						rel="noopener noreferrer"
						aria-label={`Open selected ${label.toLowerCase()} (new tab)`}
						title={`Open selected ${label.toLowerCase()} (new tab)`}
					>
						<ExternalLink className="h-3 w-3" aria-hidden />
					</a>
				</Button>
			) : null}
		</div>
	);
}

export function RepositoryScopeLinks({
	project,
	repository,
	organizationOnly = false,
}: {
	project: Project;
	repository?: { id: string | null; name: string };
	organizationOnly?: boolean;
}) {
	const links = [
		["organization", project.organization, organizationUrl(project)],
		...(!organizationOnly
			? [["project", project.projectKey, projectUrl(project)]]
			: []),
		...(repository
			? [["repository", repository.name, repositoryUrl(project, repository)]]
			: []),
	];
	return links.map(([kind, label, href], index) => (
		<React.Fragment key={kind}>
			{index > 0 ? <span aria-hidden> / </span> : null}
			<a
				href={href}
				target="_blank"
				rel="noopener noreferrer"
				aria-label={`Open ${kind} ${label} (new tab)`}
				title={`Open ${kind} ${label} (new tab)`}
				className="rounded-basalt-sm underline-offset-4 hover:text-basalt-primary hover:underline focus-visible:outline-2 focus-visible:outline-basalt-ring"
			>
				{label}
			</a>
		</React.Fragment>
	));
}
