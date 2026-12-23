#!/usr/bin/env bun
import { Command, CommanderError } from "commander";
import { z } from "zod";
import { version } from "../../../package.json";
import { registerWorkbenchCommands } from "./workbench/commands";
import { isHttpClientError } from "./workbench/http";

async function main(): Promise<void> {
	const program = new Command();
	program
		.name("signoff")
		.description("SignOff PR workbench and connector CLI")
		.version(version);

	program.exitOverride().configureOutput({
		writeErr: () => {
			/* Structured errors are emitted by the top-level handler. */
		},
	});
	registerWorkbenchCommands(program);

	await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
	if (error instanceof CommanderError && error.exitCode === 0) return;
	let code = 1;
	let detail = {
		code: "RUNTIME_ERROR",
		message: error instanceof Error ? error.message : "Command failed",
		retryable: false,
	};
	if (
		error instanceof CommanderError ||
		error instanceof z.ZodError ||
		error instanceof TypeError
	) {
		code = 3;
		detail.code =
			error instanceof CommanderError && error.code === "REFERENCE_AMBIGUOUS"
				? error.code
				: "INVALID_ARGUMENT";
		if (
			error instanceof TypeError &&
			/fetch|connect|network|timed out/i.test(error.message)
		) {
			code = 2;
			detail.code = "SERVICE_UNREACHABLE";
			detail.retryable = true;
		}
	} else if (isHttpClientError(error)) {
		code = error.status === 404 ? 5 : error.status >= 500 ? 4 : 3;
		const body = error.body as { error?: typeof detail } | null;
		detail =
			body?.error && typeof body.error === "object"
				? body.error
				: {
						code: "SERVICE_ERROR",
						message: error.message,
						retryable: code === 4,
					};
	} else if (
		error instanceof Error &&
		(error.name === "AbortError" ||
			/connect|ECONN|fetch|network/i.test(error.message))
	) {
		code = 2;
		detail = {
			code: "SERVICE_UNREACHABLE",
			message: error.message,
			retryable: true,
		};
	}
	process.stderr.write(`${JSON.stringify({ error: detail })}\n`);
	process.exitCode = code;
});
