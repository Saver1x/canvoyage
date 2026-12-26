import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "../errors.ts";

/** Headers every response carries; set once per request before any handler runs. */
export function applyBaseHeaders(res: ServerResponse, hsts: boolean): void {
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	res.setHeader("X-Frame-Options", "DENY");
	if (hsts) res.setHeader("Strict-Transport-Security", "max-age=15552000");
}

export function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
	const payload = Buffer.from(JSON.stringify(body), "utf8");
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": payload.length,
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	res.end(payload);
}

export function sendNoContent(res: ServerResponse): void {
	res.writeHead(204, { "Cache-Control": "no-store" });
	res.end();
}

export function sendText(res: ServerResponse, status: number, text: string, contentType = "text/plain; charset=utf-8"): void {
	const payload = Buffer.from(text, "utf8");
	res.writeHead(status, { "Content-Type": contentType, "Content-Length": payload.length, "Cache-Control": "no-store" });
	res.end(payload);
}

export function newNonce(): string {
	return randomBytes(16).toString("base64");
}

/** An HTML page under a strict policy: no external resources; scripts and styles only with this response's nonce. */
export function sendHtml(res: ServerResponse, status: number, html: string, nonce: string): void {
	const payload = Buffer.from(html, "utf8");
	res.writeHead(status, {
		"Content-Type": "text/html; charset=utf-8",
		"Content-Length": payload.length,
		"Cache-Control": "no-store",
		"Content-Security-Policy": `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; img-src data:; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
	});
	res.end(payload);
}

/** Answer with an error body that never contains internals. */
export function sendError(req: IncomingMessage, res: ServerResponse, error: ApiError): void {
	if (res.headersSent) {
		res.destroy();
		return;
	}
	const headers: Record<string, string> = { ...error.headers };
	if (error.closeConnection) headers.Connection = "close";
	const socket = req.socket; // `req.socket` is gone once the connection has closed
	sendJson(res, error.status, { error: { code: error.code, message: error.message } }, headers);
	if (error.closeConnection) res.once("finish", () => socket?.destroy());
}
