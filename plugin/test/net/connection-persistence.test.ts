// ProjectConnection persistence: what is stored, when it is compacted, and how failures are handled.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as Y from "yjs";
import { ManualClock } from "../../src/core/clock.ts";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import { createIdbDocStore } from "../../src/core/store/idb-store.ts";
import { ORIGIN_REMOTE, ORIGIN_STORE } from "../../src/core/types.ts";
import type { DocStore } from "../../src/core/types.ts";
import { Harness, PROJECT, settle, sleep, textOf, waitFor } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

const KEY = "srv/proj/doc/doc1";

/** A DocStore that counts calls and can be told to fail, stall or hang. */
class ProbeStore implements DocStore {
	readonly inner = new MemoryDocStore();
	gets = 0;
	appends = 0;
	replaces = 0;
	failGet = false;
	failAppends = 0;
	failReplace = false;
	hangGet: Promise<void> | null = null;
	latency: () => number = () => 0;

	private async pause(): Promise<void> {
		const ms = this.latency();
		if (ms > 0) await sleep(ms);
	}
	async getUpdates(key: string): Promise<Uint8Array[]> {
		this.gets++;
		await this.pause();
		if (this.hangGet) await this.hangGet;
		if (this.failGet) throw new Error("disk read error");
		return this.inner.getUpdates(key);
	}
	async appendUpdate(key: string, update: Uint8Array): Promise<void> {
		this.appends++;
		await this.pause();
		if (this.failAppends > 0) {
			this.failAppends--;
			throw new Error("disk full");
		}
		return this.inner.appendUpdate(key, update);
	}
	async replace(key: string, fullState: Uint8Array): Promise<void> {
		this.replaces++;
		await this.pause();
		if (this.failReplace) throw new Error("replace failed");
		return this.inner.replace(key, fullState);
	}
	remove(key: string): Promise<void> {
		return this.inner.remove(key);
	}
	getMeta<T = unknown>(key: string): Promise<T | undefined> {
		return this.inner.getMeta<T>(key);
	}
	setMeta(key: string, value: unknown): Promise<void> {
		return this.inner.setMeta(key, value);
	}
	deleteMeta(key: string): Promise<void> {
		return this.inner.deleteMeta(key);
	}
	keys(prefix: string): Promise<string[]> {
		return this.inner.keys(prefix);
	}
	close(): Promise<void> {
		return this.inner.close();
	}
}

/** Rebuild a doc from whatever the store holds for a key. */
async function restore(store: DocStore, key = KEY): Promise<Y.Doc> {
	const doc = new Y.Doc();
	for (const update of await store.getUpdates(key)) Y.applyUpdate(doc, update);
	return doc;
}

function type(doc: Y.Doc, count: number, prefix = "") {
	const text = doc.getText("contents");
	for (let i = 0; i < count; i++) text.insert(text.length, `${prefix}${i % 10}`);
}

describe("what is stored", () => {
	test("docs are stored under `${storeKey}/doc/${docId}`", async () => {
		const server = await harness.server();
		const store = new MemoryDocStore();
		const made = harness.connect(server, { store, storeKey: "my-server/my-project", manualStart: true });
		const a = made.conn.openDoc("index");
		const b = made.conn.openDoc("f_0123456789abcdef01234567");
		await Promise.all([a.localReady, b.localReady]);
		a.ydoc.getMap("meta").set("v", 1);
		b.ydoc.getText("contents").insert(0, "x");
		await made.conn.stop();
		assert.deepEqual(await store.keys(""), ["my-server/my-project/doc/f_0123456789abcdef01234567", "my-server/my-project/doc/index"]);
	});

	test("local edits survive a restart with no network at all", async () => {
		const server = await harness.server();
		const store = new MemoryDocStore();
		const first = harness.connect(server, { store, manualStart: true });
		const d1 = first.conn.openDoc("doc1");
		await d1.localReady;
		type(d1.ydoc, 25, "k");
		d1.ydoc.getMap("meta").set("when", "yesterday");
		await first.conn.closeDoc("doc1");
		const second = harness.connect(server, { store, manualStart: true });
		const d2 = second.conn.openDoc("doc1");
		await d2.localReady;
		assert.equal(textOf(d2.ydoc), textOf(d1.ydoc));
		assert.equal(d2.ydoc.getMap("meta").get("when"), "yesterday");
	});

	test("loading marks its changes with the store origin and does not write them back", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const first = harness.connect(server, { store: probe, manualStart: true });
		const d1 = first.conn.openDoc("doc1");
		await d1.localReady;
		type(d1.ydoc, 5);
		await first.conn.closeDoc("doc1");
		const appendsBefore = probe.appends;
		const second = harness.connect(server, { store: probe, manualStart: true });
		const d2 = second.conn.openDoc("doc1");
		const origins: unknown[] = [];
		d2.ydoc.on("update", (_u: Uint8Array, origin: unknown) => origins.push(origin));
		await d2.localReady;
		assert.deepEqual(origins, [ORIGIN_STORE], "one transaction for the whole load");
		assert.equal(textOf(d2.ydoc), "01234");
		await second.conn.stop();
		assert.equal(probe.appends, appendsBefore, "nothing was re-appended");
	});

	test("remote updates are persisted as well, and a later session sees them offline", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const watcher = harness.connect(server, { login: "wanda", store: probe });
		const wd = watcher.conn.openDoc("doc1");
		await wd.whenServerSynced();
		const writer = harness.connect(server, { login: "wendy" });
		const writerDoc = writer.conn.openDoc("doc1");
		await writerDoc.whenServerSynced();
		const origins = new Set<unknown>();
		wd.ydoc.on("update", (_u: Uint8Array, origin: unknown) => origins.add(origin));
		const before = probe.appends;
		type(writerDoc.ydoc, 3, "r");
		await waitFor(() => textOf(wd.ydoc) === "r0r1r2", "watcher got the remote text");
		assert.ok(origins.has(ORIGIN_REMOTE));
		await waitFor(() => probe.appends > before, "the remote update was appended");
		const restored = await restore(probe.inner);
		assert.equal(restored.getText("contents").toString(), "r0r1r2");
	});

	test("the initial state received from the server is persisted too", async () => {
		const server = await harness.server();
		server.doc(PROJECT, "doc1").getText("contents").insert(0, "from the server");
		const store = new MemoryDocStore();
		const made = harness.connect(server, { store });
		const doc = made.conn.openDoc("doc1");
		await doc.whenServerSynced();
		await made.conn.stop();
		const restored = await restore(store);
		assert.equal(restored.getText("contents").toString(), "from the server");
	});
});

describe("compaction", () => {
	test("after 100 appended updates the stored records collapse into one full state", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		type(doc.ydoc, 99);
		await waitFor(() => probe.appends === 99, "99 appends");
		await settle(20);
		assert.equal(probe.replaces, 0, "99 is below the threshold");
		type(doc.ydoc, 1);
		await waitFor(() => probe.replaces === 1, "compaction after the 100th update");
		await settle(20);
		const stored = await probe.inner.getUpdates(KEY);
		assert.equal(stored.length, 1);
		assert.equal((await restore(probe.inner)).getText("contents").toString(), textOf(doc.ydoc));
		type(doc.ydoc, 30);
		await waitFor(() => probe.appends === 130, "30 more appends");
		await settle(20);
		assert.equal((await probe.inner.getUpdates(KEY)).length, 31, "one state plus the new appends");
		assert.equal((await restore(probe.inner)).getText("contents").toString(), textOf(doc.ydoc));
	});

	test("closeDoc compacts what was appended; an untouched doc is not rewritten", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		const quiet = made.conn.openDoc("quiet");
		await Promise.all([doc.localReady, quiet.localReady]);
		type(doc.ydoc, 12);
		await waitFor(() => probe.appends === 12, "appends");
		assert.equal((await probe.inner.getUpdates(KEY)).length, 12);
		await made.conn.closeDoc("doc1");
		assert.equal((await probe.inner.getUpdates(KEY)).length, 1);
		assert.equal(probe.replaces, 1);
		await made.conn.closeDoc("quiet");
		assert.equal(probe.replaces, 1, "no edits, nothing to compact");
		assert.deepEqual(await probe.inner.keys(""), [KEY]);
	});

	test("stop() compacts every open doc and a reloaded single record is left alone", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const made = harness.connect(server, { store: probe, manualStart: true });
		const d1 = made.conn.openDoc("doc1");
		const d2 = made.conn.openDoc("doc2");
		await Promise.all([d1.localReady, d2.localReady]);
		type(d1.ydoc, 7);
		type(d2.ydoc, 9);
		await made.conn.stop();
		assert.equal((await probe.inner.getUpdates("srv/proj/doc/doc1")).length, 1);
		assert.equal((await probe.inner.getUpdates("srv/proj/doc/doc2")).length, 1);
		const replaces = probe.replaces;
		const again = harness.connect(server, { store: probe, manualStart: true });
		const again1 = again.conn.openDoc("doc1");
		await again1.localReady;
		await again.conn.stop();
		assert.equal(probe.replaces, replaces, "one stored record and no edits: no rewrite");
	});

	test("a doc that was loaded from many small records is folded right away", async () => {
		const server = await harness.server();
		const store = new MemoryDocStore();
		const source = new Y.Doc();
		source.on("update", (update: Uint8Array) => void store.appendUpdate(KEY, update));
		for (let i = 0; i < 130; i++) source.getText("contents").insert(i, "x");
		await settle(10);
		assert.equal((await store.getUpdates(KEY)).length, 130);
		const made = harness.connect(server, { store, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		assert.equal(textOf(doc.ydoc).length, 130);
		await waitFor(async () => (await store.getUpdates(KEY)).length === 1, "folded into one record");
	});
});

describe("ordering and failures", () => {
	test("writes of one doc stay in order even when the store answers at random speeds", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		let n = 0;
		probe.latency = () => (n++ * 7) % 3;
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		for (let round = 0; round < 6; round++) {
			type(doc.ydoc, 40, String(round));
			await sleep(3);
		}
		await made.conn.closeDoc("doc1");
		const restored = await restore(probe.inner);
		assert.equal(restored.getText("contents").toString(), textOf(doc.ydoc));
		assert.equal(restored.getText("contents").length, 480);
	});

	test("failed appends are logged, never thrown into Yjs, and repaired by the next full write", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		probe.failAppends = 3;
		assert.doesNotThrow(() => type(doc.ydoc, 5));
		await waitFor(() => made.log.count("error") === 3, "three logged failures");
		assert.ok(made.log.has("could not save an update", "error"));
		assert.equal(textOf(doc.ydoc), "01234", "the doc itself is fine");
		type(doc.ydoc, 2, "z");
		await made.conn.closeDoc("doc1");
		assert.equal((await restore(probe.inner)).getText("contents").toString(), textOf(doc.ydoc), "the final full write contains the lost updates");
	});

	test("a failing compaction is logged and retried when the doc is closed", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		probe.failReplace = true;
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		type(doc.ydoc, 100);
		await waitFor(() => probe.replaces === 1, "compaction attempted");
		await waitFor(() => made.log.has("could not compact", "error"), "failure logged");
		probe.failReplace = false;
		await made.conn.closeDoc("doc1");
		assert.equal(probe.replaces, 2);
		assert.equal((await probe.inner.getUpdates(KEY)).length, 1);
	});

	test("a store that cannot be read: localReady still resolves, the doc starts empty, and stored data is never replaced", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const seed = new Y.Doc();
		seed.getText("contents").insert(0, "precious history");
		await probe.inner.replace(KEY, Y.encodeStateAsUpdate(seed));
		probe.failGet = true;
		const made = harness.connect(server, { store: probe });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		assert.ok(made.log.has("could not load the stored state", "error"));
		assert.equal(textOf(doc.ydoc), "");
		assert.equal(await doc.whenServerSynced(), true, "the network side works regardless");
		type(doc.ydoc, 150);
		await waitFor(() => probe.appends === 150, "appends continue");
		await made.conn.closeDoc("doc1");
		assert.equal(probe.replaces, 0, "no compaction on top of unread data");
		probe.failGet = false;
		const restored = await restore(probe.inner);
		assert.ok(restored.getText("contents").toString().includes("precious history"), "the history is still there");
		assert.equal(restored.getText("contents").length, "precious history".length + 150);
	});

	test("a store that never answers the read: the doc becomes usable after the load timeout, late data merges in", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const probe = new ProbeStore();
		const seed = new Y.Doc();
		seed.getText("contents").insert(0, "late arrival");
		await probe.inner.replace(KEY, Y.encodeStateAsUpdate(seed));
		let release: () => void = () => {};
		probe.hangGet = new Promise<void>((resolve) => (release = resolve));
		const made = harness.connect(server, { store: probe, clock });
		const doc = made.conn.openDoc("doc1");
		let ready = false;
		void doc.localReady.then(() => (ready = true));
		await settle(40);
		assert.equal(ready, false);
		clock.advance(15_000);
		await doc.localReady;
		assert.ok(made.log.has("did not deliver", "warn"));
		assert.equal(await doc.whenServerSynced(), true, "syncs with the server without the local state");
		release();
		await waitFor(() => textOf(doc.ydoc) === "late arrival", "the late stored state was merged");
		await waitFor(() => server.hasDoc(PROJECT, "doc1") && textOf(server.doc(PROJECT, "doc1")) === "late arrival", "and reached the server");
	});

	test("an observer that throws while the saved state loads does not turn the load into a failure", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const seed = new Y.Doc();
		seed.getText("contents").insert(0, "saved text");
		await probe.inner.replace(KEY, Y.encodeStateAsUpdate(seed));
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		doc.ydoc.getText("contents").observe((_event, transaction) => {
			if (transaction.origin === ORIGIN_STORE) throw new Error("buggy observer");
		});
		await doc.localReady;
		assert.equal(textOf(doc.ydoc), "saved text");
		assert.ok(made.log.has("failed while its saved state was loaded", "error"));
		assert.ok(!made.log.has("could not load the stored state", "error"));
		type(doc.ydoc, 100);
		await waitFor(() => probe.replaces >= 1, "compaction still works afterwards");
	});

	test("a corrupt stored record is skipped, the rest loads, and the store is cleaned up", async () => {
		const server = await harness.server();
		const store = new MemoryDocStore();
		const good = new Y.Doc();
		good.getText("contents").insert(0, "good data");
		await store.appendUpdate(KEY, new Uint8Array([200, 1, 2, 3, 4, 5, 6]));
		await store.appendUpdate(KEY, Y.encodeStateAsUpdate(good));
		await store.appendUpdate(KEY, new Uint8Array([]));
		const made = harness.connect(server, { store, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		assert.equal(textOf(doc.ydoc), "good data");
		assert.ok(made.log.has("corrupt stored update", "warn"));
		await waitFor(async () => (await store.getUpdates(KEY)).length === 1, "store rewritten without the corrupt record");
		assert.equal((await restore(store)).getText("contents").toString(), "good data");
	});

	test("closeDoc right after openDoc keeps the stored data and the edits made before the load finished", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const seed = new Y.Doc();
		seed.getText("contents").insert(0, "stored ");
		await probe.inner.replace(KEY, Y.encodeStateAsUpdate(seed));
		probe.latency = () => 30;
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		doc.ydoc.getText("contents").insert(0, "typed-early ");
		await made.conn.closeDoc("doc1");
		const restored = await restore(probe.inner);
		const text = restored.getText("contents").toString();
		assert.ok(text.includes("stored ") && text.includes("typed-early "), `both survive: ${text}`);
	});

	test("closeDoc followed at once by openDoc reads the state the closing handle saved", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		probe.latency = () => 10;
		const made = harness.connect(server, { store: probe, manualStart: true });
		const first = made.conn.openDoc("doc1");
		await first.localReady;
		type(first.ydoc, 8);
		const closing = made.conn.closeDoc("doc1");
		const second = made.conn.openDoc("doc1");
		assert.notEqual(second, first);
		await second.localReady;
		assert.equal(textOf(second.ydoc), "01234567");
		await closing;
		type(second.ydoc, 2, "n");
		await made.conn.stop();
		assert.equal((await restore(probe.inner)).getText("contents").toString(), "01234567n0n1");
	});

	test("edits to a closed handle's Y.Doc are not persisted", async () => {
		const server = await harness.server();
		const probe = new ProbeStore();
		const made = harness.connect(server, { store: probe, manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		type(doc.ydoc, 3);
		await made.conn.closeDoc("doc1");
		const appends = probe.appends;
		type(doc.ydoc, 3, "late");
		await settle(30);
		assert.equal(probe.appends, appends);
		assert.equal((await restore(probe.inner)).getText("contents").toString(), "012");
	});
});

describe("IndexedDB end to end", () => {
	test("a session on IdbDocStore survives a restart, with compaction", async () => {
		const server = await harness.server();
		const factory = new IDBFactory();
		const storeA = createIdbDocStore("canvoyage", factory, IDBKeyRange);
		const first = harness.connect(server, { store: storeA, manualStart: true });
		const d1 = first.conn.openDoc("doc1");
		await d1.localReady;
		for (let i = 0; i < 130; i++) d1.ydoc.getText("contents").insert(i, String(i % 10));
		d1.ydoc.getMap("m").set("k", [1, 2, 3]);
		await first.conn.stop();
		await storeA.close();
		const storeB = createIdbDocStore("canvoyage", factory, IDBKeyRange);
		assert.equal((await storeB.getUpdates(KEY)).length, 1, "one compacted record on disk");
		const second = harness.connect(server, { store: storeB });
		const d2 = second.conn.openDoc("doc1");
		assert.equal(await d2.whenServerSynced(), true);
		assert.equal(textOf(d2.ydoc), textOf(d1.ydoc));
		assert.deepEqual(d2.ydoc.getMap("m").get("k"), [1, 2, 3]);
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")).length === 130, "server got the offline session");
		await second.conn.stop();
		await storeB.close();
	});

	test("a closed store is survivable: updates fail to save, are logged, and the doc keeps working", async () => {
		const server = await harness.server();
		const store = createIdbDocStore("closed-soon", new IDBFactory(), IDBKeyRange);
		const made = harness.connect(server, { store });
		const doc = made.conn.openDoc("doc1");
		await doc.whenServerSynced();
		await store.close();
		assert.doesNotThrow(() => type(doc.ydoc, 3));
		await waitFor(() => made.log.has("could not save an update", "error"), "save failure logged");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "012", "the network path is unaffected");
		await made.conn.stop();
	});
});
