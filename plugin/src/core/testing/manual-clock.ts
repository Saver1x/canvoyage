// A deterministic Clock for tests: time moves only when the test calls advance(). No real timers are ever created.
import type { Clock } from "../types.ts";

export interface ManualClock extends Clock {
	/** Move time forward, firing due timers in order. Between timers microtasks and I/O callbacks get a chance to run. */
	advance(ms: number): Promise<void>;
	/** Number of timers that have not fired yet. */
	pending(): number;
	/** Set the time without firing timers (timers scheduled in between fire on the next advance). */
	set(ms: number): void;
	/** Drop every pending timer (end of a test). */
	clear(): void;
}

interface Timer {
	id: number;
	at: number;
	fn: () => void;
}

export const TEST_EPOCH = 1_800_000_000_000;

/** Lets pending promise callbacks and completed I/O run. */
export function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

export function createManualClock(start = TEST_EPOCH): ManualClock {
	let time = start;
	let nextId = 1;
	let timers: Timer[] = [];
	return {
		now: () => time,
		setTimeout(fn, ms) {
			const timer: Timer = { id: nextId++, at: time + Math.max(0, ms), fn };
			timers.push(timer);
			return timer.id;
		},
		clearTimeout(handle) {
			timers = timers.filter((t) => t.id !== handle);
		},
		async advance(ms) {
			const target = time + ms;
			for (let guard = 0; ; guard++) {
				if (guard > 100000) throw new Error("manual clock: timers keep rescheduling themselves");
				let next: Timer | null = null;
				for (const t of timers) {
					if (t.at <= target && (next === null || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
				}
				if (next === null) break;
				timers = timers.filter((t) => t !== next);
				time = Math.max(time, next.at);
				next.fn();
				await yieldToEventLoop();
			}
			time = target;
		},
		pending: () => timers.length,
		set(ms) {
			time = ms;
		},
		clear() {
			timers = [];
		},
	};
}
