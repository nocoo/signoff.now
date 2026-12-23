import {
	Badge,
	Button,
	LayerCard,
	Sheet,
	SheetClose,
	SheetContent,
	SheetDescription,
	SheetTitle,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@nocoo/basalt";
import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@nocoo/basalt/components/accordion";
import {
	ArrowRight,
	ExternalLink,
	Eye,
	EyeOff,
	GitBranch,
	GitPullRequest,
	MessageSquare,
	ScanLine,
	ShieldCheck,
	X,
} from "@nocoo/basalt/icons";
import type { DataSource } from "@signoff/domain/insights";
import { isWatched } from "@signoff/domain/monitoring";
import {
	approvalCount,
	type Build,
	type PullRequest,
	pullUrl,
} from "@signoff/domain/workbench";
import {
	Component,
	type ComponentType,
	type ErrorInfo,
	lazy,
	type ReactNode,
	type RefObject,
	Suspense,
} from "react";
import { AlertBanner } from "@/components/AlertBanner";
import { EmptyState } from "@/components/EmptyState";
import { EntityAvatar, EntityLabel } from "@/components/EntityAvatar";
import { Skeleton } from "@/components/Skeleton";
import { duration, type PullRow, relativeTime } from "@/models/workbench";
import { FollowAuthorButton } from "./FollowAuthorButton";
import {
	CHECK_LABELS,
	CheckIcon,
	LifecycleBadge,
	ReadinessBadge,
	StageBar,
	StageLegend,
} from "./WorkbenchStatus";

function PlainPullDescription({ description }: { description: string }) {
	return (
		<p className="min-w-0 whitespace-pre-wrap break-words text-sm leading-6 text-basalt-muted-foreground">
			{description || "No description provided."}
		</p>
	);
}

export function loadPullDescription(
	importer: () => Promise<{
		PullDescription: ComponentType<{ description: string; sourceUrl: string }>;
	}> = () => import("./PullDescription"),
) {
	return importer()
		.then((m) => ({ default: m.PullDescription }))
		.catch(() => ({ default: PlainPullDescription }));
}

class DescriptionErrorBoundary extends Component<
	{ description: string; children: ReactNode },
	{ failed: boolean }
> {
	override state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	override componentDidUpdate(prevProps: { description: string }) {
		if (prevProps.description !== this.props.description && this.state.failed) {
			this.setState({ failed: false });
		}
	}

	override componentDidCatch(_error: Error, _info: ErrorInfo) {
		/* Fall back to plain-text description without unmounting the sheet. */
	}

	override render() {
		if (this.state.failed) {
			return <PlainPullDescription description={this.props.description} />;
		}
		return this.props.children;
	}
}

const PullDescription = lazy(() => loadPullDescription());

export function PullDetailSheet({
	row,
	missing,
	onClose,
	returnFocus,
	onScan,
	canScan,
	busy,
	onToggleWatch,
	loading = false,
	error,
	onRetry,
	refreshing = false,
}: {
	row: PullRow | null;
	missing: boolean;
	onClose: () => void;
	returnFocus: RefObject<HTMLElement | null>;
	onScan: () => void;
	canScan: boolean;
	busy: boolean;
	onToggleWatch?: () => void;
	loading?: boolean;
	error?: string | null;
	onRetry?: () => void;
	refreshing?: boolean;
}) {
	return (
		<Sheet
			open={Boolean(row) || missing || loading || Boolean(error)}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<SheetContent
				className="w-full gap-0 p-0 sm:w-[740px] lg:w-[800px]"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					const target = returnFocus.current?.isConnected
						? returnFocus.current
						: document.querySelector<HTMLElement>("main");
					target?.focus();
				}}
			>
				{row ? (
					<PullDetail
						key={row.pull.id}
						row={row}
						onScan={onScan}
						canScan={canScan}
						busy={busy}
						onToggleWatch={onToggleWatch}
						loading={loading}
						error={error}
						onRetry={onRetry}
						refreshing={refreshing}
					/>
				) : loading ? (
					<PullDetailSkeleton />
				) : error && !missing ? (
					<div className="px-5 py-6 sm:px-6">
						<SheetTitle>Unable to load PR details</SheetTitle>
						<SheetDescription className="mt-2">
							The saved PR could not be read. Retry to load its details.
						</SheetDescription>
						<AlertBanner variant="error" className="mt-6">
							{error}
						</AlertBanner>
						<Button
							className="mt-4"
							variant="outline"
							disabled={refreshing}
							onClick={onRetry}
							aria-label="Retry PR details"
						>
							Try again
						</Button>
					</div>
				) : (
					<div className="px-5 py-6 sm:px-6">
						<SheetTitle>Pull request unavailable</SheetTitle>
						<SheetDescription className="mt-2">
							This PR is no longer in the current snapshot.
						</SheetDescription>
						<EmptyState
							className="mt-6"
							icon={GitPullRequest}
							title="PR not found"
							description="The project may have been removed or its source changed."
							action={
								<SheetClose asChild>
									<Button variant="outline">Back to pull requests</Button>
								</SheetClose>
							}
						/>
					</div>
				)}
			</SheetContent>
		</Sheet>
	);
}

function PullDetailSkeleton() {
	return (
		<>
			<div className="space-y-4 border-b border-basalt-border px-5 py-5 sm:px-6">
				<SheetTitle className="sr-only">Loading PR details</SheetTitle>
				<SheetDescription className="sr-only">
					Reading the saved snapshot.
				</SheetDescription>
				<div className="flex items-center justify-between gap-3">
					<div className="flex items-center gap-2">
						<Skeleton className="h-4 w-14" />
						<Skeleton className="h-5 w-24" />
					</div>
					<SheetClose asChild>
						<Button
							variant="ghost"
							size="icon"
							aria-label="Close pull request details"
						>
							<X className="h-4 w-4" aria-hidden />
						</Button>
					</SheetClose>
				</div>
				<Skeleton className="h-6 w-5/6" />
				<Skeleton className="h-3 w-2/3" />
				<div className="flex items-center justify-between gap-4">
					<div className="flex items-center gap-2">
						<Skeleton className="h-7 w-7 overflow-hidden rounded-full" />
						<Skeleton className="h-3 w-28" />
					</div>
					<Skeleton className="h-8 w-32" />
				</div>
				<Skeleton className="h-3 w-3/5" />
			</div>
			<div
				className="flex gap-6 border-b border-basalt-border px-5 py-3 sm:px-6"
				aria-hidden="true"
			>
				<Skeleton className="h-4 w-16" />
				<Skeleton className="h-4 w-28" />
				<Skeleton className="h-4 w-16" />
			</div>
			<div
				role="status"
				aria-label="Loading PR details"
				className="space-y-6 overflow-hidden px-5 py-6 sm:px-6"
			>
				<div className="space-y-4 rounded-md border border-basalt-border p-4">
					<Skeleton className="h-4 w-32" />
					<Skeleton className="h-3 w-5/6" />
					<Skeleton className="h-3 w-2/3" />
					<Skeleton className="h-7 w-28" />
				</div>
				<div className="space-y-3">
					<Skeleton className="h-4 w-28" />
					<Skeleton className="h-2 w-full" />
					<Skeleton className="h-3 w-1/3" />
				</div>
				<div className="space-y-3">
					<Skeleton className="h-4 w-32" />
					<Skeleton className="h-3 w-full" />
					<Skeleton className="h-3 w-full" />
					<Skeleton className="h-3 w-3/4" />
				</div>
			</div>
		</>
	);
}

function WatchButton({
	row,
	busy,
	onToggleWatch,
}: {
	row: PullRow;
	busy: boolean;
	onToggleWatch?: () => void;
}) {
	const watching = row.watching ?? isWatched(row.observation);
	if (
		!onToggleWatch ||
		(row.pull.state !== "open" && !watching && !isWatched(row.observation))
	)
		return null;
	return (
		<Button
			variant={watching ? "outline" : "default"}
			size="sm"
			disabled={busy || row.watchPending}
			aria-busy={Boolean(row.watchPending)}
			onClick={onToggleWatch}
		>
			{watching ? (
				<EyeOff className="h-3.5 w-3.5" aria-hidden />
			) : (
				<Eye className="h-3.5 w-3.5" aria-hidden />
			)}
			{watching
				? "Stop watching"
				: row.watchPending && isWatched(row.observation)
					? "Stopping…"
					: "Add to watch list"}
		</Button>
	);
}

function PullDetail({
	row,
	onScan,
	canScan,
	busy,
	onToggleWatch,
	loading,
	error,
	onRetry,
	refreshing,
}: {
	row: PullRow;
	onScan: () => void;
	canScan: boolean;
	busy: boolean;
	onToggleWatch?: () => void;
	loading?: boolean;
	error?: string | null;
	onRetry?: () => void;
	refreshing?: boolean;
}) {
	const { pull, project, readiness, progress } = row;
	const checksAt =
		pull.checksObservedAt === null
			? null
			: (pull.checksObservedAt ?? pull.observedAt);
	return (
		<>
			{error ? (
				<AlertBanner variant="error">
					{error} Showing the last available PR data.
					<Button
						className="ml-2"
						variant="outline"
						size="sm"
						disabled={refreshing}
						onClick={onRetry}
						aria-label="Retry PR details"
					>
						Retry
					</Button>
				</AlertBanner>
			) : null}
			<div className="space-y-4 border-b border-basalt-border px-5 py-5 sm:px-6">
				<div className="flex items-center justify-between gap-3">
					<div className="flex flex-wrap items-center gap-2">
						<span className="font-mono text-sm text-basalt-muted-foreground">
							#{pull.number}
						</span>
						<LifecycleBadge pull={pull} />
						<ReadinessBadge readiness={readiness} project={project} />
						{project.source === "demo" ? <Badge>Sample PR</Badge> : null}
					</div>
					<SheetClose asChild>
						<Button
							variant="ghost"
							size="icon"
							className="shrink-0"
							aria-label="Close pull request details"
						>
							<X className="h-4 w-4" aria-hidden />
						</Button>
					</SheetClose>
				</div>
				<SheetTitle className="pr-4 text-xl leading-7">{pull.title}</SheetTitle>
				<SheetDescription>
					{project.organization} / {project.projectKey} / {pull.repository.name}{" "}
					<span className="mx-1" aria-hidden>
						·
					</span>{" "}
					{project.provider === "ado" ? "Azure DevOps" : "GitHub"}{" "}
				</SheetDescription>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex flex-wrap items-center gap-3">
						<EntityLabel
							name={pull.author.name}
							avatarUrl={pull.author.avatarUrl}
							source={project.source}
							size="sm"
							className="text-xs"
							secondary={`Opened ${relativeTime(pull.createdAt)}`}
						/>
						<FollowAuthorButton project={project} author={pull.author} />
					</div>
					<div className="flex items-center gap-2">
						<WatchButton row={row} busy={busy} onToggleWatch={onToggleWatch} />
						{project.source !== "demo" ? (
							<Button variant="outline" size="sm" asChild>
								<a
									href={pullUrl(project, pull)}
									target="_blank"
									rel="noopener noreferrer"
								>
									View source
									<ExternalLink className="h-3.5 w-3.5" aria-hidden />
								</a>
							</Button>
						) : null}
						<Button
							variant="outline"
							size="sm"
							onClick={onScan}
							disabled={!canScan || busy}
						>
							<ScanLine className="h-3.5 w-3.5" aria-hidden />
							{busy ? "Refreshing…" : "Refresh checks"}
						</Button>
					</div>
				</div>
				<div className="flex min-w-0 items-start gap-2 text-xs text-basalt-muted-foreground">
					<GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
					<code className="min-w-0 break-all">{pull.sourceBranch}</code>
					<ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
					<code className="shrink-0">{pull.targetBranch}</code>
				</div>
			</div>
			<Tabs defaultValue="overview" className="flex min-h-0 flex-1 flex-col">
				<TabsList
					className="w-full shrink-0 justify-start px-5 sm:px-6"
					aria-label="Pull request details"
				>
					<TabsTrigger value="overview">Overview</TabsTrigger>
					<TabsTrigger value="checks">
						Checks & builds{" "}
						<span className="ml-1.5 text-xs text-basalt-muted-foreground">
							{pull.policies.length + pull.builds.length}
						</span>
					</TabsTrigger>
					<TabsTrigger value="activity">Activity</TabsTrigger>
				</TabsList>
				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-6 sm:px-6">
					<TabsContent value="overview" className="space-y-5 pt-4">
						<LayerCard padding="none" outlined>
							<LayerCard.Header>
								<h3 className="text-xs font-medium uppercase tracking-wider">
									Next action
								</h3>
								<ReadinessBadge readiness={readiness} project={project} />
							</LayerCard.Header>
							<LayerCard.Well>
								<p className="text-base font-semibold leading-6">
									{readiness.nextAction}
								</p>
								<p className="mt-2 text-xs text-basalt-muted-foreground">
									{readiness.kind === "conflict"
										? "Provider merge conflict · Not sent to Jev."
										: readiness.kind === "skipped"
											? "Non-main target branch · Not sent to Jev."
											: "Jev classification · Provider merge requirements remain authoritative."}
								</p>
								{Boolean(readiness.error) && (
									<AlertBanner variant="error" className="mt-3">
										{readiness.error}
									</AlertBanner>
								)}
								{readiness.current !== null && (
									<p className="mt-2 break-all text-xs text-basalt-muted-foreground">
										{readiness.current.model} · {readiness.current.rubric} ·{" "}
										{new Date(readiness.current.evaluatedAt).toLocaleString()} ·
										Confidence {Math.round(readiness.current.confidence * 100)}%
										(not accuracy)
									</p>
								)}
								{readiness.previous !== null && (
									<p className="mt-2 text-xs text-basalt-muted-foreground">
										Previous result (not current): {readiness.previous.kind} ·{" "}
										{new Date(readiness.previous.evaluatedAt).toLocaleString()}
									</p>
								)}
							</LayerCard.Well>
						</LayerCard>
						<section aria-label="Build progress">
							<div className="mb-3 flex items-center justify-between">
								<h3 className="text-sm font-semibold">Build progress</h3>
								<span className="text-xs tabular-nums text-basalt-muted-foreground">
									{progress.stagesTotal
										? `${progress.stagesPassed.toLocaleString()} / ${progress.stagesTotal.toLocaleString()} stages passed`
										: "No stages reported"}
								</span>
							</div>
							<div className="space-y-3">
								{pull.builds.length === 0 ? (
									<p className="text-xs text-basalt-muted-foreground">
										No build runs reported for this PR.
									</p>
								) : null}
								{pull.builds.map((build) => (
									<LayerCard key={build.id} padding="sm">
										<div className="mb-3 flex items-center justify-between gap-3">
											<span className="flex min-w-0 items-center gap-2 text-xs font-medium">
												<CheckIcon state={build.state} />
												{build.name}
												{!build.required ? (
													<Badge className="text-[11px]">Advisory</Badge>
												) : null}
											</span>
											<span className="shrink-0 text-[11px] text-basalt-muted-foreground">
												{CHECK_LABELS[build.state]}
											</span>
										</div>
										<StageBar builds={[build]} />
									</LayerCard>
								))}
							</div>
							<div className="mt-3">
								<StageLegend />
							</div>
						</section>
						<Reviewers pull={pull} source={project.source} />
						<section>
							<h3 className="mb-3 text-sm font-semibold">About this change</h3>
							{loading ? (
								<div
									role="status"
									aria-label="Loading the full description"
									className="space-y-2.5 py-1"
								>
									<Skeleton className="h-3 w-full" />
									<Skeleton className="h-3 w-11/12" />
									<Skeleton className="h-3 w-3/4" />
								</div>
							) : (
								<DescriptionErrorBoundary description={pull.description}>
									<Suspense fallback={<Skeleton className="h-16 w-full" />}>
										<PullDescription
											description={pull.description}
											sourceUrl={pullUrl(project, pull)}
										/>
									</Suspense>
								</DescriptionErrorBoundary>
							)}
							<div className="mt-3 flex flex-wrap items-center gap-2">
								{pull.labels.map((label) => (
									<Badge key={label}>{label}</Badge>
								))}
							</div>
							<div className="mt-4 flex flex-wrap items-center gap-4 text-xs tabular-nums text-basalt-muted-foreground">
								<span>
									{pull.filesChanged === null
										? "File count unavailable"
										: `${pull.filesChanged.toLocaleString()} files changed`}
								</span>
								<span className="font-mono text-basalt-success">
									{pull.additions === null
										? ""
										: `+${pull.additions.toLocaleString()}`}
								</span>
								<span className="font-mono text-basalt-danger">
									{pull.deletions === null
										? ""
										: `−${pull.deletions.toLocaleString()}`}
								</span>
								{pull.additions === null && pull.deletions === null ? (
									<span>Line changes unavailable</span>
								) : null}
								<span className="inline-flex items-center gap-1.5">
									<MessageSquare className="h-3.5 w-3.5" aria-hidden />
									{pull.comments === null
										? "Comments unavailable"
										: `${pull.comments.toLocaleString()} comments`}
								</span>
							</div>
						</section>
					</TabsContent>
					<TabsContent value="checks" className="space-y-6 pt-4">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<h3 className="flex items-center gap-2 text-sm font-semibold">
								<ShieldCheck className="h-4 w-4" aria-hidden />
								{checksAt === null
									? "Checks not collected"
									: `${progress.checksPassed.toLocaleString()} / ${progress.checksTotal.toLocaleString()} required checks passed`}
							</h3>
							<span className="text-xs text-basalt-muted-foreground">
								{checksAt === null
									? "Awaiting collection"
									: `Checked ${relativeTime(checksAt)}`}
							</span>
						</div>
						{checksAt === null ? (
							<AlertBanner>
								Add this PR to the shared watch list to collect its checks.
							</AlertBanner>
						) : pull.coverage === "partial" ? (
							<AlertBanner variant="warning">
								Some check results are unavailable. Refresh these checks to
								verify readiness.
								{pull.collectionIssues?.length ? (
									<ul className="mt-2 list-disc space-y-1 pl-4">
										{pull.collectionIssues.map((issue) => (
											<li key={issue} className="break-words">
												{issue}
											</li>
										))}
									</ul>
								) : null}
							</AlertBanner>
						) : null}
						<section aria-label="Policies">
							<h3 className="mb-3 text-sm font-semibold">
								Policies{" "}
								<span className="ml-1 tabular-nums text-basalt-muted-foreground">
									{pull.policies.length.toLocaleString()}
								</span>
							</h3>
							<LayerCard padding="none">
								<div className="divide-y divide-basalt-border">
									{pull.policies.map((policy) => (
										<div
											key={policy.id}
											className="flex items-start gap-3 p-3.5"
										>
											<CheckIcon state={policy.state} className="mt-0.5" />
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-2">
													<span className="text-xs font-medium">
														{policy.name}
													</span>
													<Badge
														variant={policy.required ? "outline" : "soft"}
														className="text-[11px]"
													>
														{policy.required ? "Required" : "Advisory"}
													</Badge>
													<span className="text-[11px] text-basalt-muted-foreground">
														{policy.expired
															? "Build Expired"
															: CHECK_LABELS[policy.state]}
													</span>
												</div>
												<p className="mt-1 text-xs leading-5 text-basalt-muted-foreground">
													{policy.detail}
												</p>
												<EntityLabel
													name={policy.owner}
													size="xs"
													className="mt-1 text-[11px] text-basalt-muted-foreground"
												/>
											</div>
										</div>
									))}
								</div>
							</LayerCard>
						</section>
						<section aria-label="Build pipelines">
							<h3 className="mb-3 text-sm font-semibold">
								Builds & stages{" "}
								<span className="ml-1 text-basalt-muted-foreground">
									{pull.builds.length}
								</span>
							</h3>
							<Accordion
								type="multiple"
								defaultValue={pull.builds.map((build) => build.id)}
								className="space-y-3"
							>
								{pull.builds.map((build) => (
									<BuildPipeline
										key={build.id}
										build={build}
										href={
											project.source === "cli" && project.provider === "ado"
												? `https://dev.azure.com/${encodeURIComponent(project.organization)}/${encodeURIComponent(project.projectKey)}/_build/results?buildId=${build.number}`
												: undefined
										}
									/>
								))}
							</Accordion>
						</section>
					</TabsContent>
					<TabsContent value="activity" className="pt-4">
						<h3 className="mb-5 text-sm font-semibold">Recent activity</h3>
						{pull.activity.length === 0 ? (
							<p className="text-sm text-basalt-muted-foreground">
								No activity timeline in this snapshot. Open the PR in Azure
								DevOps for its full history.
							</p>
						) : null}
						<ol className="space-y-5">
							{[...pull.activity]
								.sort((a, b) => b.at - a.at)
								.map((event) => (
									<li key={event.id} className="flex items-start gap-3">
										<EntityAvatar name={event.actor} size="sm" />
										<div className="min-w-0 flex-1 border-b border-basalt-border pb-5">
											<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
												<span className="text-xs font-semibold">
													{event.actor}
												</span>
												<time
													dateTime={new Date(event.at * 1000).toISOString()}
													className="text-[11px] text-basalt-muted-foreground"
												>
													{relativeTime(event.at)}
												</time>
											</div>
											<p className="mt-2 text-sm">{event.title}</p>
											<p className="mt-1 text-xs leading-5 text-basalt-muted-foreground">
												{event.detail}
											</p>
										</div>
									</li>
								))}
						</ol>
					</TabsContent>
				</div>
			</Tabs>
			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-basalt-border px-5 py-3 text-[11px] text-basalt-muted-foreground sm:px-6">
				<span>
					{project.source === "demo"
						? "Sample data · approvals and failures require attention"
						: "Collected from the project source"}
				</span>
				<span>
					{checksAt === null
						? "Checks not collected"
						: `Checks collected ${relativeTime(checksAt)}`}
				</span>
			</div>
		</>
	);
}

function Reviewers({
	pull,
	source,
}: {
	pull: PullRequest;
	source: DataSource;
}) {
	const votes = {
		approved: { label: "Approved", tone: "success" },
		changes_requested: { label: "Changes requested", tone: "danger" },
		pending: { label: "Pending", tone: "warning" },
		commented: { label: "Commented", tone: "neutral" },
	} as const;
	return (
		<section aria-label="Reviewers">
			<div className="mb-3 flex items-center justify-between">
				<h3 className="text-sm font-semibold">Reviewers</h3>
				<span className="text-xs text-basalt-muted-foreground">
					{approvalCount(pull)} / {pull.requiredApprovals} approvals
				</span>
			</div>
			<LayerCard padding="none">
				<div className="divide-y divide-basalt-border">
					{pull.reviewers.map((reviewer) => (
						<div
							key={reviewer.id}
							className="flex flex-wrap items-center justify-between gap-3 p-3.5"
						>
							<EntityLabel
								name={reviewer.name}
								avatarUrl={reviewer.avatarUrl}
								source={source}
								size="sm"
								className="text-xs"
								secondary={
									reviewer.required ? "Required reviewer" : "Optional reviewer"
								}
							/>
							<Badge tone={votes[reviewer.vote].tone}>
								{votes[reviewer.vote].label}
							</Badge>
						</div>
					))}
				</div>
			</LayerCard>
		</section>
	);
}

function BuildPipeline({ build, href }: { build: Build; href?: string }) {
	return (
		<LayerCard padding="none">
			<AccordionItem value={build.id} className="border-0">
				<AccordionTrigger className="px-4 py-3.5 hover:no-underline">
					<span className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left">
						<CheckIcon state={build.state} />
						<span className="text-sm font-semibold">{build.name}</span>
						<span className="font-mono text-[11px] text-basalt-muted-foreground">
							#{build.number}
						</span>
						<Badge
							variant={build.required ? "outline" : "soft"}
							className="text-[11px]"
						>
							{build.required ? "Required" : "Advisory"}
						</Badge>
						<span className="ml-auto mr-2 text-xs font-normal text-basalt-muted-foreground">
							{CHECK_LABELS[build.state]}
						</span>
					</span>
				</AccordionTrigger>
				<AccordionContent className="pb-0">
					<div className="px-4 pb-4">
						<StageBar builds={[build]} />
						{build.stages.length === 0 ? (
							<p className="mt-2 text-xs text-basalt-muted-foreground">
								Stage details are unavailable for this run.
							</p>
						) : null}
						{href ? (
							<Button
								asChild
								variant="link"
								size="sm"
								className="mt-2 h-auto p-0 text-xs"
							>
								<a href={href} target="_blank" rel="noreferrer">
									Open build in Azure DevOps{" "}
									<ExternalLink className="h-3 w-3" aria-hidden />
								</a>
							</Button>
						) : null}
					</div>
					<ol className="divide-y divide-basalt-border border-t border-basalt-border">
						{build.stages.map((stage, index) => (
							<li key={stage.id} className="flex items-start gap-3 px-4 py-3">
								<span className="w-4 pt-0.5 text-[11px] tabular-nums text-basalt-muted-foreground">
									{index + 1}
								</span>
								<CheckIcon state={stage.state} className="mt-0.5" />
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-2">
										<span className="text-xs font-medium">{stage.name}</span>
										<span className="text-[11px] text-basalt-muted-foreground">
											{CHECK_LABELS[stage.state]}
										</span>
										{!stage.required ? (
											<Badge className="text-[11px]">Advisory</Badge>
										) : null}
									</div>
									<p className="mt-1 text-xs leading-5 text-basalt-muted-foreground">
										{stage.detail}
									</p>
									<EntityLabel
										name={stage.owner}
										size="xs"
										className="mt-1 text-[11px] text-basalt-muted-foreground"
									/>
								</div>
								<span className="shrink-0 pt-0.5 font-mono text-[11px] text-basalt-muted-foreground">
									{duration(stage.durationSeconds)}
								</span>
							</li>
						))}
					</ol>
				</AccordionContent>
			</AccordionItem>
		</LayerCard>
	);
}
