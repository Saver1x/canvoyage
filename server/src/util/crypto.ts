import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export function hmacSha256(key: Uint8Array, data: string): Buffer {
	return createHmac("sha256", key).update(data).digest();
}

/** Constant-time comparison of two strings of any length (hashing first keeps the length from leaking). */
export function safeEqual(a: string, b: string): boolean {
	return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export function randomHex(bytes: number): string {
	return randomBytes(bytes).toString("hex");
}

const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** CSPRNG string over [A-Za-z0-9]; `randomInt` draws without modulo bias. */
export function randomCode(length: number): string {
	let out = "";
	for (let i = 0; i < length; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
	return out;
}
