// A small path router: literal segments and `:param` segments, per-route rate limit category.
import type { RequestContext } from "./context.ts";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

/** Which per-IP bucket (docs/PROTOCOL.md §2.7) a route is charged to; "none" is unlimited. */
export type LimiterCategory = "auth" | "authPoll" | "api" | "blobPut" | "none";

export type RouteHandler = (c: RequestContext) => Promise<void> | void;

export interface RouteOptions {
	limiter?: LimiterCategory;
}

export interface Route {
	method: HttpMethod;
	pattern: string;
	segments: string[];
	handler: RouteHandler;
	limiter: LimiterCategory;
}

export interface RouteMatch {
	route: Route;
	params: Record<string, string>;
}

export class Router {
	private readonly routes: Route[] = [];

	add(method: HttpMethod, pattern: string, handler: RouteHandler, options: RouteOptions = {}): void {
		this.routes.push({ method, pattern, segments: pattern.split("/").slice(1), handler, limiter: options.limiter ?? "api" });
	}

	get(pattern: string, handler: RouteHandler, options?: RouteOptions): void {
		this.add("GET", pattern, handler, options);
	}
	post(pattern: string, handler: RouteHandler, options?: RouteOptions): void {
		this.add("POST", pattern, handler, options);
	}
	put(pattern: string, handler: RouteHandler, options?: RouteOptions): void {
		this.add("PUT", pattern, handler, options);
	}
	patch(pattern: string, handler: RouteHandler, options?: RouteOptions): void {
		this.add("PATCH", pattern, handler, options);
	}
	delete(pattern: string, handler: RouteHandler, options?: RouteOptions): void {
		this.add("DELETE", pattern, handler, options);
	}

	/**
	 * Find the route for a request. HEAD falls back to the GET route of the same path.
	 * `segments` are the raw (still percent-encoded) path segments; parameters are decoded here.
	 * Returns "bad-path" when a parameter is not valid percent-encoding.
	 */
	match(method: string, rawSegments: string[]): RouteMatch | "bad-path" | null {
		for (const wanted of method === "HEAD" ? ["HEAD", "GET"] : [method]) {
			for (const route of this.routes) {
				if (route.method !== wanted || route.segments.length !== rawSegments.length) continue;
				const params: Record<string, string> = {};
				let ok = true;
				for (let i = 0; i < route.segments.length; i++) {
					const want = route.segments[i];
					const have = rawSegments[i];
					if (want.startsWith(":")) {
						let decoded: string;
						try {
							decoded = decodeURIComponent(have);
						} catch {
							return "bad-path";
						}
						if (decoded.length === 0 || decoded.length > 200) {
							ok = false;
							break;
						}
						params[want.slice(1)] = decoded;
					} else if (want !== have) {
						ok = false;
						break;
					}
				}
				if (ok) return { route, params };
			}
		}
		return null;
	}
}
