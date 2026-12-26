// Replacement for Relay's src/debug.ts (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC).
// Written for Canvoyage: the small API of that file the ported code uses (HasLogging, curryLog, isDebugging), logging to the console only.

type LogLevel = "debug" | "log" | "warn" | "error";

/** A logger bound to a prefix. */
export type LogFn = (...args: unknown[]) => void;

let debugging = false;

/** Turn verbose logging (the debug and log levels) on or off. Warnings and errors always print. */
export function setDebugging(debug: boolean): void {
	debugging = debug;
}

/**
 * Whether verbose logging is on: after setDebugging(true), or after
 * `canvoyageDebug = true` is typed into the developer console.
 */
export function isDebugging(): boolean {
	return debugging || (globalThis as { canvoyageDebug?: unknown }).canvoyageDebug === true;
}

/**
 * A logger that writes `initialText` followed by its arguments to the console.
 * The debug and log levels print only while isDebugging() is true (the
 * browser's developer tools show console.debug lines at the "Verbose" level
 * only); warn and error always print.
 */
export function curryLog(initialText: string, level: LogLevel = "log"): LogFn {
	return (...args: unknown[]) => {
		if ((level === "debug" || level === "log") && !isDebugging()) return;
		console[level](initialText, ...args);
	};
}

export class HasLogging {
	protected debug: LogFn;
	protected log: LogFn;
	protected warn: LogFn;
	protected error: LogFn;

	constructor(context?: string) {
		const logContext = context || this.constructor.name;
		this.debug = curryLog(`[${logContext}]`, "debug");
		this.log = curryLog(`[${logContext}]`, "log");
		this.warn = curryLog(`[${logContext}]`, "warn");
		this.error = curryLog(`[${logContext}]`, "error");
	}

	protected setLoggers(context: string): void {
		this.debug = curryLog(`[${context}]`, "debug");
		this.log = curryLog(`[${context}]`, "log");
		this.warn = curryLog(`[${context}]`, "warn");
		this.error = curryLog(`[${context}]`, "error");
	}
}
