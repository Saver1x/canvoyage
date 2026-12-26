// The same DocStore contract suite runs against the memory store and the IndexedDB store (fake-indexeddb),
// the latter once with an IDBKeyRange and once without (cursor fallback).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import { createIdbDocStore } from "../../src/core/store/idb-store.ts";
import { DocStoreError } from "../../src/core/store/store-error.ts";
import type { DocStore } from "../../src/core/types.ts";

interface Fixture {
	store: DocStore;
	/** A second store instance over the same persistent data, or null for stores that are not persistent. */
	reopen: (() => DocStore) | null;
}

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

function runContract(name: string, make: () => Fixture): void {
	describe(`DocStore contract: ${name}`, () => {
		test("an unknown key is empty everywhere", async () => {
			const { store } = make();
			assert.deepEqual(await store.getUpdates("nope"), []);
			assert.equal(await store.getMeta("nope"), undefined);
			assert.deepEqual(await store.keys(""), []);
			assert.deepEqual(await store.keys("nope"), []);
			await store.remove("nope");
			await store.deleteMeta("nope");
			await store.close();
		});

		test("appended updates come back in insertion order with identical bytes", async () => {
			const { store } = make();
			await store.appendUpdate("k", bytes(1, 2, 3));
			await store.appendUpdate("k", bytes());
			await store.appendUpdate("k", bytes(255, 0, 128));
			const updates = await store.getUpdates("k");
			assert.equal(updates.length, 3);
			assert.deepEqual([...updates[0]!], [1, 2, 3]);
			assert.deepEqual([...updates[1]!], []);
			assert.deepEqual([...updates[2]!], [255, 0, 128]);
			assert.ok(updates.every((update) => update instanceof Uint8Array));
			await store.close();
		});

		test("appends issued without awaiting keep their call order", async () => {
			const { store } = make();
			const pending: Promise<void>[] = [];
			for (let i = 0; i < 60; i++) pending.push(store.appendUpdate("k", bytes(i)));
			await Promise.all(pending);
			const values = (await store.getUpdates("k")).map((update) => update[0]);
			assert.deepEqual(values, Array.from({ length: 60 }, (_, i) => i));
			await store.close();
		});

		test("keys are isolated from each other", async () => {
			const { store } = make();
			await store.appendUpdate("a/b", bytes(1));
			await store.appendUpdate("a/bc", bytes(2));
			await store.appendUpdate("a/b/c", bytes(3));
			assert.deepEqual((await store.getUpdates("a/b")).map((u) => u[0]), [1]);
			assert.deepEqual((await store.getUpdates("a/bc")).map((u) => u[0]), [2]);
			assert.deepEqual((await store.getUpdates("a/b/c")).map((u) => u[0]), [3]);
			await store.close();
		});

		test("replace swaps all updates of one key for a single state", async () => {
			const { store } = make();
			await store.appendUpdate("k", bytes(1));
			await store.appendUpdate("k", bytes(2));
			await store.appendUpdate("other", bytes(9));
			await store.replace("k", bytes(7, 7));
			assert.deepEqual((await store.getUpdates("k")).map((u) => [...u]), [[7, 7]]);
			assert.deepEqual((await store.getUpdates("other")).map((u) => [...u]), [[9]]);
			await store.appendUpdate("k", bytes(8));
			assert.deepEqual((await store.getUpdates("k")).map((u) => [...u]), [[7, 7], [8]]);
			await store.close();
		});

		test("replace creates the key when it did not exist", async () => {
			const { store } = make();
			await store.replace("fresh", bytes(5));
			assert.deepEqual((await store.getUpdates("fresh")).map((u) => [...u]), [[5]]);
			await store.close();
		});

		test("remove deletes the doc and the meta of exactly that key", async () => {
			const { store } = make();
			await store.appendUpdate("p/doc/1", bytes(1));
			await store.setMeta("p/doc/1", { v: 1 });
			await store.appendUpdate("p/doc/2", bytes(2));
			await store.setMeta("p/base/1", "keep");
			await store.remove("p/doc/1");
			assert.deepEqual(await store.getUpdates("p/doc/1"), []);
			assert.equal(await store.getMeta("p/doc/1"), undefined);
			assert.equal((await store.getUpdates("p/doc/2")).length, 1);
			assert.equal(await store.getMeta("p/base/1"), "keep");
			await store.close();
		});

		test("meta stores structured values and overwrites", async () => {
			const { store } = make();
			const value = { a: 1, nested: { list: [1, "two", null, true], bytes: bytes(1, 2, 3) }, when: new Date(1_700_000_000_000) };
			await store.setMeta("m", value);
			const read = await store.getMeta<typeof value>("m");
			assert.deepEqual(read, value);
			await store.setMeta("m", "replaced");
			assert.equal(await store.getMeta("m"), "replaced");
			await store.setMeta("zero", 0);
			await store.setMeta("empty", "");
			await store.setMeta("no", false);
			assert.equal(await store.getMeta("zero"), 0);
			assert.equal(await store.getMeta("empty"), "");
			assert.equal(await store.getMeta("no"), false);
			await store.close();
		});

		test("meta values are cloned in and out", async () => {
			const { store } = make();
			const original = { items: [1, 2] };
			await store.setMeta("m", original);
			original.items.push(3);
			const first = await store.getMeta<{ items: number[] }>("m");
			assert.deepEqual(first, { items: [1, 2] });
			first!.items.push(99);
			assert.deepEqual(await store.getMeta("m"), { items: [1, 2] });
			await store.close();
		});

		test("deleteMeta and setMeta(undefined) remove the entry", async () => {
			const { store } = make();
			await store.setMeta("m", 1);
			await store.deleteMeta("m");
			assert.equal(await store.getMeta("m"), undefined);
			await store.setMeta("m", 2);
			await store.setMeta("m", undefined);
			assert.equal(await store.getMeta("m"), undefined);
			assert.deepEqual(await store.keys(""), []);
			await store.close();
		});

		test("a value that cannot be cloned is rejected and nothing is stored", async () => {
			const { store } = make();
			await assert.rejects(store.setMeta("m", { fn: () => 1 }));
			assert.equal(await store.getMeta("m"), undefined);
			await store.close();
		});

		test("keys(prefix) lists docs and meta once, sorted, honouring the prefix", async () => {
			const { store } = make();
			await store.appendUpdate("srv/p1/doc/b", bytes(1));
			await store.appendUpdate("srv/p1/doc/b", bytes(2));
			await store.appendUpdate("srv/p1/doc/a", bytes(1));
			await store.setMeta("srv/p1/base/x", 1);
			await store.setMeta("srv/p1/doc/a", { both: true });
			await store.appendUpdate("srv/p10/doc/a", bytes(1));
			await store.appendUpdate("srv/p2/doc/a", bytes(1));
			await store.appendUpdate("other/doc", bytes(1));
			assert.deepEqual(await store.keys("srv/p1/"), ["srv/p1/base/x", "srv/p1/doc/a", "srv/p1/doc/b"]);
			assert.deepEqual(await store.keys("srv/p1"), ["srv/p1/base/x", "srv/p1/doc/a", "srv/p1/doc/b", "srv/p10/doc/a"]);
			assert.deepEqual(await store.keys("srv/p2/"), ["srv/p2/doc/a"]);
			assert.deepEqual(await store.keys("zzz"), []);
			assert.deepEqual(await store.keys(""), [
				"other/doc",
				"srv/p1/base/x",
				"srv/p1/doc/a",
				"srv/p1/doc/b",
				"srv/p10/doc/a",
				"srv/p2/doc/a",
			]);
			await store.close();
		});

		test("keys handles unicode and keys that sort next to the prefix", async () => {
			const { store } = make();
			const keys = ["пр/дока", "пр/доса", "пр", "пс", "a\u0000b", "a", "a\uffff", "a\uffffz", "😀/x"];
			for (const key of keys) await store.appendUpdate(key, bytes(1));
			assert.deepEqual(await store.keys("пр/"), ["пр/дока", "пр/доса"]);
			assert.deepEqual(await store.keys("a"), ["a", "a\u0000b", "a\uffff", "a\uffffz"].sort());
			assert.deepEqual(await store.keys("😀"), ["😀/x"]);
			assert.equal((await store.keys("")).length, keys.length);
			await store.close();
		});

		test("stored bytes are copies of what was passed in", async () => {
			const { store } = make();
			const input = bytes(1, 2, 3);
			await store.appendUpdate("k", input);
			input[0] = 99;
			const stored = await store.getUpdates("k");
			assert.deepEqual([...stored[0]!], [1, 2, 3]);
			stored[0]![1] = 77;
			assert.deepEqual([...(await store.getUpdates("k"))[0]!], [1, 2, 3]);
			await store.close();
		});

		test("a view into a larger buffer is stored as exactly its own bytes", async () => {
			const { store } = make();
			const big = new Uint8Array(1024).map((_, i) => i % 256);
			await store.appendUpdate("k", big.subarray(10, 14));
			await store.replace("r", big.subarray(100, 103));
			const [update] = await store.getUpdates("k");
			assert.deepEqual([...update!], [10, 11, 12, 13]);
			assert.equal(update!.byteLength, 4);
			assert.equal(update!.buffer.byteLength, 4);
			assert.deepEqual([...(await store.getUpdates("r"))[0]!], [100, 101, 102]);
			await store.close();
		});

		test("a Node Buffer is accepted and read back as a Uint8Array", async () => {
			const { store } = make();
			await store.appendUpdate("k", Buffer.from("hello"));
			const [update] = await store.getUpdates("k");
			assert.equal(new TextDecoder().decode(update), "hello");
			await store.close();
		});

		test("a multi-megabyte update round-trips", async () => {
			const { store } = make();
			const big = new Uint8Array(6 * 1024 * 1024);
			for (let i = 0; i < big.length; i += 4099) big[i] = (i / 4099) % 251;
			await store.appendUpdate("k", big);
			const [read] = await store.getUpdates("k");
			assert.equal(read!.byteLength, big.byteLength);
			assert.ok(Buffer.compare(Buffer.from(read!), Buffer.from(big)) === 0);
			await store.close();
		});

		test("many keys and updates", async () => {
			const { store } = make();
			for (let k = 0; k < 120; k++) {
				for (let u = 0; u < 3; u++) await store.appendUpdate(`proj/doc/${String(k).padStart(3, "0")}`, bytes(k, u));
			}
			const keys = await store.keys("proj/doc/");
			assert.equal(keys.length, 120);
			assert.equal(keys[0], "proj/doc/000");
			assert.equal(keys[119], "proj/doc/119");
			assert.equal((await store.getUpdates("proj/doc/050")).length, 3);
			await store.close();
		});

		test("after close every call rejects with a closed error and close is idempotent", async () => {
			const { store } = make();
			await store.appendUpdate("k", bytes(1));
			await store.close();
			await store.close();
			const closedError = (error: unknown) => error instanceof DocStoreError && error.code === "closed";
			await assert.rejects(store.getUpdates("k"), closedError);
			await assert.rejects(store.appendUpdate("k", bytes(2)), closedError);
			await assert.rejects(store.replace("k", bytes(2)), closedError);
			await assert.rejects(store.remove("k"), closedError);
			await assert.rejects(store.getMeta("k"), closedError);
			await assert.rejects(store.setMeta("k", 1), closedError);
			await assert.rejects(store.deleteMeta("k"), closedError);
			await assert.rejects(store.keys(""), closedError);
		});

		test("data survives reopening (persistent stores)", async (t) => {
			const fixture = make();
			if (!fixture.reopen) {
				t.skip("store is not persistent");
				await fixture.store.close();
				return;
			}
			await fixture.store.appendUpdate("k", bytes(1));
			await fixture.store.appendUpdate("k", bytes(2));
			await fixture.store.setMeta("m", { a: 1 });
			await fixture.store.close();
			const again = fixture.reopen();
			assert.deepEqual((await again.getUpdates("k")).map((u) => [...u]), [[1], [2]]);
			assert.deepEqual(await again.getMeta("m"), { a: 1 });
			assert.deepEqual(await again.keys(""), ["k", "m"]);
			await again.close();
		});
	});
}

runContract("MemoryDocStore", () => ({ store: new MemoryDocStore(), reopen: null }));

runContract("IdbDocStore (with IDBKeyRange)", () => {
	const factory = new IDBFactory();
	return {
		store: createIdbDocStore("contract", factory, IDBKeyRange),
		reopen: () => createIdbDocStore("contract", factory, IDBKeyRange),
	};
});

runContract("IdbDocStore (cursor fallback, no IDBKeyRange)", () => {
	const factory = new IDBFactory();
	return {
		store: createIdbDocStore("contract", factory, undefined),
		reopen: () => createIdbDocStore("contract", factory, undefined),
	};
});

// --- behaviour that only exists for IndexedDB ------------------------------------------------------------

describe("IdbDocStore specifics", () => {
	test("separate database names are separate stores", async () => {
		const factory = new IDBFactory();
		const one = createIdbDocStore("one", factory, IDBKeyRange);
		const two = createIdbDocStore("two", factory, IDBKeyRange);
		await one.appendUpdate("k", bytes(1));
		assert.deepEqual(await two.getUpdates("k"), []);
		await one.close();
		await two.close();
	});

	test("two instances on one database see each other's writes", async () => {
		const factory = new IDBFactory();
		const one = createIdbDocStore("shared", factory, IDBKeyRange);
		const two = createIdbDocStore("shared", factory, IDBKeyRange);
		await one.appendUpdate("k", bytes(1));
		await two.appendUpdate("k", bytes(2));
		assert.deepEqual((await one.getUpdates("k")).map((u) => u[0]), [1, 2]);
		await one.close();
		await two.close();
	});

	test("creating a store without IndexedDB fails with a clear error", () => {
		assert.throws(
			() => createIdbDocStore("x", undefined, undefined),
			(error: unknown) => error instanceof DocStoreError && error.code === "unavailable",
		);
	});

	test("a factory that throws on open yields an 'unavailable' error and the store recovers later", async () => {
		const real = new IDBFactory();
		let broken = true;
		const factory = {
			open: (name: string, version?: number) => {
				if (broken) throw new DOMException("private mode", "SecurityError");
				return real.open(name, version);
			},
		} as unknown as IDBFactory;
		const store = createIdbDocStore("flaky", factory, IDBKeyRange);
		await assert.rejects(store.getUpdates("k"), (error: unknown) => error instanceof DocStoreError && error.code === "unavailable");
		broken = false;
		await store.appendUpdate("k", bytes(1));
		assert.equal((await store.getUpdates("k")).length, 1);
		await store.close();
	});

	test("a blocked open rejects with a clear error and a later success does not leak the connection", async () => {
		const real = new IDBFactory();
		let blocked = true;
		const opened: IDBDatabase[] = [];
		const factory = {
			open: (name: string, version?: number) => {
				const request = real.open(name, version);
				if (!blocked) return request;
				// Deliver `blocked` first, then let the real open finish later, like a tab that closes late.
				const proxy: Partial<IDBOpenDBRequest> & Record<string, unknown> = {};
				let successHandler: ((event: unknown) => void) | null = null;
				Object.defineProperties(proxy, {
					result: { get: () => request.result },
					error: { get: () => request.error },
					onupgradeneeded: { set: (fn) => { request.onupgradeneeded = fn; } },
					onerror: { set: (fn) => { request.onerror = fn; } },
					onsuccess: { set: (fn) => { successHandler = fn; } },
					onblocked: { set: (fn) => { queueMicrotask(() => fn({})); } },
				});
				request.onsuccess = (event) => {
					opened.push(request.result);
					setTimeout(() => successHandler?.(event), 20);
				};
				return proxy as unknown as IDBOpenDBRequest;
			},
		} as unknown as IDBFactory;
		const store = createIdbDocStore("blocked", factory, IDBKeyRange);
		await assert.rejects(store.getUpdates("k"), (error: unknown) => error instanceof DocStoreError && error.code === "blocked");
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(opened.length, 1);
		blocked = false;
		await store.appendUpdate("k", bytes(1));
		assert.deepEqual((await store.getUpdates("k")).map((u) => u[0]), [1]);
		await store.close();
	});

	test("another window upgrading the schema makes this store close its connection instead of blocking it", async () => {
		const factory = new IDBFactory();
		const store = createIdbDocStore("upgrade", factory, IDBKeyRange);
		await store.appendUpdate("k", bytes(1));
		const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = factory.open("upgrade", 2);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
			request.onblocked = () => reject(new Error("our connection did not close on versionchange"));
		});
		upgraded.close();
		// The database is now newer than this store understands: it must fail clearly, not hang.
		await assert.rejects(store.getUpdates("k"), (error: unknown) => error instanceof DocStoreError && error.code === "unavailable");
		await store.close();
	});

	test("a full disk surfaces as a quota error", async () => {
		const original = IDBObjectStore.prototype.add;
		IDBObjectStore.prototype.add = function () {
			throw new DOMException("The quota has been exceeded", "QuotaExceededError");
		};
		try {
			const store = createIdbDocStore("quota", new IDBFactory(), IDBKeyRange);
			await assert.rejects(store.appendUpdate("k", bytes(1)), (error: unknown) => error instanceof DocStoreError && error.code === "quota");
			await store.close();
		} finally {
			IDBObjectStore.prototype.add = original;
		}
	});

	test("replace is atomic: a failure after the old updates were deleted leaves them in place", async () => {
		const factory = new IDBFactory();
		const store = createIdbDocStore("atomic", factory, IDBKeyRange);
		await store.appendUpdate("k", bytes(1));
		await store.appendUpdate("k", bytes(2));
		const original = IDBObjectStore.prototype.add;
		IDBObjectStore.prototype.add = function () {
			throw new DOMException("The quota has been exceeded", "QuotaExceededError");
		};
		try {
			await assert.rejects(store.replace("k", bytes(9)));
		} finally {
			IDBObjectStore.prototype.add = original;
		}
		assert.deepEqual((await store.getUpdates("k")).map((u) => u[0]), [1, 2]);
		await store.close();
	});
});
