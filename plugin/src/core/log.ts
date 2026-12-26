// Loggers for the core. Erasable TypeScript only.
import type { Logger } from "./types.ts";

export const silentLogger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
};

/** Logger that writes to the console with a `[prefix]` tag. `debug` is only printed when `debug` is true. */
export function consoleLogger(prefix: string, debug = false): Logger {
	const tag = `[${prefix}]`;
	return {
		debug: (...args) => {
			if (debug) console.debug(tag, ...args);
		},
		info: (...args) => console.info(tag, ...args),
		warn: (...args) => console.warn(tag, ...args),
		error: (...args) => console.error(tag, ...args),
	};
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
	level: LogLevel;
	args: unknown[];
	/** Arguments joined into one line (errors rendered with their message). */
	text: string;
}

export interface MemoryLogger extends Logger {
	readonly entries: LogEntry[];
	/** True when an entry at `level` (any level when omitted) contains `needle` in its text. */
	has(needle: string, level?: LogLevel): boolean;
	count(level?: LogLevel): number;
	clear(): void;
}

function render(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Error) return value.message;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** Logger that keeps every entry in memory; used by tests to assert on warnings and errors. */
export function memoryLogger(): MemoryLogger {
	const entries: LogEntry[] = [];
	const add = (level: LogLevel, args: unknown[]) => {
		entries.push({ level, args, text: args.map(render).join(" ") });
	};
	return {
		entries,
		debug: (...args) => add("debug", args),
		info: (...args) => add("info", args),
		warn: (...args) => add("warn", args),
		error: (...args) => add("error", args),
		has: (needle, level) => entries.some((entry) => (!level || entry.level === level) && entry.text.includes(needle)),
		count: (level) => entries.filter((entry) => !level || entry.level === level).length,
		clear: () => {
			entries.length = 0;
		},
	};
}
