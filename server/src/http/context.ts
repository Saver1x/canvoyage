// Per-request state and the access checks handlers use.
import type { IncomingMessage, ServerResponse } from "node:http";
import { PROJECT_ID_RE, roleAtLeast, type Role } from "../../../shared/protocol.ts";
import type { App } from "../app.ts";
import { authenticateToken, bearerToken, type AuthContext } from "../auth/session.ts";
import { ApiError, badRequest, forbidden, notFound, unauthorized } from "../errors.ts";
import { getLiveProject, getMemberRole, type ProjectRow } from "../services/projects.ts";
import { safeEqual } from "../util/crypto.ts";
import { sendJson, sendNoContent } from "./respond.ts";
import type { JsonObject } from "./validate.ts";

export interface ProjectAccess {
	project: ProjectRow;
	role: Role;
	auth: AuthContext;
}

export class RequestContext {
	readonly app: App;
	readonly req: IncomingMessage;
	readonly res: ServerResponse;
	readonly method: string;
	readonly query: URLSearchParams;
	readonly params: Record<string, string>;
	/** Client address (after proxy headers when trusted). */
	readonly ip: string;
	/** The route pattern, used in logs instead of the raw path (which may contain ids or codes). */
	readonly routeName: string;
	private authCache: AuthContext | null = null;

	constructor(init: {
		app: App;
		req: IncomingMessage;
		res: ServerResponse;
		method: string;
		query: URLSearchParams;
		params: Record<string, string>;
		ip: string;
		routeName: string;
	}) {
		this.app = init.app;
		this.req = init.req;
		this.res = init.res;
		this.method = init.method;
		this.query = init.query;
		this.params = init.params;
		this.ip = init.ip;
		this.routeName = init.routeName;
	}

	now(): number {
		return this.app.clock.now();
	}

	json(status: number, body: unknown): void {
		sendJson(this.res, status, body);
	}

	noContent(): void {
		sendNoContent(this.res);
	}

	/** The authenticated session (401 / 403 when there is none). Cached for the request. */
	requireUser(): AuthContext {
		if (!this.authCache) {
			this.authCache = authenticateToken(this.app, bearerToken(this.req.headers.authorization));
		}
		return this.authCache;
	}

	/** Like requireUser, and refuses guest tokens (friends, catalog, creating projects, ...). */
	requireAccount(): AuthContext {
		const auth = this.requireUser();
		if (auth.user.kind === "guest") throw forbidden("guests cannot use this");
		return auth;
	}

	/**
	 * Authenticate and check membership of a live project with at least role `min`.
	 * Non-members get 404 (a project's existence is not revealed), members with a lower role 403.
	 */
	requireProject(projectId: string, min: Role): ProjectAccess {
		const auth = this.requireUser();
		if (!PROJECT_ID_RE.test(projectId)) throw notFound("project not found");
		const project = getLiveProject(this.app.db, projectId);
		if (!project) throw notFound("project not found");
		if (auth.guestProject !== null && auth.guestProject !== projectId) throw notFound("project not found");
		const role = getMemberRole(this.app.db, projectId, auth.user.id);
		if (!role) throw notFound("project not found");
		if (!roleAtLeast(role, min)) throw forbidden("your role does not allow this");
		return { project, role, auth };
	}

	/** Admin token check: constant-time, and repeated failures from one address are throttled. */
	requireAdmin(): void {
		const limiter = this.app.limiter;
		if (!limiter.hasToken("adminFail", this.ip, 10, 10)) {
			throw new ApiError("rate_limited", "too many failed attempts", { headers: { "Retry-After": "60" } });
		}
		const given = bearerToken(this.req.headers.authorization);
		if (given === null || !safeEqual(given, this.app.secrets.adminToken)) {
			limiter.take("adminFail", this.ip, 10, 10);
			throw unauthorized("admin token required");
		}
	}

	/** Read the body as a JSON object (64 KB limit). */
	async readJson(options: { optional?: boolean } = {}): Promise<JsonObject> {
		const limit = this.app.tuning.jsonBodyLimit;
		const headers = this.req.headers;
		const encoding = headers["content-encoding"];
		if (encoding !== undefined && encoding.toLowerCase() !== "identity") throw badRequest("content encodings are not supported");
		const declared = headers["content-length"];
		if (declared !== undefined) {
			const length = Number(declared);
			if (!Number.isSafeInteger(length) || length < 0) throw badRequest("invalid content length");
			if (length > limit) throw new ApiError("too_large", "request body too large", { closeConnection: length > 1024 * 1024 });
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const timer = setTimeout(() => this.req.destroy(), this.app.tuning.jsonBodyTimeoutMs);
		try {
			for await (const chunk of this.req) {
				const buffer = chunk as Buffer;
				total += buffer.length;
				if (total > limit) throw new ApiError("too_large", "request body too large", { closeConnection: true });
				chunks.push(buffer);
			}
		} catch (err) {
			if (err instanceof ApiError) throw err;
			throw badRequest("the request body could not be read");
		} finally {
			clearTimeout(timer);
		}
		if (total === 0) {
			if (options.optional) return {};
			throw badRequest("a JSON body is required");
		}
		let value: unknown;
		try {
			value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			throw badRequest("the request body is not valid JSON");
		}
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw badRequest("the request body must be a JSON object");
		return value as JsonObject;
	}
}
