import { bindings, defineConfig } from "cf/config";

export const D1_DATABASE_ID = "a94a2bfd-e1e9-4795-a282-eaf2beb9352b";
export const E2E_D1_DATABASE_ID = "00000000-0000-4000-8000-000000000001";

export default defineConfig((ctx) => {
	const isLocalDev = ctx.mode === "development" || ctx.mode === "local";
	const isTest = ctx.mode === "test";

	return {
		worker: {
			name: isTest ? "signoff-e2e" : "signoff",
			entrypoint: "./src/index.ts",
			compatibilityDate: "2026-07-07",
			// Two hosts, one Worker, two auth paths:
			//   signoff.hexly.ai         — people, behind Cloudflare Access
			//   signoff-ingest.hexly.ai  — CLI, authenticated by pipeline token
			domains: isTest
				? undefined
				: ["signoff.hexly.ai", "signoff-ingest.hexly.ai"],
			workersDev: false,
			previewUrls: false,
			assets: {
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/api/*"],
			},
			env: {
				ASSETS: bindings.assets(),
				DB: bindings.d1({
					id: isTest ? E2E_D1_DATABASE_ID : D1_DATABASE_ID,
					name: isTest ? "signoff-e2e" : "signoff-db",
					...(isTest ? { dev: { remote: false } } : {}),
				}),
				...(isLocalDev || isTest
					? {
							SIGNOFF_DEMO_MODE: bindings.text("1"),
							SIGNOFF_LOCAL_TRUST: bindings.text("1"),
						}
					: {}),
				...(isTest
					? {
							SIGNOFF_AI_ENCRYPTION_KEY: bindings.text(btoa("e".repeat(32))),
						}
					: {}),
			},
		},
	};
});
