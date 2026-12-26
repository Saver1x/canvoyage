import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { Patcher, getPatcher } from "../../src/vendor/relay/Patcher.ts";

type Method = (...args: unknown[]) => unknown;

/** Stands in for an Obsidian canvas: methods on the instance's prototype, patched the way CanvasPresenceInput patches them. */
class FakeCanvas {
	log: string[] = [];
	markMoved(item: string): string {
		this.log.push(`markMoved(${item})`);
		return item.toUpperCase();
	}
	onResize(): void {
		this.log.push("onResize");
	}
}

function wrapper(log: string[], name: string) {
	return (old: Method) =>
		function (this: unknown, ...args: unknown[]) {
			log.push(`${name}:before`);
			const result = old.apply(this, args);
			log.push(`${name}:after`);
			return result;
		};
}

interface FakeWindow {
	canvoyagePatches?: Array<() => void>;
	relayPatches?: Array<() => void>;
}

function setWindow(value: FakeWindow | undefined): void {
	const host = globalThis as unknown as { window?: FakeWindow };
	if (value === undefined) delete host.window;
	else host.window = value;
}

/** Each test starts and ends with no singleton and no window. */
function isolated(t: TestContext): void {
	Patcher.destroy();
	setWindow(undefined);
	t.after(() => {
		Patcher.destroy();
		setWindow(undefined);
	});
}

test("a patch wraps the method on that instance only, and its unsubscriber restores the original", (t) => {
	isolated(t);
	const canvas = new FakeCanvas();
	const other = new FakeCanvas();
	const seen: string[] = [];
	const off = getPatcher().patch(canvas, { markMoved: wrapper(seen, "patch") });
	assert.equal(canvas.markMoved("a"), "A", "the wrapper passes the result through");
	assert.deepEqual(seen, ["patch:before", "patch:after"]);
	assert.deepEqual(canvas.log, ["markMoved(a)"]);
	other.markMoved("b");
	assert.deepEqual(seen, ["patch:before", "patch:after"], "another instance is untouched");
	assert.equal(getPatcher().getCount(), 1);
	assert.ok(getPatcher().hasRegisteredPatches());

	off();
	canvas.markMoved("c");
	assert.deepEqual(seen, ["patch:before", "patch:after"], "after unsubscribing the wrapper no longer runs");
	assert.deepEqual(canvas.log, ["markMoved(a)", "markMoved(c)"]);
	assert.equal(getPatcher().getCount(), 0);
	assert.ok(!getPatcher().hasRegisteredPatches());
	off(); // idempotent
});

test("several methods are patched together and removed together", (t) => {
	isolated(t);
	const canvas = new FakeCanvas();
	const seen: string[] = [];
	const off = getPatcher().patch(canvas, { markMoved: wrapper(seen, "move"), onResize: wrapper(seen, "resize") });
	canvas.markMoved("x");
	canvas.onResize();
	assert.deepEqual(seen, ["move:before", "move:after", "resize:before", "resize:after"]);
	off();
	canvas.markMoved("y");
	canvas.onResize();
	assert.equal(seen.length, 4);
});

test("patching a method that is already patched on the same instance is skipped with a warning, not stacked", (t) => {
	isolated(t);
	const warnings: unknown[][] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => {
		warnings.push(args);
	});
	const canvas = new FakeCanvas();
	const seen: string[] = [];
	const first = getPatcher().patch(canvas, { markMoved: wrapper(seen, "first") });
	const second = getPatcher().patch(canvas, { markMoved: wrapper(seen, "second") });
	assert.equal(warnings.length, 1);
	assert.match(String(warnings[0].join(" ")), /already patched/);
	canvas.markMoved("a");
	assert.deepEqual(seen, ["first:before", "first:after"], "only the first wrapper is installed");
	second(); // the no-op unsubscriber must not remove the first patch
	canvas.markMoved("b");
	assert.equal(seen.length, 4);
	first();
	canvas.markMoved("c");
	assert.equal(seen.length, 4);
	// After the first is gone the method can be patched again.
	const third = getPatcher().patch(canvas, { markMoved: wrapper(seen, "third") });
	canvas.markMoved("d");
	assert.deepEqual(seen.slice(4), ["third:before", "third:after"]);
	third();
});

test("a request that is partly a duplicate patches only the methods that are free", (t) => {
	isolated(t);
	t.mock.method(console, "warn", () => {});
	const canvas = new FakeCanvas();
	const seen: string[] = [];
	getPatcher().patch(canvas, { markMoved: wrapper(seen, "a") });
	getPatcher().patch(canvas, { markMoved: wrapper(seen, "b"), onResize: wrapper(seen, "b") });
	canvas.markMoved("x");
	canvas.onResize();
	assert.deepEqual(seen, ["a:before", "a:after", "b:before", "b:after"]);
});

test("Patcher.destroy removes every patch and starts a fresh singleton", (t) => {
	isolated(t);
	const one = new FakeCanvas();
	const two = new FakeCanvas();
	const seen: string[] = [];
	const before = getPatcher();
	before.patch(one, { markMoved: wrapper(seen, "one") });
	before.patch(two, { onResize: wrapper(seen, "two") });
	assert.equal(before.getCount(), 2);
	assert.equal(getPatcher(), before, "one instance per session");
	Patcher.destroy();
	one.markMoved("x");
	two.onResize();
	assert.deepEqual(seen, [], "the originals are back");
	const after = getPatcher();
	assert.notEqual(after, before);
	assert.equal(after.getCount(), 0);
	Patcher.destroy(); // twice is fine
});

test("the window keeps a list of live patches for debugging, under a name of its own", (t) => {
	isolated(t);
	const relaysOwn = [() => {}];
	const win: FakeWindow = { relayPatches: relaysOwn };
	setWindow(win);
	const canvas = new FakeCanvas();
	const off = getPatcher().patch(canvas, { markMoved: wrapper([], "x") });
	assert.equal(win.canvoyagePatches?.length, 1);
	off();
	assert.equal(win.canvoyagePatches?.length, 0);
	getPatcher().patch(canvas, { onResize: wrapper([], "y") });
	assert.equal(win.canvoyagePatches?.length, 1);
	Patcher.destroy();
	assert.equal(win.canvoyagePatches?.length, 0);
	assert.equal(win.relayPatches, relaysOwn, "the Relay plugin's own list is never replaced");
	assert.equal(relaysOwn.length, 1, "nor emptied");
});

test("leftovers from an earlier load are reported and discarded when the patcher starts", (t) => {
	isolated(t);
	const warnings: string[] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => {
		warnings.push(args.join(" "));
	});
	const win: FakeWindow = { canvoyagePatches: [() => {}, () => {}] };
	setWindow(win);
	getPatcher();
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /2 existing unsubscribers/);
	assert.deepEqual(win.canvoyagePatches, []);
});

test("without a window, patching still works", (t) => {
	isolated(t);
	const canvas = new FakeCanvas();
	const seen: string[] = [];
	const off = getPatcher().patch(canvas, { markMoved: wrapper(seen, "n") });
	canvas.markMoved("a");
	assert.equal(seen.length, 2);
	off();
});
