import { newId } from "./ids.js";

export type DeveloperRow = {
	id: string;
	name: string;
	alias: string;
	avatar_url: string | null;
	created_at: number;
	updated_at: number;
	archived_at: number | null;
};

export type TeamRow = {
	id: string;
	name: string;
	avatar_url: string | null;
	created_at: number;
	updated_at: number;
	archived_at: number | null;
};

export type TagRow = {
	id: string;
	name: string;
	color: string;
	created_at: number;
	updated_at: number;
	archived_at: number | null;
};

export function normalizeColor(color: unknown): string | null {
	if (typeof color !== "string") return null;
	const c = color.trim();
	if (!/^#[0-9A-Fa-f]{6}$/.test(c)) return null;
	return c.toUpperCase();
}

export function batchChanges(result: D1Result | undefined): number {
	if (!result?.meta || typeof result.meta !== "object") return 0;
	return (result.meta as { changes?: number }).changes ?? 0;
}

export { newId };

export type AvatarUrlResult =
	{ absent: true } | { value: string | null } | { error: string };

export const AVATAR_URL_MAX = 2048;

export function normalizeAvatarUrl(v: unknown): AvatarUrlResult {
	if (v === undefined) return { absent: true };
	if (v === null) return { value: null };
	if (typeof v !== "string") {
		return { error: "avatarUrl must be a string or null" };
	}
	const t = v.trim();
	if (!t) return { value: null };
	if (t.length > AVATAR_URL_MAX) {
		return { error: `avatarUrl exceeds ${AVATAR_URL_MAX} characters` };
	}
	let u: URL;
	try {
		u = new URL(t);
	} catch {
		return { error: "avatarUrl must be an absolute http(s) URL" };
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") {
		return { error: "avatarUrl must use http or https" };
	}
	if (u.username || u.password) {
		return { error: "avatarUrl must not carry credentials" };
	}
	return { value: u.href };
}
