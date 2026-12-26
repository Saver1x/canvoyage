// HS256 JSON Web Tokens on node:crypto. Only HS256 is ever accepted; the signature is checked in constant time
// before the payload is parsed. Times (`iat`, `exp`) are seconds, as RFC 7519 defines NumericDate.
import { createHmac, timingSafeEqual } from "node:crypto";
import { PROJECT_ID_RE } from "../../../shared/protocol.ts";

export interface JwtClaims {
	/** User id. */
	sub: string;
	/** Token version: must equal the user's current version. */
	tv: number;
	iat: number;
	exp: number;
	/** Guest tokens only: the single project the token is bound to. */
	gp?: string;
}

const HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 2048;
const CLOCK_SKEW_SECONDS = 120;

function sign(data: string, secret: Uint8Array): Buffer {
	return createHmac("sha256", secret).update(data).digest();
}

export function signJwt(claims: JwtClaims, secret: Uint8Array): string {
	const payload: Record<string, unknown> = { sub: claims.sub, tv: claims.tv, iat: claims.iat, exp: claims.exp };
	if (claims.gp !== undefined) payload.gp = claims.gp;
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const signingInput = `${HEADER}.${body}`;
	return `${signingInput}.${sign(signingInput, secret).toString("base64url")}`;
}

/** Returns the claims of a valid, unexpired token, or null for anything else. Never throws. */
export function verifyJwt(token: unknown, secret: Uint8Array, nowSeconds: number): JwtClaims | null {
	if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	const [headerPart, bodyPart, signaturePart] = parts;
	if (!SEGMENT.test(headerPart) || !SEGMENT.test(bodyPart) || !SEGMENT.test(signaturePart)) return null;
	// The header must be exactly the one this server writes; this rejects "none", other algorithms and key-confusion tricks.
	if (headerPart !== HEADER) return null;
	const expected = sign(`${headerPart}.${bodyPart}`, secret).toString("base64url");
	const given = Buffer.from(signaturePart, "utf8");
	const want = Buffer.from(expected, "utf8");
	if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
	let payload: unknown;
	try {
		payload = JSON.parse(Buffer.from(bodyPart, "base64url").toString("utf8"));
	} catch {
		return null;
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
	const p = payload as Record<string, unknown>;
	if (typeof p.sub !== "string" || p.sub.length === 0 || p.sub.length > 200) return null;
	if (!Number.isSafeInteger(p.tv) || (p.tv as number) < 0) return null;
	if (!Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp)) return null;
	const iat = p.iat as number;
	const exp = p.exp as number;
	if (exp <= nowSeconds || exp <= iat) return null;
	if (iat > nowSeconds + CLOCK_SKEW_SECONDS) return null;
	let gp: string | undefined;
	if (p.gp !== undefined) {
		if (typeof p.gp !== "string" || !PROJECT_ID_RE.test(p.gp)) return null;
		gp = p.gp;
	}
	const claims: JwtClaims = { sub: p.sub, tv: p.tv as number, iat, exp };
	if (gp !== undefined) claims.gp = gp;
	return claims;
}
