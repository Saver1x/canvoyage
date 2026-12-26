// ManualClock, systemClock and the loggers.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ManualClock, systemClock } from "../../src/core/clock.ts";
import { consoleLogger, memoryLogger, silentLogger } from "../../src/core/log.ts";

describe("ManualClock", () => {
	test("time only moves with advance, timers fire in due order and ties in creation order", () => {
		const clock = new ManualClock(1000);
		const fired: string[] = [];
		clock.setTimeout(() => fired.push("c@300"), 300);
		clock.setTimeout(() => fired.push("a@100"), 100);
		clock.setTimeout(() => fired.push("b@100"), 100);
		clock.setTimeout(() => fired.push("late@900"), 900);
		assert.equal(clock.now(), 1000);
		assert.equal(clock.pendingCount, 4);
		assert.equal(clock.nextDue(), 1100);
		clock.advance(99);
		assert.deepEqual(fired, []);
		clock.advance(1);
		assert.deepEqual(fired, ["a@100", "b@100"]);
		assert.equal(clock.now(), 1100);
		clock.advance(500);
		assert.deepEqual(fired, ["a@100", "b@100", "c@300"]);
		assert.equal(clock.now(), 1600);
		assert.equal(clock.pendingCount, 1);
	});

	test("a callback sees the time its timer was due, and timers it schedules fire in the same advance when due", () => {
		const clock = new ManualClock();
		const seen: Array<[string, number]> = [];
		clock.setTimeout(() => {
			seen.push(["first", clock.now()]);
			clock.setTimeout(() => seen.push(["nested", clock.now()]), 50);
			clock.setTimeout(() => seen.push(["too late", clock.now()]), 500);
		}, 100);
		clock.advance(200);
		assert.deepEqual(seen, [["first", 100], ["nested", 150]]);
		assert.equal(clock.now(), 200);
		assert.equal(clock.pendingCount, 1);
	});

	test("clearTimeout cancels, also from inside another timer, and ignores foreign handles", () => {
		const clock = new ManualClock();
		const fired: string[] = [];
		const victim = clock.setTimeout(() => fired.push("victim"), 100);
		clock.setTimeout(() => {
			fired.push("killer");
			clock.clearTimeout(victim);
		}, 50);
		const cancelled = clock.setTimeout(() => fired.push("cancelled"), 10);
		clock.clearTimeout(cancelled);
		clock.clearTimeout("not a handle");
		clock.clearTimeout(undefined);
		clock.advance(1000);
		assert.deepEqual(fired, ["killer"]);
		assert.equal(clock.pendingCount, 0);
		assert.equal(clock.nextDue(), null);
	});

	test("zero, negative and invalid delays run at the current time", () => {
		const clock = new ManualClock(5);
		const fired: number[] = [];
		clock.setTimeout(() => fired.push(1), 0);
		clock.setTimeout(() => fired.push(2), -50);
		clock.setTimeout(() => fired.push(3), Number.NaN);
		clock.advance(0);
		assert.deepEqual(fired, [1, 2, 3]);
		assert.equal(clock.now(), 5);
		clock.advance(-10);
		assert.equal(clock.now(), 5, "time never goes backwards");
	});

	test("advanceAsync lets promise continuations schedule timers that still fall inside the window", async () => {
		const clock = new ManualClock();
		const order: string[] = [];
		clock.setTimeout(() => {
			order.push("t1");
			void Promise.resolve().then(() => {
				order.push("continuation");
				clock.setTimeout(() => order.push("t2"), 100);
			});
		}, 100);
		clock.advance(1000);
		assert.deepEqual(order, ["t1"], "the synchronous advance cannot run continuations");
		const clock2 = new ManualClock();
		const order2: string[] = [];
		clock2.setTimeout(() => {
			order2.push("t1");
			void Promise.resolve().then(() => {
				order2.push("continuation");
				clock2.setTimeout(() => order2.push("t2"), 100);
			});
		}, 100);
		await clock2.advanceAsync(1000);
		assert.deepEqual(order2, ["t1", "continuation", "t2"]);
		assert.equal(clock2.now(), 1000);
	});

	test("tick jumps to the next timer and reports whether there was one", async () => {
		const clock = new ManualClock();
		const fired: number[] = [];
		clock.setTimeout(() => fired.push(clock.now()), 400);
		clock.setTimeout(() => fired.push(clock.now()), 900);
		assert.equal(await clock.tick(), true);
		assert.deepEqual(fired, [400]);
		assert.equal(await clock.tick(), true);
		assert.deepEqual(fired, [400, 900]);
		assert.equal(await clock.tick(), false);
	});

	test("clear drops everything", () => {
		const clock = new ManualClock();
		clock.setTimeout(() => assert.fail("must not run"), 1);
		clock.clear();
		clock.advance(10);
		assert.equal(clock.pendingCount, 0);
	});
});

describe("systemClock", () => {
	test("now is wall-clock time and timers fire and cancel", async () => {
		assert.ok(Math.abs(systemClock.now() - Date.now()) < 50);
		let fired = 0;
		const handle = systemClock.setTimeout(() => fired++, 5);
		const cancelled = systemClock.setTimeout(() => (fired += 100), 5);
		systemClock.clearTimeout(cancelled);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(fired, 1);
		systemClock.clearTimeout(handle);
	});
});

describe("loggers", () => {
	test("memoryLogger keeps levels, arguments and a readable text", () => {
		const log = memoryLogger();
		log.debug("d", 1);
		log.info("i");
		log.warn("careful", { a: 1 });
		log.error("bad", new Error("boom"), null);
		assert.deepEqual(log.entries.map((e) => e.level), ["debug", "info", "warn", "error"]);
		assert.equal(log.entries[2]!.text, 'careful {"a":1}');
		assert.equal(log.entries[3]!.text, "bad boom null");
		assert.equal(log.has("careful"), true);
		assert.equal(log.has("careful", "error"), false);
		assert.equal(log.has("boom", "error"), true);
		assert.equal(log.count(), 4);
		assert.equal(log.count("warn"), 1);
		log.clear();
		assert.equal(log.count(), 0);
	});

	test("memoryLogger copes with values that cannot be serialised", () => {
		const log = memoryLogger();
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		log.warn(cycle, 10n, Symbol.for("x"));
		assert.equal(log.entries.length, 1);
		assert.equal(typeof log.entries[0]!.text, "string");
	});

	test("silentLogger does nothing", () => {
		assert.doesNotThrow(() => {
			silentLogger.debug("x");
			silentLogger.info("x");
			silentLogger.warn("x");
			silentLogger.error("x");
		});
	});

	test("consoleLogger tags lines with the prefix and hides debug unless asked", () => {
		const calls: Array<[string, unknown[]]> = [];
		const saved = { debug: console.debug, info: console.info, warn: console.warn, error: console.error };
		console.debug = (...args: unknown[]) => calls.push(["debug", args]);
		console.info = (...args: unknown[]) => calls.push(["info", args]);
		console.warn = (...args: unknown[]) => calls.push(["warn", args]);
		console.error = (...args: unknown[]) => calls.push(["error", args]);
		try {
			const quiet = consoleLogger("Canvoyage");
			quiet.debug("hidden");
			quiet.info("i");
			quiet.warn("w", 1);
			quiet.error("e");
			consoleLogger("x", true).debug("shown");
		} finally {
			Object.assign(console, saved);
		}
		assert.deepEqual(calls, [
			["info", ["[Canvoyage]", "i"]],
			["warn", ["[Canvoyage]", "w", 1]],
			["error", ["[Canvoyage]", "e"]],
			["debug", ["[x]", "shown"]],
		]);
	});
});
