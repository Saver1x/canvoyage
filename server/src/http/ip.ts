import type { IncomingMessage } from "node:http";
import * as net from "node:net";

function stripMapped(address: string): string {
	return address.startsWith("::ffff:") && net.isIPv4(address.slice(7)) ? address.slice(7) : address;
}

function expandIpv6(address: string): string[] | null {
	let text = address.split("%")[0].toLowerCase();
	if (text.includes(".")) {
		const idx = text.lastIndexOf(":");
		const parts = text.slice(idx + 1).split(".").map(Number);
		if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
		text = `${text.slice(0, idx + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] === "" ? [] : halves[0].split(":");
	const tail = halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
	const missing = 8 - head.length - tail.length;
	if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
	const groups = halves.length === 1 ? head : [...head, ...Array<string>(missing).fill("0"), ...tail];
	return groups.map((g) => g.padStart(4, "0"));
}

/** The key a client is rate limited by: IPv4 address, or the /64 prefix of an IPv6 address. */
export function rateKey(address: string): string {
	const ip = stripMapped(address);
	if (net.isIPv6(ip)) {
		const groups = expandIpv6(ip);
		if (groups) return `${groups.slice(0, 4).join(":")}::/64`;
	}
	return ip;
}

/**
 * The address of the client. With `trustProxy` the address comes from the proxy headers: Cloudflare's own
 * `CF-Connecting-IP` when present, else the first `X-Forwarded-For` entry; both must be valid IP addresses.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
	const remote = stripMapped(req.socket?.remoteAddress ?? "unknown");
	if (!trustProxy) return remote;
	const cf = req.headers["cf-connecting-ip"];
	if (typeof cf === "string" && net.isIP(cf.trim())) return stripMapped(cf.trim());
	const forwarded = req.headers["x-forwarded-for"];
	const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
	if (first && net.isIP(first)) return stripMapped(first);
	return remote;
}
