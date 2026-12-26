import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { heatmapColor } from "@/lib/palette";
import { useNetworkActivity } from "@/viewmodels/useNetworkActivity";

const series = [
	{
		key: "adoDiscovery",
		name: "ADO discovery",
		label: "List",
		color: heatmapColor(2, "blue"),
	},
	{
		key: "adoDetails",
		name: "ADO PR details",
		label: "PR",
		color: heatmapColor(3, "blue"),
	},
	{
		key: "adoChecks",
		name: "ADO checks",
		label: "Checks",
		color: heatmapColor(4, "blue"),
	},
	{
		key: "jev",
		name: "Jev",
		label: "Jev",
		color: "hsl(var(--basalt-chart-4))",
	},
] as const;

const time = (value: number) =>
	new Date(value * 1000).toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});

type Bucket = {
	at: number;
	adoDiscovery: number;
	adoDetails: number;
	adoChecks: number;
	jev: number;
};

export function NetworkActivity() {
	const vm = useNetworkActivity();
	const chartRef = useRef<HTMLDivElement>(null);
	const [hovered, setHovered] = useState<{ index: number; x: number } | null>(
		null,
	);
	const buckets = (vm.data?.buckets ?? []) as Bucket[];
	const totals = buckets.map((bucket) =>
		series.reduce((n, s) => n + bucket[s.key], 0),
	);
	const total = totals.reduce((a, b) => a + b, 0);
	const maxBucket = Math.max(1, ...totals);
	const chartW = 240;
	const chartH = 44;
	const count = Math.max(1, buckets.length);
	const slotW = chartW / count;
	const barW = Math.max(1, slotW - 1);

	const handlePointerMove = (e: React.MouseEvent<SVGSVGElement>) => {
		if (!buckets.length) return;
		const rect = e.currentTarget.getBoundingClientRect();
		const relX = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
		const index = Math.min(
			buckets.length - 1,
			Math.floor((relX / Math.max(1, rect.width)) * buckets.length),
		);
		setHovered({ index, x: relX });
	};

	const activeBucket = hovered !== null ? buckets[hovered.index] : undefined;

	return (
		<section
			aria-label="Provider network requests in the last hour"
			className="px-2 py-1 text-basalt-xs"
		>
			<div
				className="flex items-center justify-between gap-2 text-basalt-muted-foreground"
				title="Actual provider HTTP attempts, including retries and failures. One-minute buckets; current minute is partial. All projects. Updates every 10 seconds while visible. History starts when request tracking is enabled."
			>
				<span className="font-medium text-basalt-foreground/90">
					Network · 1h
				</span>
				<span className="tabular-nums text-basalt-muted-foreground">
					{vm.data ? `${total.toLocaleString()} requests` : "—"}
				</span>
			</div>
			<div
				ref={chartRef}
				className="relative mt-1 h-11"
				role="img"
				aria-label={`${total} provider HTTP requests over the last hour. Blue: ADO; purple: Jev.`}
			>
				<svg
					data-network-surface=""
					viewBox={`0 0 ${chartW} ${chartH}`}
					preserveAspectRatio="none"
					className="h-full w-full overflow-visible"
					onMouseMove={handlePointerMove}
					onMouseLeave={() => setHovered(null)}
				>
					{hovered !== null && buckets.length > 0 ? (
						<rect
							x={hovered.index * slotW}
							y={0}
							width={slotW}
							height={chartH}
							fill="hsl(var(--basalt-muted))"
						/>
					) : null}
					{series.map((s, seriesIndex) => (
						<g key={s.key} data-network-series={s.key}>
							{buckets.map((bucket, i) => {
								const val = bucket[s.key];
								if (!val) return null;
								const prevSum = series
									.slice(0, seriesIndex)
									.reduce((acc, prev) => acc + bucket[prev.key], 0);
								const h = Math.max(1, (val / maxBucket) * (chartH - 2));
								const y = chartH - ((prevSum + val) / maxBucket) * (chartH - 2);
								return (
									<rect
										key={bucket.at}
										data-network-bar={s.key}
										x={i * slotW + 0.5}
										y={y}
										width={barW}
										height={h}
										fill={s.color}
									/>
								);
							})}
						</g>
					))}
				</svg>
				{activeBucket && hovered !== null
					? createPortal(
							<NetworkTooltip
								anchor={chartRef}
								x={hovered.x}
								bucket={activeBucket}
							/>,
							document.body,
						)
					: null}
				{!total ? (
					<span className="pointer-events-none absolute inset-0 flex items-center justify-center text-center text-basalt-muted-foreground">
						{vm.error
							? "Activity unavailable"
							: vm.loading
								? "Loading activity…"
								: "No recorded requests"}
					</span>
				) : null}
			</div>
			<div
				className="mt-1 flex justify-between leading-4 text-basalt-muted-foreground/80 tabular-nums"
				aria-hidden="true"
			>
				{[0, 30, 59].map((i) => (
					<span key={i}>{buckets[i] ? time(buckets[i].at) : "—"}</span>
				))}
			</div>
			<div className="mt-1 flex items-center justify-between gap-1 leading-4 text-basalt-muted-foreground">
				{series.map((s) => (
					<span
						key={s.key}
						className="inline-flex items-center gap-1"
						title={s.name}
					>
						<span
							className="size-1.5 shrink-0 rounded-full"
							style={{ background: s.color }}
						/>
						{s.label}
					</span>
				))}
			</div>
			{!!vm.error && !!vm.data ? (
				<div className="mt-1 leading-4 text-basalt-danger" title={vm.error}>
					Update delayed
				</div>
			) : null}
		</section>
	);
}

function NetworkTooltip({
	anchor,
	x,
	bucket,
}: {
	anchor: RefObject<HTMLDivElement | null>;
	x: number;
	bucket: Bucket;
}) {
	const panel = useRef<HTMLDivElement>(null);
	const [position, setPosition] = useState({ left: 0, top: 0 });
	useLayoutEffect(() => {
		const place = () => {
			const bounds = anchor.current?.getBoundingClientRect();
			const size = panel.current?.getBoundingClientRect();
			if (!bounds || !size) return;
			setPosition({
				left: Math.max(
					8,
					Math.min(bounds.left + x + 10, window.innerWidth - size.width - 8),
				),
				top: Math.max(
					8,
					Math.min(
						bounds.top - size.height - 8,
						window.innerHeight - size.height - 8,
					),
				),
			});
		};
		place();
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [anchor, x]);

	return (
		<div
			ref={panel}
			data-network-tooltip=""
			className="pointer-events-none fixed z-50 w-max max-w-[calc(100vw-16px)] rounded-basalt-md border border-basalt-border bg-basalt-popover px-3 py-2 text-basalt-xs shadow-basalt-floating"
			style={position}
		>
			<div className="mb-1 font-medium text-basalt-foreground tabular-nums">
				{time(bucket.at)} · requests
			</div>
			<div className="space-y-1">
				{series.map((s) => (
					<div
						key={s.key}
						className="flex items-center justify-between gap-3 tabular-nums"
					>
						<span className="inline-flex items-center gap-2 text-basalt-muted-foreground">
							<span
								className="size-1.5 shrink-0 rounded-full"
								style={{ background: s.color }}
							/>
							{s.name}
						</span>
						<span className="font-medium text-basalt-foreground">
							{bucket[s.key]}
						</span>
					</div>
				))}
			</div>
		</div>
	);
}
