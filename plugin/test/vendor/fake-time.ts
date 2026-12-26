// Test helper: a TimeProvider whose clock moves only when a test advances it. Not a test file itself.
import type { TimeProvider } from "../../src/vendor/relay/TimeProvider.ts";

interface PendingTimer {
	at: number;
	callback: () => void;
	/** Set for intervals: the period the timer is re-armed with each time it runs. */
	every?: number;
}

export class FakeTimeProvider implements TimeProvider {
	time: number;
	private nextId = 1;
	private readonly timers = new Map<number, PendingTimer>();

	constructor(start = 1_000) {
		this.time = start;
	}

	now = (): number => this.time;

	setTimeout = (callback: () => void, ms: number): number => {
		const id = this.nextId++;
		this.timers.set(id, { at: this.time + Math.max(0, ms), callback });
		return id;
	};

	clearTimeout = (timerId: number): void => {
		this.timers.delete(timerId);
	};

	setInterval = (callback: () => unknown, ms: number): number => {
		const id = this.nextId++;
		const every = Math.max(1, ms);
		this.timers.set(id, { at: this.time + every, callback: () => void callback(), every });
		return id;
	};

	clearInterval = (timerId: number): void => {
		this.timers.delete(timerId);
	};

	debounce = <Args extends unknown[]>(func: (...args: Args) => void, delay: number): ((...args: Args) => void) => {
		let timer: number | undefined;
		return (...args: Args) => {
			if (timer !== undefined) this.clearTimeout(timer);
			timer = this.setTimeout(() => {
				timer = undefined;
				func(...args);
			}, delay);
		};
	};

	destroy = (): void => {
		this.timers.clear();
	};

	/** How many timers and intervals are waiting. */
	get pending(): number {
		return this.timers.size;
	}

	/** Move the clock forward, running every timer that falls due, in order, with the clock set to its due time. */
	advance(ms: number): void {
		const target = this.time + ms;
		for (;;) {
			let nextId: number | null = null;
			let next: PendingTimer | null = null;
			for (const [id, timer] of this.timers) {
				if (timer.at <= target && (next === null || timer.at < next.at)) {
					nextId = id;
					next = timer;
				}
			}
			if (next === null || nextId === null) break;
			this.time = Math.max(this.time, next.at);
			if (next.every !== undefined) this.timers.set(nextId, { ...next, at: next.at + next.every });
			else this.timers.delete(nextId);
			next.callback();
		}
		this.time = target;
	}
}
