export type HttpClientError = {
	status: number;
	body: unknown;
	message: string;
};

export type FetchLike = (
	input: string,
	init?: RequestInit,
) => Promise<Response>;

export async function httpRequest(
	opts: {
		apiBase: string;
		fetchImpl: FetchLike;
		timeoutMs: number;
		redirect?: "error" | "follow" | "manual";
		headers?: Record<string, string>;
	},
	method: string,
	path: string,
	body?: unknown,
): Promise<unknown> {
	const headers: Record<string, string> = {
		accept: "application/json",
		...opts.headers,
	};
	if (body !== undefined) {
		headers["content-type"] = "application/json";
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
	try {
		const res = await opts.fetchImpl(`${opts.apiBase}${path}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: controller.signal,
			redirect: opts.redirect,
		});
		let parsed: unknown = null;
		const text = await res.text();
		if (text) {
			try {
				parsed = JSON.parse(text) as unknown;
			} catch {
				parsed = text;
			}
		}
		if (!res.ok) {
			const err: HttpClientError = {
				status: res.status,
				body: parsed,
				message: `HTTP ${res.status} ${path}`,
			};
			throw err;
		}
		return parsed;
	} finally {
		clearTimeout(timer);
	}
}

export function isHttpClientError(e: unknown): e is HttpClientError {
	return (
		typeof e === "object" &&
		e !== null &&
		"status" in e &&
		typeof (e as HttpClientError).status === "number"
	);
}
