import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { signJwt, verifyJwt, type JwtClaims } from "../src/auth/jwt.ts";

const secret = Buffer.from("s".repeat(48));
const now = 1_800_000_000;
const claims: JwtClaims = { sub: "dev:alice", tv: 3, iat: now, exp: now + 3600 };

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const sign = (input: string, key: Buffer = secret): string => createHmac("sha256", key).update(input).digest("base64url");

function forge(header: unknown, payload: unknown, key: Buffer = secret): string {
	const input = `${b64(header)}.${b64(payload)}`;
	return `${input}.${sign(input, key)}`;
}

describe("JWT (HS256)", () => {
	it("round-trips claims, including the guest project binding", () => {
		const token = signJwt(claims, secret);
		assert.deepEqual(verifyJwt(token, secret, now + 10), claims);
		const guest = { ...claims, sub: "guest:1", gp: "p_" + "a".repeat(24) };
		assert.deepEqual(verifyJwt(signJwt(guest, secret), secret, now + 10), guest);
	});

	it("is a standard three-part token with an HS256 header", () => {
		const parts = signJwt(claims, secret).split(".");
		assert.equal(parts.length, 3);
		assert.deepEqual(JSON.parse(Buffer.from(parts[0], "base64url").toString()), { alg: "HS256", typ: "JWT" });
		assert.equal(parts[2], sign(`${parts[0]}.${parts[1]}`));
	});

	it("rejects expired tokens and tokens from the future", () => {
		const token = signJwt(claims, secret);
		assert.equal(verifyJwt(token, secret, claims.exp), null);
		assert.equal(verifyJwt(token, secret, claims.exp + 1), null);
		assert.ok(verifyJwt(token, secret, claims.exp - 1));
		assert.equal(verifyJwt(token, secret, now - 3600), null, "issued far in the future of this clock");
		assert.equal(verifyJwt(signJwt({ ...claims, exp: claims.iat }, secret), secret, now), null, "exp must be after iat");
	});

	it("rejects a wrong secret, a changed payload and a changed signature", () => {
		const token = signJwt(claims, secret);
		assert.equal(verifyJwt(token, Buffer.from("x".repeat(48)), now), null);
		const [h, , s] = token.split(".");
		const evil = b64({ ...claims, sub: "dev:root" });
		assert.equal(verifyJwt(`${h}.${evil}.${s}`, secret, now), null);
		const flipped = s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");
		assert.equal(verifyJwt(`${h}.${token.split(".")[1]}.${flipped}`, secret, now), null);
		assert.equal(verifyJwt(`${h}.${token.split(".")[1]}.${s.slice(0, 10)}`, secret, now), null, "short signature");
		assert.equal(verifyJwt(`${h}.${token.split(".")[1]}.${s}${s}`, secret, now), null, "long signature");
	});

	it("never accepts another algorithm, however well it is signed", () => {
		assert.equal(verifyJwt(`${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`, secret, now), null);
		assert.equal(verifyJwt(`${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.x`, secret, now), null);
		assert.equal(verifyJwt(forge({ alg: "HS512", typ: "JWT" }, claims), secret, now), null);
		assert.equal(verifyJwt(forge({ alg: "hs256", typ: "JWT" }, claims), secret, now), null);
		assert.equal(verifyJwt(forge({ alg: "HS256" }, claims), secret, now), null, "header must be exactly the one the server writes");
		assert.equal(verifyJwt(forge({ alg: "RS256", typ: "JWT" }, claims), secret, now), null);
	});

	it("validates the claims it reads", () => {
		const header = { alg: "HS256", typ: "JWT" };
		const good = { sub: "dev:a", tv: 0, iat: now, exp: now + 100 };
		assert.ok(verifyJwt(forge(header, good), secret, now));
		for (const bad of [
			{ ...good, sub: "" },
			{ ...good, sub: 5 },
			{ ...good, sub: "x".repeat(201) },
			{ ...good, tv: -1 },
			{ ...good, tv: 1.5 },
			{ ...good, tv: "1" },
			{ ...good, iat: "now" },
			{ ...good, exp: null },
			{ ...good, gp: "p_short" },
			{ ...good, gp: 7 },
		]) {
			assert.equal(verifyJwt(forge(header, bad), secret, now), null, JSON.stringify(bad));
		}
		assert.equal(verifyJwt(forge(header, [1, 2]), secret, now), null);
		assert.equal(verifyJwt(forge(header, "text"), secret, now), null);
	});

	it("returns null for malformed input and never throws", () => {
		const garbage: unknown[] = [undefined, null, 5, {}, [], "", ".", "..", "a.b", "a.b.c.d", "a b.c.d", "é.é.é", "x".repeat(5000), "a..c", ".b.c", `${b64({})}.${b64({})}.`];
		for (const value of garbage) assert.equal(verifyJwt(value, secret, now), null);
		let seed = 12345;
		const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
		const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.";
		for (let i = 0; i < 500; i++) {
			let text = "";
			const length = Math.floor(rnd() * 200);
			for (let j = 0; j < length; j++) text += alphabet[Math.floor(rnd() * alphabet.length)];
			assert.equal(verifyJwt(text, secret, now), null);
		}
	});
});
