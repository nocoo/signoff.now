import {
	Sidebar as BasaltSidebar,
	SidebarBrand,
	SidebarFooter,
	SidebarGroup,
	SidebarHeader,
	SidebarItem,
	SidebarNav,
	SidebarSearch,
	SidebarToggle,
} from "@nocoo/basalt";
import { useSidebar } from "@nocoo/basalt/components/sidebar";
import {
	Activity,
	FolderGit2,
	GitBranch,
	GitPullRequest,
	Layers3,
	LayoutDashboard,
	ListOrdered,
	Network,
	PlugZap,
	Settings,
	ShieldCheck,
	Sparkles,
	Tag,
	Users,
	UsersRound,
} from "@nocoo/basalt/icons";
import { type ElementType, memo, type ReactNode, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { type NavGroupDef, visibleNavGroups } from "@/lib/navigation";
import { cn } from "@/lib/utils";
import { useWorkbench } from "@/viewmodels/WorkbenchProvider";
import { CollectionStatus } from "@/views/workbench/CollectionStatus";
import { NetworkActivity } from "@/views/workbench/NetworkActivity";
import { PrSearchDialog } from "@/views/workbench/PrSearchDialog";

const ICON_MAP: Record<string, ElementType> = {
	Layers3,
	GitPullRequest,
	FolderGit2,
	LayoutDashboard,
	ListOrdered,
	Network,
	Users,
	UsersRound,
	Tag,
	GitBranch,
	Activity,
	PlugZap,
	Settings,
	ShieldCheck,
	Sparkles,
};

type NavItem = {
	href: string;
	label: string;
	icon: ElementType;
	end?: boolean;
};

function resolveGroup(def: NavGroupDef) {
	return {
		...def,
		items: def.items.map((item) => ({
			...item,
			icon: ICON_MAP[item.icon] ?? Settings,
		})),
	};
}

function isActivePath(pathname: string, item: NavItem): boolean {
	if (item.end || item.href === "/") return pathname === item.href;
	return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

const SidebarQuickSearch = memo(
	({
		source,
		registerShortcut = true,
	}: {
		source: "cli" | "demo";
		registerShortcut?: boolean;
	}) => {
		const [searchOpen, setSearchOpen] = useState(false);
		return (
			<>
				<SidebarSearch
					shortcut="⌘K"
					registerShortcut={registerShortcut}
					aria-label="Quick search cached PRs"
					onClick={() => setSearchOpen(true)}
				>
					Search PRs…
				</SidebarSearch>
				{searchOpen ? (
					<PrSearchDialog
						open={searchOpen}
						onOpenChange={setSearchOpen}
						source={source}
					/>
				) : null}
			</>
		);
	},
);

export function Sidebar({
	admin = false,
	tenantSwitcher,
	resizable,
	onToggle,
	onNavigate,
	className,
}: {
	admin?: boolean;
	tenantSwitcher?: ReactNode;
	resizable?: boolean;
	onToggle?: () => void;
	onNavigate?: () => void;
	className?: string;
}) {
	const { railCollapsed } = useSidebar();
	const GROUPS = visibleNavGroups(admin).map(resolveGroup);
	const { pathname } = useLocation();
	const navigate = useNavigate();
	const workbench = useWorkbench();
	const go = (href: string) => {
		void navigate(
			href === "/prs"
				? workbench.pullsHref
				: `${href}?source=${workbench.filter.source === "demo" ? "sample" : "live"}`,
		);
		onNavigate?.();
	};

	return (
		<BasaltSidebar resizable={resizable} className={className}>
			<SidebarHeader>
				<SidebarBrand
					logo={
						<img src="/logo-64.png" alt="signoff.now" width={24} height={24} />
					}
					name="signoff"
					version={`v${__APP_VERSION__}`}
					action={
						<SidebarToggle
							mode={onNavigate ? "dismiss" : "toggle"}
							onDismiss={onToggle}
						/>
					}
				/>
			</SidebarHeader>

			<SidebarNav>
				<SidebarQuickSearch
					source={workbench.filter.source}
					registerShortcut={!onNavigate}
				/>
				{GROUPS.map((group) => (
					<SidebarGroup key={group.label} label={group.label} defaultOpen>
						{group.items.map((item) => {
							const Icon = item.icon;
							return (
								<SidebarItem
									key={item.href}
									active={isActivePath(pathname, item)}
									icon={
										<Icon className="h-4 w-4" aria-hidden strokeWidth={1.5} />
									}
									label={item.label}
									onClick={() => go(item.href)}
								/>
							);
						})}
					</SidebarGroup>
				))}
			</SidebarNav>
			<SidebarFooter
				className={cn("gap-2 pt-1 pb-2 md:pb-3", !railCollapsed && "px-3")}
			>
				{!railCollapsed && tenantSwitcher}
				{railCollapsed ? (
					<CollectionStatus collapsed />
				) : (
					<div data-slot="sidebar-telemetry" className="flex flex-col gap-1">
						<NetworkActivity />
						<CollectionStatus />
					</div>
				)}
			</SidebarFooter>
		</BasaltSidebar>
	);
}
