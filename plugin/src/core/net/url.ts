// Server address helpers shared by ApiClient and ProjectConnection. Erasable TypeScript only.

/**
 * Normalise the address a person typed or pasted: trims, requires http(s), drops a trailing slash, query and fragment.
 * A path prefix is kept (server behind a reverse proxy under /canvas). Throws Error on anything else.
 */
export function normalizeBaseUrl(input: string): string {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new Error(`Invalid server address: ${input}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Unsupported server address (use http:// or https://): ${input}`);
	}
	if (url.username || url.password) throw new Error("The server address must not contain credentials");
	url.search = "";
	url.hash = "";
	const path = url.pathname.replace(/\/+$/, "");
	return `${url.origin}${path}`;
}

/** `https://host/prefix` → `wss://host/prefix/ws` (never carries credentials or a token). */
export function wsUrlFor(baseUrl: string): string {
	const url = new URL(normalizeBaseUrl(baseUrl));
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws`;
	return url.toString();
}
