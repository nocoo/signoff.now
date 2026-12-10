import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const persistPath = process.env.SIGNOFF_CF_PERSIST_PATH;
const assetsDir =
	process.env.SIGNOFF_ASSETS_DIR ??
	path.resolve(import.meta.dirname, "../../apps/web/dist");

export default defineConfig({
	publicDir: assetsDir,
	server: {
		host: "127.0.0.1",
		port: 37042,
		strictPort: true,
	},
	plugins: [
		cloudflare({
			...(persistPath ? { persistState: { path: persistPath } } : {}),
		}),
	],
});
