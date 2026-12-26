// Structured one-line JSON logs. Callers pass only ids and counts; as a second line of defence, values of keys that
// look like secrets are replaced, so a careless call cannot leak a token.

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type LogSink = (line: string) => void;

export interface Logger {
	debug(msg: string, fields?: Record<string, unknown>): void;
	info(msg: string, fields?: Record<string, unknown>): void;
	warn(msg: string, fields?: Record<string, unknown>): void;
	error(msg: string, fields?: Record<string, unknown>): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const SECRET_KEY = /token|secret|authorization|password|cookie|devicecode|usercode|^code$|query/i;

export function parseLogLevel(value: string | undefined, fallback: LogLevel = "info"): LogLevel {
	const v = (value ?? "").trim().toLowerCase();
	return v === "debug" || v === "info" || v === "warn" || v === "error" || v === "silent" ? v : fallback;
}

function plain(value: unknown, depth = 0): unknown {
	if (value instanceof Error) return `${value.name}: ${value.message}`;
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}…` : value;
	if (typeof value === "bigint") return value.toString();
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
	if (depth >= 2) return "[object]";
	if (Array.isArray(value)) return value.slice(0, 20).map((v) => plain(v, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : plain(v, depth + 1);
	return out;
}

export function createLogger(options: { level?: LogLevel; sink?: LogSink; now?: () => number } = {}): Logger {
	const threshold = ORDER[options.level ?? "info"];
	const sink: LogSink = options.sink ?? ((line) => process.stdout.write(line + "\n"));
	const now = options.now ?? Date.now;
	const emit = (level: Exclude<LogLevel, "silent">, msg: string, fields?: Record<string, unknown>): void => {
		if (ORDER[level] < threshold) return;
		const record: Record<string, unknown> = { ts: new Date(now()).toISOString(), level, msg };
		if (fields) {
			for (const [k, v] of Object.entries(fields)) {
				if (k === "ts" || k === "level" || k === "msg") continue;
				const value = SECRET_KEY.test(k) ? "[redacted]" : plain(v);
				if (value !== undefined) record[k] = value;
			}
		}
		try {
			sink(JSON.stringify(record));
		} catch {
			/* a failing sink must never break the server */
		}
	};
	return {
		debug: (msg, fields) => emit("debug", msg, fields),
		info: (msg, fields) => emit("info", msg, fields),
		warn: (msg, fields) => emit("warn", msg, fields),
		error: (msg, fields) => emit("error", msg, fields),
	};
}

export const silentLogger: Logger = createLogger({ level: "silent" });
