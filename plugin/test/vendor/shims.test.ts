// The small replacements written for Canvoyage: uuid, debug (logging), trackPromise, and the real-time TimeProvider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { uuidv4 } from "../../src/vendor/relay/uuid.ts";
import { HasLogging, curryLog, isDebugging, setDebugging } from "../../src/vendor/relay/debug.ts";
import { trackPromise } from "../../src/vendor/relay/trackPromise.ts";
import { DefaultTimeProvider, systemTimeProvider } from "../../src/vendor/relay/TimeProvider.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// uuid
// ---------------------------------------------------------------------------------------------

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function withCrypto(value: unknown, run: () => void): void {
	const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
	Object.defineProperty(globalThis, "crypto", { value, configurable: true, writable: true });
	try {
		run();
	} finally {
		if (original) Object.defineProperty(globalThis, "crypto", original);
		else delete (globalThis as { crypto?: unknown }).crypto;
	}
}

test("uuidv4 returns version 4 ids that do not repeat", () => {
	const seen = new Set<string>();
	for (let i = 0; i < 2_000; i++) {
		const id = uuidv4();
		assert.match(id, UUID_V4);
		seen.add(id);
	}
	assert.equal(seen.size, 2_000);
});

test("uuidv4 prefers crypto.randomUUID", () => {
	withCrypto({ randomUUID: () => "11111111-2222-4333-8444-555555555555" }, () => {
		assert.equal(uuidv4(), "11111111-2222-4333-8444-555555555555");
	});
});

test("uuidv4 falls back to getRandomValues, then to Math.random, where randomUUID is missing", () => {
	withCrypto({ getRandomValues: (bytes: Uint8Array) => bytes.fill(0) }, () => {
		assert.equal(uuidv4(), "00000000-0000-4000-8000-000000000000");
	});
	withCrypto({ getRandomValues: (bytes: Uint8Array) => bytes.fill(255) }, () => {
		assert.equal(uuidv4(), "ffffffff-ffff-4fff-bfff-ffffffffffff");
	});
	for (const missing of [undefined, {}]) {
		withCrypto(missing, () => {
			const seen = new Set<string>();
			for (let i = 0; i < 500; i++) {
				const id = uuidv4();
				assert.match(id, UUID_V4);
				seen.add(id);
			}
			assert.equal(seen.size, 500);
		});
	}
});

// ---------------------------------------------------------------------------------------------
// debug
// ---------------------------------------------------------------------------------------------

type ConsoleLevel = "debug" | "log" | "warn" | "error";

function captureConsole(t: { mock: { method: (object: object, name: string, implementation: (...args: unknown[]) => void) => unknown } }): Record<ConsoleLevel, unknown[][]> {
	const calls: Record<ConsoleLevel, unknown[][]> = { debug: [], log: [], warn: [], error: [] };
	for (const level of Object.keys(calls) as ConsoleLevel[]) {
		t.mock.method(console, level, (...args: unknown[]) => {
			calls[level].push(args);
		});
	}
	return calls;
}

class Thing extends HasLogging {
	speak(): void {
		this.debug("d", 1);
		this.log("l");
		this.warn("w");
		this.error("e", { a: 1 });
	}
	rename(context: string): void {
		this.setLoggers(context);
	}
}

test("debug and log lines print only while debugging is on; warn and error always print", (t) => {
	const calls = captureConsole(t);
	t.after(() => setDebugging(false));
	const thing = new Thing();
	setDebugging(false);
	assert.equal(isDebugging(), false);
	thing.speak();
	assert.deepEqual(calls, { debug: [], log: [], warn: [["[Thing]", "w"]], error: [["[Thing]", "e", { a: 1 }]] });

	calls.warn.length = 0;
	calls.error.length = 0;
	setDebugging(true);
	assert.equal(isDebugging(), true);
	thing.speak();
	assert.deepEqual(calls, {
		debug: [["[Thing]", "d", 1]],
		log: [["[Thing]", "l"]],
		warn: [["[Thing]", "w"]],
		error: [["[Thing]", "e", { a: 1 }]],
	});
});

test("the context is the class name unless given, and setLoggers renames it", (t) => {
	const calls = captureConsole(t);
	const named = new (class extends HasLogging {
		go(): void {
			this.warn("x");
		}
	})("Given");
	named.go();
	assert.deepEqual(calls.warn.pop(), ["[Given]", "x"]);
	const thing = new Thing();
	thing.rename("CanvasPresence(Board.canvas)");
	thing.speak();
	assert.deepEqual(calls.warn.pop(), ["[CanvasPresence(Board.canvas)]", "w"]);
});

test("canvoyageDebug on the global object turns verbose logging on without a rebuild", (t) => {
	const calls = captureConsole(t);
	const host = globalThis as { canvoyageDebug?: unknown };
	t.after(() => {
		delete host.canvoyageDebug;
	});
	setDebugging(false);
	assert.equal(isDebugging(), false);
	host.canvoyageDebug = true;
	assert.equal(isDebugging(), true);
	curryLog("[x]", "log")("hello");
	assert.deepEqual(calls.log, [["[x]", "hello"]]);
	host.canvoyageDebug = "yes"; // only a real true counts
	assert.equal(isDebugging(), false);
});

test("curryLog defaults to the log level", (t) => {
	const calls = captureConsole(t);
	t.after(() => setDebugging(false));
	setDebugging(true);
	curryLog("[p]")("a", 2);
	assert.deepEqual(calls.log, [["[p]", "a", 2]]);
});

// ---------------------------------------------------------------------------------------------
// trackPromise
// ---------------------------------------------------------------------------------------------

test("trackPromise hands back the very promise it was given", async () => {
	const ok = Promise.resolve(7);
	assert.equal(trackPromise("label", ok), ok);
	assert.equal(await trackPromise("label", ok, "owner"), 7);
	const failing = Promise.reject(new Error("boom"));
	assert.equal(trackPromise("label", failing), failing);
	await assert.rejects(failing, /boom/);
});

// ---------------------------------------------------------------------------------------------
// TimeProvider
// ---------------------------------------------------------------------------------------------

test("DefaultTimeProvider runs timers, cancels them, and tracks the pending ones", async () => {
	const time = new DefaultTimeProvider();
	let fired = 0;
	time.setTimeout(() => {
		fired++;
	}, 5);
	const cancelled = time.setTimeout(() => {
		fired += 100;
	}, 5);
	assert.equal(time.timeouts.length, 2);
	time.clearTimeout(cancelled);
	assert.equal(time.timeouts.length, 1);
	await sleep(60);
	assert.equal(fired, 1);
	assert.equal(time.timeouts.length, 0, "a timer that fired is no longer pending");
});

test("DefaultTimeProvider intervals repeat until cleared", async () => {
	const time = new DefaultTimeProvider();
	let ticks = 0;
	const id = time.setInterval(() => {
		ticks++;
	}, 5);
	assert.equal(time.intervals.length, 1);
	await sleep(80);
	assert.ok(ticks >= 2, `ticks=${ticks}`);
	time.clearInterval(id);
	assert.equal(time.intervals.length, 0);
	const seen = ticks;
	await sleep(40);
	assert.equal(ticks, seen);
});

test("DefaultTimeProvider.destroy clears every pending timer and interval", async () => {
	const time = new DefaultTimeProvider();
	let fired = 0;
	time.setTimeout(() => fired++, 10);
	time.setTimeout(() => fired++, 10);
	time.setInterval(() => fired++, 10);
	time.destroy();
	assert.deepEqual([time.timeouts.length, time.intervals.length], [0, 0]);
	await sleep(50);
	assert.equal(fired, 0);
});

test("DefaultTimeProvider.debounce runs only the last call, after the delay", async () => {
	const time = new DefaultTimeProvider();
	const calls: number[] = [];
	const debounced = time.debounce((n: number) => {
		calls.push(n);
	}, 15);
	debounced(1);
	debounced(2);
	debounced(3);
	assert.deepEqual(calls, []);
	await sleep(80);
	assert.deepEqual(calls, [3]);
	debounced(4);
	await sleep(80);
	assert.deepEqual(calls, [3, 4]);
});

test("the system time provider is a real-time DefaultTimeProvider", async () => {
	assert.ok(systemTimeProvider instanceof DefaultTimeProvider);
	const before = Date.now();
	const now = systemTimeProvider.now();
	assert.ok(now >= before && now <= Date.now());
	let fired = false;
	systemTimeProvider.setTimeout(() => {
		fired = true;
	}, 5);
	await sleep(60);
	assert.equal(fired, true);
});
