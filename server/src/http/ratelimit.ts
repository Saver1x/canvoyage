// Per-key token buckets (keys are client addresses). Memory is bounded: idle buckets are swept and the oldest are
// dropped when the table grows too large.

interface Bucket {
	tokens: number;
	last: number;
}

export interface TakeResult {
	ok: boolean;
	retryAfterSeconds: number;
}

export class RateLimiter {
	private readonly buckets = new Map<string, Bucket>();
	private readonly now: () => number;
	private readonly maxEntries: number;

	constructor(now: () => number, maxEntries = 50_000) {
		this.now = now;
		this.maxEntries = maxEntries;
	}

	private refill(key: string, capacity: number, perMinute: number): Bucket {
		const now = this.now();
		let bucket = this.buckets.get(key);
		if (bucket) {
			this.buckets.delete(key); // re-inserted below: keeps the Map ordered by recency
			const elapsed = Math.max(0, now - bucket.last);
			bucket.tokens = Math.min(capacity, bucket.tokens + (elapsed * perMinute) / 60_000);
			bucket.last = now;
		} else {
			bucket = { tokens: capacity, last: now };
		}
		this.buckets.set(key, bucket);
		if (this.buckets.size > this.maxEntries) {
			const oldest = this.buckets.keys().next().value;
			if (oldest !== undefined) this.buckets.delete(oldest);
		}
		return bucket;
	}

	/** Consume `cost` tokens from the bucket `category`/`key`, which holds `capacity` and refills `perMinute` per minute. */
	take(category: string, key: string, capacity: number, perMinute: number, cost = 1): TakeResult {
		const bucket = this.refill(`${category}\u0000${key}`, capacity, perMinute);
		if (bucket.tokens >= cost) {
			bucket.tokens -= cost;
			return { ok: true, retryAfterSeconds: 0 };
		}
		const missing = cost - bucket.tokens;
		return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((missing / perMinute) * 60)) };
	}

	/** Whether at least one token is available, without consuming it. */
	hasToken(category: string, key: string, capacity: number, perMinute: number): boolean {
		return this.refill(`${category}\u0000${key}`, capacity, perMinute).tokens >= 1;
	}

	/** Drop buckets that have been idle long enough to be full again. */
	sweep(idleMs = 15 * 60_000): number {
		const cutoff = this.now() - idleMs;
		let removed = 0;
		for (const [key, bucket] of this.buckets) {
			if (bucket.last < cutoff) {
				this.buckets.delete(key);
				removed++;
			}
		}
		return removed;
	}

	get size(): number {
		return this.buckets.size;
	}

	clear(): void {
		this.buckets.clear();
	}
}
