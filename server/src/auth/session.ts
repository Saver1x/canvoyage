// Session tokens: issuing and checking them against the database (token version, bans, guest binding).
import type { App } from "../app.ts";
import { isLoginAllowed } from "../config.ts";
import { ApiError, forbidden, unauthorized } from "../errors.ts";
import { getUserById, isBanned, type UserRow } from "../services/users.ts";
import { signJwt, verifyJwt, type JwtClaims } from "./jwt.ts";

export const SESSION_LIFETIME_SECONDS = 30 * 24 * 3600;
export const PRIVATE_SERVER_MESSAGE = "this server is private: your GitHub account is not on its list of allowed people";

export interface AuthContext {
	user: UserRow;
	claims: JwtClaims;
	/** The only project a guest token may touch, or null for a normal account. */
	guestProject: string | null;
}

/** Issue a session token. Guests get a project binding and a lifetime that ends with their invitation. */
export function issueToken(app: App, user: UserRow, options: { guestProject?: string; expiresAtMs?: number } = {}): string {
	const nowSeconds = Math.floor(app.clock.now() / 1000);
	const wanted = options.expiresAtMs !== undefined ? Math.floor(options.expiresAtMs / 1000) : nowSeconds + SESSION_LIFETIME_SECONDS;
	const exp = Math.min(wanted, nowSeconds + SESSION_LIFETIME_SECONDS);
	const claims: JwtClaims = { sub: user.id, tv: user.token_version, iat: nowSeconds, exp: Math.max(exp, nowSeconds + 1) };
	if (options.guestProject !== undefined) claims.gp = options.guestProject;
	return signJwt(claims, app.secrets.jwtSecret);
}

/** Verify a session token and load its user. Throws 401 `unauthorized` or 403 `banned`. */
export function authenticateToken(app: App, token: string | null | undefined): AuthContext {
	if (!token) throw unauthorized("authentication required");
	const nowMs = app.clock.now();
	const claims = verifyJwt(token, app.secrets.jwtSecret, Math.floor(nowMs / 1000));
	if (!claims) throw unauthorized("invalid or expired token");
	const user = getUserById(app.db, claims.sub);
	if (!user) throw unauthorized("invalid or expired token");
	if (isBanned(app.db, user.id)) throw new ApiError("banned", "this account is banned");
	if (claims.tv !== user.token_version) throw unauthorized("this session was revoked, sign in again");
	// A GitHub account that is no longer on the list of this private server loses access at once, whatever its token says.
	if (user.kind === "github" && !isLoginAllowed(app.cfg, user.login)) throw forbidden(PRIVATE_SERVER_MESSAGE);
	if (user.kind === "guest") {
		if (claims.gp === undefined) throw unauthorized("invalid or expired token");
		if (user.guest_expires_at !== null && user.guest_expires_at <= nowMs) throw unauthorized("invalid or expired token");
	} else if (claims.gp !== undefined) {
		throw unauthorized("invalid or expired token");
	}
	return { user, claims, guestProject: claims.gp ?? null };
}

export function bearerToken(header: string | undefined): string | null {
	if (!header) return null;
	const match = /^Bearer ([A-Za-z0-9._~+/=-]{1,2048})$/i.exec(header.trim());
	return match ? match[1] : null;
}
