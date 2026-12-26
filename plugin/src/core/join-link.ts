// Parsing of what a person may paste to join a project. Pure; shared by the join dialog and the obsidian:// handler.

export interface JoinInput {
	/** Server base URL when the input carried one; otherwise the caller uses the configured server. */
	server?: string;
	code: string;
}

const CODE_RE = /^[A-Za-z0-9]{8,64}$/;

/** Accepts `obsidian://canvoyage?op=join&server=..&code=..`, `https://host/join/<code>`, or a bare code. */
export function parseJoinInput(input: string): JoinInput | null {
	const text = input.trim();
	if (!text) return null;
	try {
		if (/^obsidian:\/\//i.test(text)) {
			const url = new URL(text);
			const code = url.searchParams.get("code");
			const server = normalizeServerUrl(url.searchParams.get("server") ?? "") ?? undefined;
			if (!code || !CODE_RE.test(code)) return null;
			return server ? { server, code } : { code };
		}
		if (/^https?:\/\//i.test(text)) {
			const url = new URL(text);
			const match = /\/join\/([A-Za-z0-9]{8,64})\/?$/.exec(url.pathname);
			if (!match) return null;
			return { server: url.origin, code: match[1] };
		}
	} catch {
		return null;
	}
	return CODE_RE.test(text) ? { code: text } : null;
}

/** `https://host:port` without a trailing slash, or null if it is not an http(s) URL. Paths are kept (a server may live under a prefix). */
export function normalizeServerUrl(input: string): string | null {
	const text = input.trim();
	if (!text) return null;
	try {
		const url = new URL(text);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username || url.password) return null;
		return (url.origin + url.pathname).replace(/\/+$/, "");
	} catch {
		return null;
	}
}

/** Plain http is only acceptable for local testing. */
export function isInsecureRemote(serverUrl: string): boolean {
	try {
		const url = new URL(serverUrl);
		if (url.protocol === "https:") return false;
		const host = url.hostname;
		return !(host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]");
	} catch {
		return true;
	}
}
