// HttpTransport on top of the web-standard fetch (Node tests, and anywhere fetch is available).
// The Obsidian layer supplies its own transport built on `requestUrl`. Erasable TypeScript only.
import type { HttpRequest, HttpResponse, HttpTransport } from "../types.ts";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * `fetchImpl` defaults to the global fetch looked up at call time (so test doubles installed later are honoured).
 * Every status is returned as a response (non-2xx never throws); only network failures reject.
 */
export function fetchTransport(fetchImpl?: FetchLike): HttpTransport {
	return async (request: HttpRequest): Promise<HttpResponse> => {
		const doFetch: FetchLike = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
		const init: RequestInit = { method: request.method, headers: request.headers, redirect: "follow" };
		if (request.body !== undefined) init.body = request.body as BodyInit;
		const response = await doFetch(request.url, init);
		const headers: Record<string, string> = {};
		response.headers.forEach((value, name) => {
			headers[name.toLowerCase()] = value;
		});
		const body = new Uint8Array(await response.arrayBuffer());
		return { status: response.status, headers, body };
	};
}
