// Time source for the core. Production code uses `systemClock`; tests inject `ManualClock` so that timeouts,
// backoff and keep-alives are driven deterministically. Erasable TypeScript only.
import type { Clock } from "./types.ts";

export const systemClock: Clock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
	clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

interface ManualTimer {
	id: number;
	due: number;
	seq: number;
	fn: () => void;
}

/** One macrotask turn of the real event loop: lets I/O callbacks and promise continuations run. */
function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}

/**
 * A clock that only moves when told to. `advance` runs every timer that becomes due, in order of due time
 * (ties: creation order), including timers scheduled by the callbacks themselves when they fall inside the window.
 */
export class ManualClock implements Clock {
	private time: number;
	private nextId = 1;
	private nextSeq = 1;
	private readonly timers = new Map<number, ManualTimer>();

	constructor(start = 0) {
		this.time = start;
	}

	now(): number {
		return this.time;
	}

	setTimeout(fn: () => void, ms: number): number {
		const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0;
		const timer: ManualTimer = { id: this.nextId++, due: this.time + delay, seq: this.nextSeq++, fn };
		this.timers.set(timer.id, timer);
		return timer.id;
	}

	clearTimeout(handle: unknown): void {
		if (typeof handle === "number") this.timers.delete(handle);
	}

	/** Number of timers that have not fired yet. */
	get pendingCount(): number {
		return this.timers.size;
	}

	/** Due time of the earliest pending timer, or null. */
	nextDue(): number | null {
		const timer = this.earliest(Infinity);
		return timer ? timer.due : null;
	}

	/** Move time forward by `ms`, firing due timers synchronously. */
	advance(ms: number): void {
		const target = this.time + Math.max(0, ms);
		for (;;) {
			const timer = this.earliest(target);
			if (!timer) break;
			this.timers.delete(timer.id);
			if (timer.due > this.time) this.time = timer.due;
			timer.fn();
		}
		this.time = target;
	}

	/**
	 * Like `advance`, but yields to the real event loop after every fired timer so that promise continuations and I/O
	 * triggered by a timer can schedule follow-up timers that still fall inside the window.
	 */
	async advanceAsync(ms: number): Promise<void> {
		const target = this.time + Math.max(0, ms);
		for (;;) {
			const timer = this.earliest(target);
			if (!timer) break;
			this.timers.delete(timer.id);
			if (timer.due > this.time) this.time = timer.due;
			timer.fn();
			await yieldToEventLoop();
		}
		this.time = target;
	}

	/** Jump to the next pending timer (if any) and fire everything due at that time. Returns false when idle. */
	async tick(): Promise<boolean> {
		const due = this.nextDue();
		if (due === null) return false;
		await this.advanceAsync(Math.max(0, due - this.time));
		return true;
	}

	/** Drop all pending timers (test teardown). */
	clear(): void {
		this.timers.clear();
	}

	private earliest(limit: number): ManualTimer | null {
		let best: ManualTimer | null = null;
		for (const timer of this.timers.values()) {
			if (timer.due > limit) continue;
			if (!best || timer.due < best.due || (timer.due === best.due && timer.seq < best.seq)) best = timer;
		}
		return best;
	}
}
