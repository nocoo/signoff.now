declare const __APP_VERSION__: string;

declare module "*.css" {
	const value: Record<string, string>;
	export default value;
}
