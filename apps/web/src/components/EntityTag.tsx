import { Badge } from "@nocoo/basalt";
import type { DirectoryTag } from "@signoff/domain/insights";
import { contrastTextColor } from "@/lib/avatar";

/** Keeps stored tag colors, including colors outside Basalt's named palette. */
export function EntityTag({
	tag,
}: {
	tag: Pick<DirectoryTag, "name" | "color">;
}) {
	return (
		<Badge
			className="max-w-full whitespace-normal break-all"
			style={{
				backgroundColor: tag.color,
				color: contrastTextColor(tag.color),
			}}
		>
			{tag.name}
		</Badge>
	);
}
