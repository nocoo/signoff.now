import { cn } from "@/lib/utils";

export interface SlotBarChartItem {
	color: string;
	label: string;
	weight?: number;
}

export interface SlotBarChartProps {
	items: readonly SlotBarChartItem[];
	ariaLabel: string;
	heightClass?: string;
	gapClass?: string;
	className?: string;
}

export function SlotBarChart({
	items,
	ariaLabel,
	heightClass = "h-2",
	gapClass = "gap-0.5",
	className,
}: SlotBarChartProps) {
	if (items.length === 0) {
		return (
			<div
				role="img"
				aria-label={ariaLabel}
				className={cn(
					"w-full overflow-hidden rounded-full bg-basalt-muted",
					heightClass,
					className,
				)}
			/>
		);
	}

	return (
		<div
			role="img"
			aria-label={ariaLabel}
			className={cn(
				"flex w-full overflow-hidden rounded-full bg-basalt-muted",
				heightClass,
				gapClass,
				className,
			)}
		>
			{(() => {
				const counts = new Map<string, number>();
				return items.map((item) => {
					const n = (counts.get(item.label) ?? 0) + 1;
					counts.set(item.label, n);
					const isTailwindBg = item.color.startsWith("bg-");
					const weight = item.weight ?? 1;
					return (
						<div
							key={`${item.label}-${n}`}
							title={item.label}
							className={cn(
								"h-full basis-0",
								isTailwindBg ? item.color : undefined,
							)}
							style={{
								flexGrow: weight,
								...(isTailwindBg ? undefined : { backgroundColor: item.color }),
							}}
						/>
					);
				});
			})()}
		</div>
	);
}
