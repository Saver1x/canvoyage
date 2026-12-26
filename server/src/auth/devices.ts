// Device codes this server handed out. Poll requests are forwarded to GitHub only for codes issued here, so the
// endpoint cannot be used as an open proxy for our OAuth client id. Codes are kept as hashes, in memory.
import type { Clock } from "../app.ts";
import { sha256Hex } from "../util/crypto.ts";

const MAX_ENTRIES = 5000;

export class DeviceRegistry {
	private readonly entries = new Map<string, number>();
	private readonly clock: Clock;

	constructor(clock: Clock) {
		this.clock = clock;
	}

	add(deviceCode: string, expiresInSeconds: number): void {
		this.sweep();
		if (this.entries.size >= MAX_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.entries.delete(oldest);
		}
		this.entries.set(sha256Hex(deviceCode), this.clock.now() + expiresInSeconds * 1000 + 30_000);
	}

	has(deviceCode: string): boolean {
		const expiry = this.entries.get(sha256Hex(deviceCode));
		return expiry !== undefined && expiry > this.clock.now();
	}

	forget(deviceCode: string): void {
		this.entries.delete(sha256Hex(deviceCode));
	}

	sweep(): number {
		const now = this.clock.now();
		let removed = 0;
		for (const [key, expiry] of this.entries) {
			if (expiry <= now) {
				this.entries.delete(key);
				removed++;
			}
		}
		return removed;
	}

	get size(): number {
		return this.entries.size;
	}
}
