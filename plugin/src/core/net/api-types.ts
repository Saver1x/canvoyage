// Request and response shapes of the HTTP API (docs/PROTOCOL.md §2). Type-only except ApiError. Erasable TypeScript only.
import type { Limits, PublicUser, Role } from "../../../../shared/protocol.ts";
import type { CanvasJson } from "../../../../shared/canvas-data.ts";

export type { Limits, PublicUser, Role };

/** Error codes of PROTOCOL §2, plus the codes the client itself produces. */
export type ApiErrorCode =
	| "bad_request"
	| "unauthorized"
	| "banned"
	| "forbidden"
	| "not_found"
	| "conflict"
	| "too_large"
	| "unsupported_type"
	| "quota_exceeded"
	| "rate_limited"
	| "invalid_hash"
	| "expired"
	| "github_disabled"
	| "server_error"
	/** The request never produced a response (offline, DNS, refused, reset). `status` is 0. */
	| "network"
	/** No response within the request timeout. `status` is 0. */
	| "timeout"
	/** A 2xx response whose body does not have the documented shape. */
	| "bad_response"
	/** Anything else, e.g. `http_418` for an unexpected status without a JSON error body. */
	| (string & {});

export class ApiError extends Error {
	/** HTTP status, 0 when there was no response. */
	readonly status: number;
	readonly code: ApiErrorCode;
	/** Seconds to wait before retrying, from the `Retry-After` header (429 and some 5xx). */
	readonly retryAfter?: number;

	constructor(status: number, code: ApiErrorCode, message?: string, retryAfter?: number) {
		super(message ?? code);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		if (retryAfter !== undefined) this.retryAfter = retryAfter;
	}
}

export function isApiError(value: unknown): value is ApiError {
	return value instanceof ApiError;
}

/** True for failures worth retrying later: no response, timeout, rate limit and 5xx. */
export function isTransientApiError(value: unknown): boolean {
	return value instanceof ApiError && (value.status === 0 || value.status === 429 || value.status >= 500);
}

// --- config and auth ---------------------------------------------------------------------------------

export interface ServerConfig {
	name: string;
	protocol: number;
	serverVersion: string;
	githubEnabled: boolean;
	devLogin: boolean;
	limits: Limits;
	publicUrl: string;
}

export interface DeviceStart {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	/** Seconds until the code expires. */
	expiresIn: number;
	/** Minimum seconds between polls. */
	interval: number;
}

export type DevicePollResult =
	| { status: "pending" | "slow_down" | "expired" | "denied" }
	| { status: "ok"; token: string; user: PublicUser };

export interface LoginResult {
	token: string;
	user: PublicUser;
}

export interface ProjectInfo {
	id: string;
	name: string;
	ownerId: string;
	createdAt: number;
	updatedAt: number;
}

export interface GuestLoginResult extends LoginResult {
	project: ProjectInfo;
	role?: Role;
}

export interface MeSettings {
	listed: boolean;
}

export interface MeResponse {
	user: PublicUser;
	settings: MeSettings;
}

export interface MePatch {
	name?: string;
	/** `#rrggbb` */
	color?: string;
	listed?: boolean;
}

// --- friends ----------------------------------------------------------------------------------------

export interface FriendEntry {
	user: PublicUser;
	since: number;
}

export interface FriendRequestEntry {
	user: PublicUser;
	at: number;
}

export interface FriendsResponse {
	friends: FriendEntry[];
	incoming: FriendRequestEntry[];
	outgoing: FriendRequestEntry[];
	blocked: PublicUser[];
}

export interface FriendRequestResult {
	status: "pending" | "accepted";
}

// --- projects ---------------------------------------------------------------------------------------

export interface ProjectListItem {
	id: string;
	name: string;
	role: Role;
	owner: PublicUser;
	memberCount: number;
	online: number;
	bytes: number;
	createdAt: number;
	updatedAt: number;
}

export interface ProjectMember {
	user: PublicUser;
	role: Role;
	online: boolean;
	joinedAt: number;
}

/** A pending direct invitation as the owner sees it (`project` and `from` are present in the answer to `inviteFriend`). */
export interface OutgoingInvitation {
	id: string;
	role: Role;
	createdAt: number;
	/** The invited friend. */
	to: PublicUser;
	project?: { id: string; name: string };
	from?: PublicUser;
}

export interface InviteLink {
	code: string;
	url: string;
	deepLink: string;
	role: Role;
	expiresAt: number;
	maxUses: number;
	uses: number;
	guestAllowed: boolean;
}

export interface CreateLinkOptions {
	role: "editor" | "viewer";
	/** 1..168, default 168 */
	ttlHours?: number;
	/** 1..100, default 10 */
	maxUses?: number;
	guestAllowed?: boolean;
}

export interface ProjectDetails {
	project: ProjectInfo;
	role: Role;
	members: ProjectMember[];
	/** Owner only. */
	invitations?: OutgoingInvitation[];
	/** Owner only. */
	links?: InviteLink[];
}

export interface IncomingInvitation {
	id: string;
	project: { id: string; name: string };
	from: PublicUser;
	role: Role;
	createdAt: number;
}

/** Result of accepting an invitation or a link. */
export interface JoinResult {
	project: ProjectInfo;
	role: Role;
}

/** Public preview of a link invitation (`GET /api/links/:code`). */
export interface LinkPreview {
	projectName: string;
	ownerLogin: string;
	role: Role;
	guestAllowed: boolean;
	expiresAt: number;
}

// --- history ----------------------------------------------------------------------------------------

export interface HistoryVersion {
	id: string;
	createdAt: number;
	by?: PublicUser;
	label?: string;
	size: number;
}

export type HistoryContent =
	| { id: string; createdAt: number; kind: "md"; text: string }
	| { id: string; createdAt: number; kind: "canvas"; data: CanvasJson };

// --- blobs ------------------------------------------------------------------------------------------

export interface BlobInfo {
	hash: string;
	size: number;
	mime: string;
}
