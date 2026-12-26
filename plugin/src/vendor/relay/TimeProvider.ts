// Adapted from Relay (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC): src/TimeProvider.ts
// Changes: timers go through `timers` (the window in Obsidian, globalThis elsewhere, so Node can import this file); added systemTimeProvider.

interface TimerHost {
	setTimeout(callback: () => void, ms: number): number;
	clearTimeout(timerId: number): void;
	setInterval(callback: () => unknown, ms: number): number;
	clearInterval(timerId: number): void;
}

/** In Obsidian this is `window`, exactly as before; outside a browser it is the global object. */
const timers = (typeof window !== "undefined" ? window : globalThis) as unknown as TimerHost;

export class DefaultTimeProvider implements TimeProvider {
	timeouts: number[];
	intervals: number[];

	constructor() {
		this.timeouts = [];
		this.intervals = [];
	}

	now(): number {
		return Date.now();
	}

	setInterval(callback: () => unknown, ms: number): number {
		const timer = timers.setInterval(callback, ms);
		this.intervals.push(timer);
		return timer;
	}

	clearInterval(timerId: number): void {
		timers.clearInterval(timerId);
		this.intervals = this.intervals.filter((interval) => interval !== timerId);
	}

	setTimeout(callback: () => void, ms: number): number {
		const timer = timers.setTimeout(() => {
			this.timeouts = this.timeouts.filter((timeout) => timeout !== timer);
			callback();
		}, ms);
		this.timeouts.push(timer);
		return timer;
	}

	clearTimeout(timerId: number): void {
		timers.clearTimeout(timerId);
		this.timeouts = this.timeouts.filter((timeout) => timeout !== timerId);
	}

	destroy(): void {
		for (const timer of [...this.timeouts]) {
			this.clearTimeout(timer);
		}
		this.timeouts = [];
		for (const interval of [...this.intervals]) {
			this.clearInterval(interval);
		}
		this.intervals = [];
	}

	debounce<Args extends unknown[]>(
		func: (...args: Args) => void,
		delay: number = 500,
	): (...args: Args) => void {
		let timer: number | undefined;
		return (...args: Args) => {
			if (timer !== undefined) {
				this.clearTimeout(timer);
			}
			timer = this.setTimeout(() => {
				timer = undefined;
				func(...args);
			}, delay);
		};
	}
}

export interface TimeProvider {
	now: () => number;
	setInterval: (callback: () => unknown, ms: number) => number;
	clearInterval: (timerId: number) => void;
	setTimeout: (callback: () => void, ms: number) => number;
	clearTimeout: (timerId: number) => void;
	destroy: () => void;
	debounce: <Args extends unknown[]>(
		func: (...args: Args) => void,
		delay: number,
	) => (...args: Args) => void;
}

/**
 * The real-time implementation: Date.now() and the window's timers.
 * Shared by every presence object that is not given its own provider.
 * Nothing in the presence code calls its destroy(); every timer it starts
 * is cleared by whoever started it.
 */
export const systemTimeProvider: TimeProvider = new DefaultTimeProvider();
