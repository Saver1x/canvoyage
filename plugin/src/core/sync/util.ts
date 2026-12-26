// Small async helpers shared by the sync engine. No Obsidian imports; timers go through the injected Clock.
import type { Clock } from "../types.ts";

export function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

/** The `code` an API error carries (PROTOCOL error codes such as `too_large`), or "". */
export function errorCode(error: unknown): string {
	if (typeof error !== "object" || error === null) return "";
	const record = error as { code?: unknown; error?: { code?: unknown } };
	if (typeof record.code === "string") return record.code;
	if (typeof record.error?.code === "string") return record.error.code;
	return "";
}

export function errorStatus(error: unknown): number {
	if (typeof error !== "object" || error === null) return 0;
	const record = error as { status?: unknown; statusCode?: unknown };
	if (typeof record.status === "number") return record.status;
	if (typeof record.statusCode === "number") return record.statusCode;
	return 0;
}

export interface SerialQueue {
	/** Run `task` after everything queued before it. A failing task rejects its own promise only. */
	run<T>(task: () => Promise<T> | T): Promise<T>;
	/** Number of queued plus running tasks. */
	readonly size: number;
	/** Resolves once the queue is empty (including tasks added while waiting). */
	idle(): Promise<void>;
}

export function createSerialQueue(): SerialQueue {
	let tail: Promise<unknown> = Promise.resolve();
	let size = 0;
	return {
		run<T>(task: () => Promise<T> | T): Promise<T> {
			size++;
			const result = tail.then(task);
			tail = result.then(
				() => {
					size--;
				},
				() => {
					size--;
				},
			);
			return result;
		},
		get size() {
			return size;
		},
		async idle() {
			while (size > 0) await tail;
		},
	};
}

export interface Pool {
	run<T>(task: () => Promise<T>): Promise<T>;
	readonly active: number;
	readonly waiting: number;
}

/** Limits how many tasks run at once; the rest wait in FIFO order. */
export function createPool(limit: number): Pool {
	let active = 0;
	const waiting: Array<() => void> = [];
	return {
		async run<T>(task: () => Promise<T>): Promise<T> {
			if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
			active++;
			try {
				return await task();
			} finally {
				active--;
				waiting.shift()?.();
			}
		},
		get active() {
			return active;
		},
		get waiting() {
			return waiting.length;
		},
	};
}

export interface Debouncer {
	trigger(): void;
	cancel(): void;
	/** Run now if a run is pending. */
	flush(): void;
	readonly pending: boolean;
}

/** Trailing debounce with a maximum wait, on the injected clock (never leaves a timer behind after cancel()). */
export function createDebouncer(clock: Clock, fn: () => void, delayMs: number, maxWaitMs: number): Debouncer {
	let handle: unknown = null;
	let firstAt = 0;
	const fire = () => {
		handle = null;
		fn();
	};
	return {
		trigger() {
			const now = clock.now();
			if (handle === null) {
				firstAt = now;
			} else {
				clock.clearTimeout(handle);
			}
			const wait = Math.max(0, Math.min(delayMs, maxWaitMs - (now - firstAt)));
			handle = clock.setTimeout(fire, wait);
		},
		cancel() {
			if (handle !== null) clock.clearTimeout(handle);
			handle = null;
		},
		flush() {
			if (handle === null) return;
			clock.clearTimeout(handle);
			fire();
		},
		get pending() {
			return handle !== null;
		},
	};
}

/** A promise that can be resolved from outside. */
export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}
export function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** Short non-cryptographic fingerprint of a string (two FNV-style hashes, 16 hex chars): names a content version, nothing more. */
export function fingerprint(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9 ^ text.length;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193);
		h2 = Math.imul(h2 + c + i, 0x5bd1e995);
		h2 ^= h2 >>> 13;
	}
	return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** `YYYY-MM-DD HH-mm-ss` in UTC, safe for file names on every platform. */
export function stampForFileName(ms: number): string {
	const d = new Date(ms);
	const p = (n: number, len = 2) => String(n).padStart(len, "0");
	return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}-${p(d.getUTCMinutes())}-${p(d.getUTCSeconds())}`;
}
