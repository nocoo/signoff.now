import { Empty } from "@nocoo/basalt/components/empty";
import type { LucideIcon } from "@nocoo/basalt/icons";

export function EmptyState({
	icon: Icon,
	title,
	description,
	action,
	compact = false,
	className,
}: {
	icon: LucideIcon;
	title: string;
	description?: string;
	action?: React.ReactNode;
	compact?: boolean;
	className?: string;
}) {
	return (
		<Empty
			data-slot="empty-state"
			size={compact ? "sm" : "md"}
			icon={<Icon aria-hidden />}
			title={title}
			description={description}
			action={action}
			className={className}
		/>
	);
}
