import { requestUrl } from "obsidian";
import type { HttpRequest, HttpResponse, HttpTransport } from "../core/types.ts";

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** HTTP through Obsidian's requestUrl: no CORS restrictions, works with self-signed tunnels the same as the browser would not. */
export const obsidianTransport: HttpTransport = async (request: HttpRequest): Promise<HttpResponse> => {
	const body = request.body === undefined ? undefined : typeof request.body === "string" ? request.body : toArrayBuffer(request.body);
	const response = await requestUrl({
		url: request.url,
		method: request.method,
		headers: request.headers,
		body,
		throw: false,
	});
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(response.headers)) headers[name.toLowerCase()] = value;
	return { status: response.status, headers, body: new Uint8Array(response.arrayBuffer) };
};
