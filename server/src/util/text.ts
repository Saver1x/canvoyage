const HTML_ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
	"`": "&#96;",
};

export function escapeHtml(value: string): string {
	return value.replace(/[&<>"'`]/g, (ch) => HTML_ESCAPES[ch]);
}

// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * A user-visible short text (names): NFC, control and bidi characters removed, whitespace collapsed.
 * Returns null when the input is not a string or ends up empty or too long.
 */
export function cleanText(input: unknown, maxLength: number): string | null {
	if (typeof input !== "string" || input.length > maxLength * 4) return null;
	const text = input.normalize("NFC").replace(CONTROL_AND_BIDI, " ").replace(/\s+/g, " ").trim();
	if (text.length === 0 || text.length > maxLength) return null;
	return text;
}

/** GitHub logins: letters, digits and hyphens, at most 39 characters. Returned lower-cased. */
export function normalizeLogin(input: unknown): string | null {
	if (typeof input !== "string") return null;
	const login = input.trim().toLowerCase();
	return /^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(login) ? login : null;
}

/** A login as it may appear in a URL path or lookup: also accepts the `~` marker of renamed accounts and `_`. */
export function normalizeLookupLogin(input: unknown): string | null {
	if (typeof input !== "string") return null;
	const login = input.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9_~-]{0,60}$/.test(login) ? login : null;
}

export function isHexColor(value: unknown): value is string {
	return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

/** Escape LIKE wildcards so a user string is matched literally (use with `ESCAPE '\'`). */
export function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

export function isHttpsUrl(value: unknown, maxLength = 400): value is string {
	if (typeof value !== "string" || value.length > maxLength) return false;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && url.hostname.length > 0 && url.username === "" && url.password === "";
	} catch {
		return false;
	}
}
