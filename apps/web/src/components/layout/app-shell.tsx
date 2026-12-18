import {
	ContentIsland,
	SegmentControl,
	SidebarDrawer,
	SidebarProvider,
	ThemeToggle,
	toast,
} from "@nocoo/basalt";
import {
	AppHeader,
	AppHeaderMenuButton,
	ProjectLinks,
} from "@nocoo/basalt/components/app-header";
import {
	AppMain,
	AppSkipLink,
	AppShell as BasaltAppShell,
} from "@nocoo/basalt/components/app-shell";
import { Breadcrumbs } from "@nocoo/basalt/components/breadcrumbs";
import { useEffect, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { SelectControl } from "@/components/SelectControl";
import { useIsMobile } from "@/hooks/use-mobile";
import { breadcrumbsFromPathname } from "@/lib/navigation";
import type { PullFilter } from "@/models/workbench";
import { useSession } from "@/viewmodels/SessionProvider";
import { useWorkbench } from "@/viewmodels/WorkbenchProvider";
import { Sidebar } from "./sidebar";

const SIDEBAR_KEY = "signoff-sidebar-collapsed";

function storedSidebarState(): boolean {
	try {
		return localStorage.getItem(SIDEBAR_KEY) === "1";
	} catch {
		return false;
	}
}

function persistSidebarState(collapsed: boolean): void {
	try {
		localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0");
	} catch {
		// Keep the in-memory state when storage is unavailable.
	}
}

export function AppShell() {
	const vm = useWorkbench();
	const isMobile = useIsMobile();
	const location = useLocation();
	const [collapsed, setCollapsed] = useState(storedSidebarState);
	const [mobileOpen, setMobileOpen] = useState(false);
	const menuRef = useRef<HTMLButtonElement>(null);
	const { state, switchTenant } = useSession();
	const session = state.status === "ready" ? state.session : null;
	const admin = session?.admin ?? false;
	const tenantSwitcher =
		session && session.tenants.length > 1 ? (
			<SelectControl
				aria-label="Tenant"
				value={session.tenantId ?? ""}
				onChange={switchTenant}
				className="w-full"
			>
				{session.tenants.map((tenant) => (
					<option key={tenant.id} value={tenant.id}>
						{tenant.name}
					</option>
				))}
			</SelectControl>
		) : undefined;

	const lastWatchFeedbackSeq = useRef(0);
	useEffect(() => setMobileOpen(false), [location.pathname]);
	useEffect(() => {
		toast.dismiss("watch-list-update");
	}, [vm.filter.source]);
	useEffect(() => {
		if (
			vm.feedbackKind !== "watch" ||
			vm.feedbackSeq === 0 ||
			vm.feedbackSeq === lastWatchFeedbackSeq.current
		)
			return;
		const text = [vm.mutationError, vm.notice].filter(Boolean).join(" ");
		if (!text) return;
		lastWatchFeedbackSeq.current = vm.feedbackSeq;
		const content = (
			<span role="status" aria-label="Watch list updates">
				{text}
			</span>
		);
		if (vm.mutationError && vm.notice) {
			toast.warning(content, { id: "watch-list-update" });
		} else if (vm.mutationError) {
			toast.danger(content, { id: "watch-list-update" });
		} else {
			toast.success(content, { id: "watch-list-update" });
		}
	}, [vm.feedbackKind, vm.feedbackSeq, vm.mutationError, vm.notice]);

	const setDesktopCollapsed = (next: boolean) => {
		setCollapsed(next);
		persistSidebarState(next);
	};
	const trail = breadcrumbsFromPathname(location.pathname);
	return (
		<BasaltAppShell className="relative">
			<AppSkipLink>Skip to main content</AppSkipLink>
			{!isMobile ? (
				<SidebarProvider
					collapsed={collapsed}
					onCollapsedChange={setDesktopCollapsed}
				>
					<Sidebar
						collapsed={collapsed}
						admin={admin}
						tenantSwitcher={tenantSwitcher}
					/>
				</SidebarProvider>
			) : (
				<SidebarDrawer
					open={mobileOpen}
					onOpenChange={setMobileOpen}
					id="signoff-navigation"
					returnFocusRef={menuRef}
					title="Navigation"
					description="Choose a page in signoff.now."
				>
					<Sidebar
						collapsed={false}
						admin={admin}
						tenantSwitcher={tenantSwitcher}
						onToggle={() => setMobileOpen(false)}
						onNavigate={() => setMobileOpen(false)}
						resizable={false}
					/>
				</SidebarDrawer>
			)}
			<AppMain tabIndex={-1}>
				<AppHeader
					leading={
						<>
							{isMobile ? (
								<AppHeaderMenuButton
									ref={menuRef}
									aria-controls="signoff-navigation"
									onClick={() => setMobileOpen(true)}
								/>
							) : null}
							<Breadcrumbs
								items={trail}
								className="min-w-0 [&>span]:min-w-0 [&>span>span]:truncate [&_svg]:shrink-0"
							/>
						</>
					}
					actions={
						<>
							<SegmentControl
								legend="Data source"
								className="mr-2 [&>legend]:sr-only [&_[data-slot=segment-control-viewport]]:overflow-visible [&_[data-slot=segment-control-viewport]]:pb-0"
								value={vm.filter.source}
								onValueChange={(source) =>
									vm.setFilter({ source: source as PullFilter["source"] })
								}
								options={[
									{ value: "cli", label: "Live" },
									{ value: "demo", label: "Sample" },
								]}
							/>
							<div className="hidden items-center gap-1 sm:flex">
								<ProjectLinks
									github="nocoo/signoff.now"
									hexly="signoff-now"
									name="SignOff"
								/>
							</div>
							<ThemeToggle aria-label="Change theme" />
						</>
					}
				/>
				<div className="flex min-h-0 flex-1 flex-col px-basalt-space-lg pb-basalt-space-lg md:px-basalt-layout-sm md:pb-basalt-layout-sm">
					<ContentIsland className="relative">
						<Outlet />
					</ContentIsland>
				</div>
			</AppMain>
		</BasaltAppShell>
	);
}
