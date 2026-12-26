// Typed client of the HTTP API (docs/PROTOCOL.md §2). The transport is injected (Obsidian: requestUrl, tests: fetch).
// Never puts the token into a URL, never logs bodies or tokens. Erasable TypeScript only.
import { backoffMs } from "../../../../shared/protocol.ts";
import type { BlobApi, Clock, HttpResponse, HttpTransport, Logger } from "../types.ts";
import { systemClock } from "../clock.ts";
import { silentLogger } from "../log.ts";
import { ApiError } from "./api-types.ts";
import type {
	BlobInfo,
	CreateLinkOptions,
	DevicePollResult,
	DeviceStart,
	FriendRequestResult,
	FriendsResponse,
	GuestLoginResult,
	HistoryContent,
	HistoryVersion,
	IncomingInvitation,
	InviteLink,
	JoinResult,
	LinkPreview,
	LoginResult,
	MePatch,
	MeResponse,
	OutgoingInvitation,
	ProjectDetails,
	ProjectInfo,
	ProjectListItem,
	PublicUser,
	Role,
	ServerConfig,
} from "./api-types.ts";
import { normalizeBaseUrl } from "./url.ts";

export { ApiError, isApiError, isTransientApiError } from "./api-types.ts";

export interface ApiClientOptions {
	/** Server address, e.g. `https://canvas.example.org`. A trailing slash is ignored. */
	baseUrl: string;
	transport: HttpTransport;
	/** Current session token, or null when signed out. Read on every request. */
	getToken: () => string | null;
	/** Called when the server rejects the token (401). At most once per distinct token until a request succeeds again. */
	onUnauthorized?: () => void;
	clock?: Clock;
	log?: Logger;
	/** Sent as `X-CT-Client` (name and version of the plugin). */
	clientName?: string;
	/** Source of jitter for retry delays (default Math.random). */
	random?: () => number;
	/** Give up waiting for a response after this long (default 30 s). */
	requestTimeoutMs?: number;
	/** Same for blob uploads, downloads and the export (default 5 min). */
	blobTimeoutMs?: number;
}

type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

interface RequestSpec {
	method: Method;
	path: string;
	query?: Record<string, string>;
	json?: unknown;
	bytes?: Uint8Array;
	headers?: Record<string, string>;
	/** Send the session token (default true). Public endpoints set false. */
	auth?: boolean;
	/** Retry network errors and 5xx twice (idempotent requests only). */
	retry?: boolean;
	timeoutMs?: number;
	/** Statuses returned to the caller instead of thrown. */
	allow?: readonly number[];
	/** The response body is raw bytes (blob download, export), not JSON. */
	binary?: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_BLOB_TIMEOUT_MS = 300_000;
const MAX_ATTEMPTS = 3;
const decoder = new TextDecoder();

const enc = encodeURIComponent;

export class ApiClient implements BlobApi {
	/** Normalised server address (no trailing slash). */
	readonly baseUrl: string;

	readonly #transport: HttpTransport;
	readonly #getToken: () => string | null;
	readonly #onUnauthorized: (() => void) | undefined;
	readonly #clock: Clock;
	readonly #log: Logger;
	readonly #clientName: string | undefined;
	readonly #random: () => number;
	readonly #requestTimeoutMs: number;
	readonly #blobTimeoutMs: number;
	#reportedToken: string | null | undefined = undefined;

	constructor(options: ApiClientOptions) {
		this.baseUrl = normalizeBaseUrl(options.baseUrl);
		this.#transport = options.transport;
		this.#getToken = options.getToken;
		this.#onUnauthorized = options.onUnauthorized;
		this.#clock = options.clock ?? systemClock;
		this.#log = options.log ?? silentLogger;
		this.#clientName = options.clientName;
		this.#random = options.random ?? Math.random;
		this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.#blobTimeoutMs = options.blobTimeoutMs ?? DEFAULT_BLOB_TIMEOUT_MS;
	}

	// --- config and auth -----------------------------------------------------------------------------

	async config(): Promise<ServerConfig> {
		const body = await this.#json({ method: "GET", path: "/api/config", auth: false, retry: true });
		return asObject<ServerConfig>(body, "config");
	}

	async deviceStart(): Promise<DeviceStart> {
		const body = await this.#json({ method: "POST", path: "/api/auth/device/start", auth: false });
		return asObject<DeviceStart>(body, "device start");
	}

	async devicePoll(deviceCode: string): Promise<DevicePollResult> {
		const body = await this.#json({ method: "POST", path: "/api/auth/device/poll", json: { deviceCode }, auth: false });
		const result = asObject<DevicePollResult>(body, "device poll");
		if (typeof (result as { status?: unknown }).status !== "string") throw badResponse("device poll");
		return result;
	}

	async devLogin(login: string, name?: string): Promise<LoginResult> {
		const payload: { login: string; name?: string } = { login };
		if (name !== undefined) payload.name = name;
		const body = await this.#json({ method: "POST", path: "/api/auth/dev", json: payload, auth: false });
		return asLogin(body, "dev login");
	}

	async guestLogin(code: string, name: string): Promise<GuestLoginResult> {
		const body = await this.#json({ method: "POST", path: "/api/auth/guest", json: { code, name }, auth: false });
		const result = asLogin(body, "guest login") as GuestLoginResult;
		if (!isObject(result.project)) throw badResponse("guest login");
		return result;
	}

	async logoutAll(): Promise<void> {
		await this.#send({ method: "POST", path: "/api/auth/logout-all" });
	}

	async me(): Promise<MeResponse> {
		const body = await this.#json({ method: "GET", path: "/api/me", retry: true });
		return asMe(body);
	}

	async updateMe(patch: MePatch): Promise<MeResponse> {
		const response = await this.#send({ method: "PATCH", path: "/api/me", json: patch });
		let body: unknown;
		try {
			body = response.body.byteLength > 0 ? parseJson(response) : undefined;
		} catch {
			body = undefined;
		}
		if (isObject(body) && isObject(body.user)) return asMe(body);
		// The server may answer 204 or a partial body; the profile is the source of truth.
		return this.me();
	}

	// --- friends -------------------------------------------------------------------------------------

	async friends(): Promise<FriendsResponse> {
		const body = asObject<Partial<FriendsResponse>>(await this.#json({ method: "GET", path: "/api/friends", retry: true }), "friends");
		return {
			friends: arrayOf(body.friends, "friends"),
			incoming: arrayOf(body.incoming, "friends"),
			outgoing: arrayOf(body.outgoing, "friends"),
			blocked: arrayOf(body.blocked, "friends"),
		};
	}

	async requestFriend(login: string): Promise<FriendRequestResult> {
		const body = await this.#json({ method: "POST", path: "/api/friends/requests", json: { login } });
		const result = asObject<FriendRequestResult>(body, "friend request");
		if (result.status !== "pending" && result.status !== "accepted") throw badResponse("friend request");
		return result;
	}

	async acceptFriend(login: string): Promise<void> {
		await this.#send({ method: "POST", path: `/api/friends/requests/${enc(login)}/accept` });
	}

	async declineFriend(login: string): Promise<void> {
		await this.#send({ method: "POST", path: `/api/friends/requests/${enc(login)}/decline` });
	}

	async removeFriend(login: string): Promise<void> {
		await this.#send({ method: "DELETE", path: `/api/friends/${enc(login)}` });
	}

	async block(login: string): Promise<void> {
		await this.#send({ method: "POST", path: "/api/blocks", json: { login } });
	}

	async unblock(login: string): Promise<void> {
		await this.#send({ method: "DELETE", path: `/api/blocks/${enc(login)}` });
	}

	/** Exact-login lookup; null when there is no such user (or they blocked you). */
	async lookupUser(login: string): Promise<PublicUser | null> {
		const response = await this.#send({
			method: "GET",
			path: "/api/users/lookup",
			query: { login },
			retry: true,
			allow: [404],
		});
		if (response.status === 404) return null;
		const body = asObject<{ user?: unknown }>(parseJson(response), "user lookup");
		if (!isObject(body.user)) throw badResponse("user lookup");
		return body.user as unknown as PublicUser;
	}

	async catalog(q: string): Promise<PublicUser[]> {
		const body = await this.#json({ method: "GET", path: "/api/users/catalog", query: { q }, retry: true });
		return arrayOf(asObject<{ users?: unknown }>(body, "catalog").users, "catalog");
	}

	async suggestions(): Promise<PublicUser[]> {
		const body = await this.#json({ method: "GET", path: "/api/friends/suggestions", retry: true });
		return arrayOf(asObject<{ users?: unknown }>(body, "suggestions").users, "suggestions");
	}

	// --- projects and members ------------------------------------------------------------------------

	async listProjects(): Promise<ProjectListItem[]> {
		const body = await this.#json({ method: "GET", path: "/api/projects", retry: true });
		return arrayOf(asObject<{ projects?: unknown }>(body, "projects").projects, "projects");
	}

	async createProject(name: string): Promise<ProjectInfo> {
		const body = await this.#json({ method: "POST", path: "/api/projects", json: { name } });
		return asProject(asObject<{ project?: unknown }>(body, "create project").project, "create project");
	}

	async getProject(id: string): Promise<ProjectDetails> {
		const body = await this.#json({ method: "GET", path: `/api/projects/${enc(id)}`, retry: true });
		const details = asObject<Partial<ProjectDetails>>(body, "project");
		asProject(details.project, "project");
		return { ...details, members: arrayOf(details.members, "project") } as ProjectDetails;
	}

	async renameProject(id: string, name: string): Promise<void> {
		await this.#send({ method: "PATCH", path: `/api/projects/${enc(id)}`, json: { name } });
	}

	async deleteProject(id: string): Promise<void> {
		await this.#send({ method: "DELETE", path: `/api/projects/${enc(id)}` });
	}

	async leaveProject(id: string): Promise<void> {
		await this.#send({ method: "POST", path: `/api/projects/${enc(id)}/leave` });
	}

	async setMemberRole(id: string, login: string, role: "editor" | "viewer"): Promise<void> {
		await this.#send({ method: "PATCH", path: `/api/projects/${enc(id)}/members/${enc(login)}`, json: { role } });
	}

	async kickMember(id: string, login: string): Promise<void> {
		await this.#send({ method: "DELETE", path: `/api/projects/${enc(id)}/members/${enc(login)}` });
	}

	async transferProject(id: string, login: string): Promise<void> {
		await this.#send({ method: "POST", path: `/api/projects/${enc(id)}/transfer`, json: { login } });
	}

	async inviteFriend(id: string, login: string, role: "editor" | "viewer"): Promise<OutgoingInvitation> {
		const body = await this.#json({ method: "POST", path: `/api/projects/${enc(id)}/invitations`, json: { login, role } });
		const invitation = asObject<{ invitation?: unknown }>(body, "invitation").invitation;
		if (!isObject(invitation) || typeof invitation.id !== "string") throw badResponse("invitation");
		return invitation as unknown as OutgoingInvitation;
	}

	async cancelInvitation(id: string, invId: string): Promise<void> {
		await this.#send({ method: "DELETE", path: `/api/projects/${enc(id)}/invitations/${enc(invId)}` });
	}

	async myInvitations(): Promise<IncomingInvitation[]> {
		const body = await this.#json({ method: "GET", path: "/api/invitations", retry: true });
		return arrayOf(asObject<{ invitations?: unknown }>(body, "invitations").invitations, "invitations");
	}

	async acceptInvitation(invId: string): Promise<JoinResult> {
		const body = await this.#json({ method: "POST", path: `/api/invitations/${enc(invId)}/accept` });
		return asJoin(body, "accept invitation");
	}

	async declineInvitation(invId: string): Promise<void> {
		await this.#send({ method: "POST", path: `/api/invitations/${enc(invId)}/decline` });
	}

	async createLink(id: string, opts: CreateLinkOptions): Promise<InviteLink> {
		const body = await this.#json({ method: "POST", path: `/api/projects/${enc(id)}/links`, json: opts });
		const link = asObject<{ link?: unknown }>(body, "create link").link;
		if (!isObject(link) || typeof link.code !== "string") throw badResponse("create link");
		return link as unknown as InviteLink;
	}

	async deleteLink(id: string, code: string): Promise<void> {
		await this.#send({ method: "DELETE", path: `/api/projects/${enc(id)}/links/${enc(code)}` });
	}

	/** Public preview of an invitation link; null when it is unknown, expired or used up. */
	async linkInfo(code: string): Promise<LinkPreview | null> {
		const response = await this.#send({ method: "GET", path: `/api/links/${enc(code)}`, auth: false, retry: true, allow: [404, 410] });
		if (response.status === 404 || response.status === 410) return null;
		const preview = asObject<LinkPreview>(parseJson(response), "link info");
		if (typeof preview.projectName !== "string") throw badResponse("link info");
		return preview;
	}

	async acceptLink(code: string): Promise<JoinResult> {
		const body = await this.#json({ method: "POST", path: `/api/links/${enc(code)}/accept` });
		return asJoin(body, "accept link");
	}

	// --- history and export --------------------------------------------------------------------------

	async history(projectId: string, docId: string): Promise<HistoryVersion[]> {
		const body = await this.#json({ method: "GET", path: `/api/projects/${enc(projectId)}/history/${enc(docId)}`, retry: true });
		return arrayOf(asObject<{ versions?: unknown }>(body, "history").versions, "history");
	}

	async historyVersion(projectId: string, docId: string, versionId: string): Promise<HistoryContent> {
		const body = await this.#json({
			method: "GET",
			path: `/api/projects/${enc(projectId)}/history/${enc(docId)}/${enc(versionId)}`,
			retry: true,
		});
		const content = asObject<{ kind?: unknown; text?: unknown; data?: unknown }>(body, "history version");
		if (content.kind === "md" && typeof content.text === "string") return content as unknown as HistoryContent;
		if (content.kind === "canvas" && isObject(content.data)) return content as unknown as HistoryContent;
		throw badResponse("history version");
	}

	/** Manual history snapshot of a doc. The server refuses (400) when the doc has nothing to save yet. */
	async snapshot(projectId: string, docId: string, label?: string): Promise<HistoryVersion> {
		const payload: { label?: string } = {};
		if (label !== undefined) payload.label = label;
		const body = await this.#json({ method: "POST", path: `/api/projects/${enc(projectId)}/history/${enc(docId)}`, json: payload });
		const version = asObject<{ version?: unknown }>(body, "snapshot").version;
		if (!isObject(version) || typeof version.id !== "string") throw badResponse("snapshot");
		return version as unknown as HistoryVersion;
	}

	async downloadExport(projectId: string): Promise<Uint8Array> {
		const response = await this.#send({
			method: "GET",
			path: `/api/projects/${enc(projectId)}/export`,
			retry: true,
			binary: true,
			timeoutMs: this.#blobTimeoutMs,
		});
		return response.body;
	}

	// --- blobs (BlobApi) -----------------------------------------------------------------------------

	/** Null when the project does not hold the blob yet. `size` is 0 if the server sent no Content-Length. */
	async headBlob(projectId: string, hash: string): Promise<{ size: number } | null> {
		const response = await this.#send({
			method: "HEAD",
			path: `/api/projects/${enc(projectId)}/blobs/${enc(hash)}`,
			retry: true,
			allow: [404],
		});
		if (response.status === 404) return null;
		const size = Number.parseInt(response.headers["content-length"] ?? "", 10);
		return { size: Number.isFinite(size) && size >= 0 ? size : 0 };
	}

	/** Upload by content hash. Retried only on network errors and 5xx (3 attempts); a 4xx answer ends it at once. */
	async putBlob(projectId: string, hash: string, name: string, bytes: Uint8Array): Promise<BlobInfo> {
		const response = await this.#send({
			method: "PUT",
			path: `/api/projects/${enc(projectId)}/blobs/${enc(hash)}`,
			bytes,
			headers: { "X-CT-Name": enc(name) },
			retry: true,
			timeoutMs: this.#blobTimeoutMs,
		});
		const info = asObject<BlobInfo>(parseJson(response), "blob upload");
		if (typeof info.hash !== "string" || typeof info.size !== "number") throw badResponse("blob upload");
		return info;
	}

	async getBlob(projectId: string, hash: string): Promise<Uint8Array> {
		const response = await this.#send({
			method: "GET",
			path: `/api/projects/${enc(projectId)}/blobs/${enc(hash)}`,
			retry: true,
			binary: true,
			timeoutMs: this.#blobTimeoutMs,
		});
		return response.body;
	}

	// --- plumbing ------------------------------------------------------------------------------------

	async #json(spec: RequestSpec): Promise<unknown> {
		return parseJson(await this.#send(spec));
	}

	/** Performs the request with auth, retries, timeout and error mapping. Resolves only for 2xx or `allow`ed statuses. */
	async #send(spec: RequestSpec): Promise<HttpResponse> {
		const token = spec.auth === false ? null : this.#readToken();
		if (spec.auth !== false && !token) {
			this.#reportUnauthorized(null);
			throw new ApiError(401, "unauthorized", "Not signed in");
		}

		let url = `${this.baseUrl}${spec.path}`;
		if (spec.query) {
			const pairs = Object.entries(spec.query).map(([key, value]) => `${enc(key)}=${enc(value)}`);
			if (pairs.length > 0) url += `?${pairs.join("&")}`;
		}
		const headers: Record<string, string> = { Accept: spec.binary ? "*/*" : "application/json" };
		if (token) headers.Authorization = `Bearer ${token}`;
		if (this.#clientName) headers["X-CT-Client"] = this.#clientName;
		let body: Uint8Array | string | undefined;
		if (spec.bytes) {
			body = spec.bytes;
			headers["Content-Type"] = "application/octet-stream";
		} else if (spec.json !== undefined || spec.method === "POST" || spec.method === "PATCH") {
			body = JSON.stringify(spec.json ?? {});
			headers["Content-Type"] = "application/json";
		}
		if (spec.headers) Object.assign(headers, spec.headers);

		const timeoutMs = spec.timeoutMs ?? this.#requestTimeoutMs;
		const maxAttempts = spec.retry ? MAX_ATTEMPTS : 1;
		for (let attempt = 0; ; attempt++) {
			let response: HttpResponse;
			try {
				response = await this.#withTimeout(this.#transport({ url, method: spec.method, headers, body }), timeoutMs);
			} catch (error) {
				const failure = error instanceof ApiError ? error : new ApiError(0, "network", describeNetworkError(error));
				if (attempt + 1 < maxAttempts) {
					this.#log.warn(`${spec.method} ${spec.path}: ${failure.message}; retrying`);
					await this.#sleep(backoffMs(attempt, this.#random));
					continue;
				}
				throw failure;
			}
			if (response.status >= 500 && attempt + 1 < maxAttempts) {
				this.#log.warn(`${spec.method} ${spec.path}: HTTP ${response.status}; retrying`);
				await this.#sleep(backoffMs(attempt, this.#random));
				continue;
			}
			return this.#interpret(spec, response, token);
		}
	}

	#interpret(spec: RequestSpec, response: HttpResponse, token: string | null): HttpResponse {
		const status = response.status;
		if (status >= 200 && status < 300) {
			// A working session re-arms the unauthorized notification.
			if (token) this.#reportedToken = undefined;
			return response;
		}
		if (spec.allow?.includes(status)) return response;

		const fromBody = parseErrorBody(response);
		if (status === 401) {
			// Never report a 401 of a request that carried no token (public endpoints).
			if (token) this.#reportUnauthorized(token);
			throw new ApiError(401, "unauthorized", fromBody?.message ?? "Session expired or invalid");
		}
		const code = fromBody?.code ?? defaultCode(status);
		const message = fromBody?.message ?? (textSnippet(response) || `HTTP ${status}`);
		const retryAfter = parseRetryAfter(response.headers["retry-after"], this.#clock.now());
		throw new ApiError(status, status === 429 ? "rate_limited" : code, message, retryAfter);
	}

	#readToken(): string | null {
		try {
			return this.#getToken();
		} catch (error) {
			this.#log.error("getToken failed", error);
			return null;
		}
	}

	#reportUnauthorized(token: string | null): void {
		if (this.#reportedToken === token) return;
		this.#reportedToken = token;
		if (!this.#onUnauthorized) return;
		try {
			this.#onUnauthorized();
		} catch (error) {
			this.#log.error("onUnauthorized handler failed", error);
		}
	}

	#withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const timer = this.#clock.setTimeout(() => reject(new ApiError(0, "timeout", `No response within ${ms} ms`)), ms);
			promise.then(
				(value) => {
					this.#clock.clearTimeout(timer);
					resolve(value);
				},
				(error: unknown) => {
					this.#clock.clearTimeout(timer);
					reject(error);
				},
			);
		});
	}

	#sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.#clock.setTimeout(resolve, ms);
		});
	}
}

// --- response helpers -----------------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function badResponse(what: string): ApiError {
	return new ApiError(200, "bad_response", `Unexpected response from the server (${what})`);
}

function parseJson(response: HttpResponse): unknown {
	if (response.body.byteLength === 0) throw badResponse(`empty body, HTTP ${response.status}`);
	try {
		return JSON.parse(decoder.decode(response.body));
	} catch {
		throw new ApiError(response.status, "bad_response", "The server answered with something that is not JSON");
	}
}

function asObject<T>(value: unknown, what: string): T {
	if (!isObject(value)) throw badResponse(what);
	return value as T;
}

function arrayOf<T>(value: unknown, what: string): T[] {
	if (!Array.isArray(value)) throw badResponse(what);
	return value as T[];
}

function asLogin(body: unknown, what: string): LoginResult {
	const result = asObject<{ token?: unknown; user?: unknown }>(body, what);
	if (typeof result.token !== "string" || !isObject(result.user)) throw badResponse(what);
	return result as unknown as LoginResult;
}

function asMe(body: unknown): MeResponse {
	const result = asObject<{ user?: unknown; settings?: unknown }>(body, "profile");
	if (!isObject(result.user)) throw badResponse("profile");
	const settings = isObject(result.settings) ? result.settings : {};
	return { user: result.user as unknown as PublicUser, settings: { listed: settings.listed === true } };
}

function asProject(value: unknown, what: string): ProjectInfo {
	if (!isObject(value) || typeof value.id !== "string") throw badResponse(what);
	return value as unknown as ProjectInfo;
}

function asJoin(body: unknown, what: string): JoinResult {
	const result = asObject<{ project?: unknown; role?: unknown }>(body, what);
	const project = asProject(result.project, what);
	if (typeof result.role !== "string") throw badResponse(what);
	return { project, role: result.role as Role };
}

function parseErrorBody(response: HttpResponse): { code?: string; message?: string } | null {
	if (response.body.byteLength === 0) return null;
	try {
		const value: unknown = JSON.parse(decoder.decode(response.body));
		if (!isObject(value) || !isObject(value.error)) return null;
		const code = typeof value.error.code === "string" && value.error.code ? value.error.code : undefined;
		const message = typeof value.error.message === "string" && value.error.message ? value.error.message : undefined;
		return { code, message };
	} catch {
		return null;
	}
}

function textSnippet(response: HttpResponse): string {
	if (response.body.byteLength === 0) return "";
	const text = decoder.decode(response.body.subarray(0, 300)).replace(/\s+/g, " ").trim();
	// Do not surface HTML error pages of proxies as messages.
	return text.startsWith("<") ? "" : text.slice(0, 200);
}

function defaultCode(status: number): string {
	switch (status) {
		case 400:
			return "bad_request";
		case 403:
			return "forbidden";
		case 404:
			return "not_found";
		case 409:
			return "conflict";
		case 410:
			return "expired";
		case 413:
			return "too_large";
		case 415:
			return "unsupported_type";
		case 429:
			return "rate_limited";
		default:
			return status >= 500 ? "server_error" : `http_${status}`;
	}
}

/** `Retry-After` as whole seconds (header is either seconds or an HTTP date). */
function parseRetryAfter(header: string | undefined, now: number): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
	const date = Date.parse(trimmed);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, Math.ceil((date - now) / 1000));
}

function describeNetworkError(error: unknown): string {
	if (error instanceof Error && error.message) {
		const cause = (error as { cause?: unknown }).cause;
		const causeText = cause instanceof Error && cause.message ? ` (${cause.message})` : "";
		return `${error.message}${causeText}`;
	}
	return "Network error";
}
