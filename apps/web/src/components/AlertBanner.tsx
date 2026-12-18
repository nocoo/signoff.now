import { Banner } from "@nocoo/basalt/components/banner";
import {
	AlertTriangle,
	CheckCircle2,
	Info,
	XCircle,
} from "@nocoo/basalt/icons";

const VARIANTS = {
	error: { tone: "danger", Icon: XCircle },
	warning: { tone: "warning", Icon: AlertTriangle },
	success: { tone: "success", Icon: CheckCircle2 },
	info: { tone: "info", Icon: Info },
	neutral: { tone: "neutral", Icon: Info },
} as const;

export type AlertBannerVariant = keyof typeof VARIANTS;

export function AlertBanner({
	variant = "neutral",
	title,
	children,
	className,
}: {
	variant?: AlertBannerVariant;
	title?: string;
	children?: React.ReactNode;
	className?: string;
}) {
	const { tone: basaltTone, Icon } = VARIANTS[variant];
	return (
		<Banner
			tone={basaltTone}
			icon={<Icon className="h-4 w-4" strokeWidth={1.5} aria-hidden />}
			title={title}
			description={title !== undefined ? children : undefined}
			className={className}
			role={variant === "error" ? "alert" : "status"}
		>
			{title === undefined ? children : null}
		</Banner>
	);
}
