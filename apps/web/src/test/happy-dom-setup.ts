import { GlobalWindow } from "happy-dom";

const domWindow = new GlobalWindow({ url: "http://localhost/" });
const g = globalThis as unknown as Record<string, unknown>;

const forwardedKeys = [
	"document",
	"navigator",
	"location",
	"history",
	"localStorage",
	"sessionStorage",
	"Storage",
	"matchMedia",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"HTMLElement",
	"HTMLInputElement",
	"HTMLButtonElement",
	"HTMLTextAreaElement",
	"HTMLSelectElement",
	"HTMLAnchorElement",
	"HTMLFormElement",
	"HTMLDivElement",
	"HTMLSpanElement",
	"SVGElement",
	"Element",
	"Node",
	"Text",
	"Comment",
	"Document",
	"DocumentFragment",
	"Event",
	"CustomEvent",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"PointerEvent",
	"EventTarget",
	"MutationObserver",
	"ResizeObserver",
	"IntersectionObserver",
	"NodeFilter",
	"Range",
	"Selection",
	"DOMParser",
	"XMLSerializer",
	"FormData",
	"innerWidth",
	"innerHeight",
	"devicePixelRatio",
] as const;

g.window = domWindow;
g.self = domWindow;
g.IS_REACT_ACT_ENVIRONMENT = true;
g.__APP_VERSION__ = "0.0.1";

for (const key of forwardedKeys) {
	if (key in domWindow) {
		const value = (domWindow as unknown as Record<string, unknown>)[key];
		g[key] =
			key === "matchMedia" ||
			key === "getComputedStyle" ||
			key === "requestAnimationFrame" ||
			key === "cancelAnimationFrame"
				? (value as (...args: unknown[]) => unknown).bind(domWindow)
				: value;
	}
}

for (const key of [
	"addEventListener",
	"removeEventListener",
	"dispatchEvent",
] as const) {
	const fn = domWindow[key];
	if (typeof fn === "function") {
		g[key] = fn.bind(domWindow);
	}
}
