// API error type. The set of codes and their HTTP statuses is fixed by docs/PROTOCOL.md §2.

export type ErrorCode =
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
	| "server_error";

export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
	bad_request: 400,
	unauthorized: 401,
	banned: 403,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	too_large: 413,
	unsupported_type: 415,
	quota_exceeded: 413,
	rate_limited: 429,
	invalid_hash: 400,
	expired: 410,
	github_disabled: 404,
	server_error: 500,
};

export class ApiError extends Error {
	readonly code: ErrorCode;
	readonly status: number;
	readonly headers: Record<string, string>;
	/** The body of the request was not (fully) read: the connection must be closed after the answer. */
	readonly closeConnection: boolean;

	constructor(code: ErrorCode, message: string, options: { headers?: Record<string, string>; closeConnection?: boolean } = {}) {
		super(message);
		this.name = "ApiError";
		this.code = code;
		this.status = ERROR_STATUS[code];
		this.headers = options.headers ?? {};
		this.closeConnection = options.closeConnection ?? false;
	}
}

export const badRequest = (message: string): ApiError => new ApiError("bad_request", message);
export const unauthorized = (message = "authentication required"): ApiError => new ApiError("unauthorized", message);
export const forbidden = (message = "not allowed"): ApiError => new ApiError("forbidden", message);
export const notFound = (message = "not found"): ApiError => new ApiError("not_found", message);
export const conflict = (message: string): ApiError => new ApiError("conflict", message);
