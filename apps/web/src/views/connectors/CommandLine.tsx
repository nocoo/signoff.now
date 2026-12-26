import { CodeBlock } from "@nocoo/basalt/components/code";

/** One terminal command with Basalt's built-in copy control. */
export function CommandLine({ command }: { command: string }) {
	return <CodeBlock>{command}</CodeBlock>;
}
