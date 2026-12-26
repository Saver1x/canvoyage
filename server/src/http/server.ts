// The HTTP server: request parsing, rate limiting, dispatch to routes, error answers and one-line request logs.
import * as http from "node:http";
import type { App } from "../app.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { RequestContext } from "./context.ts";
import { clientAddress, rateKey } from "./ip.ts";
import { applyBaseHeaders, sendError } from "./respond.ts";
import type { LimiterCategory, Router } from "./router.ts";

const MAX_TARGET_LENGTH = 4096;

interface Target {
	segments: string[];
	query: URLSearchParams;
}

function parseTarget(raw: string | undefined): Target | null {
	if (!raw || raw.length > MAX_TARGET_LENGTH || raw[0] !== "/" || raw.startsWith("//")) return null;
	const q = raw.indexOf("?");
	const path = q === -1 ? raw : raw.slice(0, q);
	if (path.includes("\\") || path.includes("\0")) return null;
	return { segments: path.split("/").slice(1), query: new URLSearchParams(q === -1 ? "" : raw.slice(q + 1)) };
}

function limiterFor(app: App, category: LimiterCategory): { name: string; capacity: number } | null {
	const t = app.tuning;
	switch (category) {
		case "auth":
			return { name: "auth", capacity: t.rateAuthPerMin };
		case "authPoll":
			return { name: "authPoll", capacity: t.rateAuthPollPerMin };
		case "blobPut":
			return { name: "blobPut", capacity: t.rateBlobPutPerMin };
		case "api":
			return { name: "api", capacity: t.rateApiPerMin };
		case "none":
			return null;
	}
}

async function dispatch(app: App, router: Router, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
	const started = performance.now();
	let routeName = "(unmatched)";
	const ip = clientAddress(req, app.cfg.trustProxy);
	applyBaseHeaders(res, app.publicUrl().startsWith("https://"));
	res.once("close", () => {
		const level = res.statusCode >= 400 ? "info" : "debug";
		app.log[level]("http", { m: req.method, route: routeName, status: res.statusCode, ms: Math.round(performance.now() - started), ip });
	});
	try {
		const target = parseTarget(req.url);
		if (!target) throw badRequest("invalid request target");
		const method = req.method ?? "GET";
		const matched = router.match(method, target.segments);
		if (matched === "bad-path") throw badRequest("invalid percent-encoding in the path");
		if (!matched) throw notFound("not found");
		routeName = `${method} ${matched.route.pattern}`;
		const limiter = limiterFor(app, matched.route.limiter);
		if (limiter) {
			const taken = app.limiter.take(limiter.name, rateKey(ip), limiter.capacity, limiter.capacity);
			if (!taken.ok) throw new ApiError("rate_limited", "too many requests, slow down", { headers: { "Retry-After": String(taken.retryAfterSeconds) } });
		}
		if (app.closing) throw new ApiError("server_error", "the server is shutting down", { headers: { "Retry-After": "5" } });
		const context = new RequestContext({ app, req, res, method, query: target.query, params: matched.params, ip, routeName });
		await matched.route.handler(context);
		if (!res.headersSent) throw new ApiError("server_error", "internal error");
	} catch (err) {
		let apiError: ApiError;
		if (err instanceof ApiError) {
			apiError = err;
		} else {
			app.log.error("request failed", { route: routeName, err });
			apiError = new ApiError("server_error", "internal error");
		}
		if (!res.destroyed) sendError(req, res, apiError);
	}
}

export function createHttpServer(app: App, router: Router): http.Server {
	const t = app.tuning;
	const server = http.createServer({ maxHeaderSize: 16 * 1024, connectionsCheckingInterval: t.connectionsCheckIntervalMs }, (req, res) => {
		const task = dispatch(app, router, req, res).catch((err: unknown) => app.log.error("request handler crashed", { err }));
		app.inflight.add(task);
		void task.finally(() => app.inflight.delete(task));
	});
	server.headersTimeout = t.headersTimeoutMs;
	server.requestTimeout = t.requestTimeoutMs;
	server.keepAliveTimeout = t.keepAliveTimeoutMs;
	server.maxConnections = t.maxSockets + 200;
	server.on("upgrade", (req, socket, head) => app.hub.handleUpgrade(req, socket, head));
	server.on("clientError", (_err, socket) => {
		if (!socket || socket.destroyed) return;
		if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		else socket.destroy();
	});
	return server;
}
