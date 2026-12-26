import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { createMarkdownSync } from "../../src/core/sync/markdown-sync.ts";
import { createUnitEnv } from "../../src/core/testing/fake-doc.ts";
import { ORIGIN_REMOTE } from "../../src/core/types.ts";

function setup(options: { synced?: boolean; writable?: boolean } = {}) {
	const unit = createUnitEnv(options.writable === undefined ? {} : { writable: options.writable });
	const doc = unit.doc("f1", { synced: options.synced ?? true });
	const ctl = createMarkdownSync(unit.env, "f1", "n.md");
	const ytext = doc.ydoc.getText("contents");
	return { unit, doc, ctl, ytext };
}

async function finish(s: ReturnType<typeof setup>): Promise<void> {
	await s.ctl.core.dispose(false);
	s.unit.destroy();
}

test("materialise writes the shared text and records the baseline", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "hello\nworld\n");
		await s.ctl.materialise();
		assert.equal(s.unit.host.text("n.md"), "hello\nworld\n");
		assert.equal(s.unit.baselines.get("f1")?.text, "hello\nworld\n");
		assert.equal(s.unit.baselines.get("f1")?.path, "n.md");
		assert.equal(s.unit.lastStatus("n.md"), "synced");
	} finally {
		await finish(s);
	}
});

test("a disk edit with a baseline is merged into the doc, a remote edit is written after the debounce", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "one\ntwo\nthree\n");
		await s.ctl.materialise();
		s.unit.host.external.write("n.md", "one\nTWO\nthree\n");
		await s.ctl.core.sync("event");
		assert.equal(s.ytext.toString(), "one\nTWO\nthree\n");
		assert.equal(s.unit.baselines.get("f1")?.text, "one\nTWO\nthree\n");
		assert.ok(s.unit.touched.includes("f1"), "the index is told about the edit");
		s.unit.host.resetCounts();
		const remote = new Y.Doc();
		Y.applyUpdate(remote, Y.encodeStateAsUpdate(s.doc.ydoc));
		remote.getText("contents").insert(0, "zero\n");
		Y.applyUpdate(s.doc.ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(s.doc.ydoc)), ORIGIN_REMOTE);
		await s.unit.clock.advance(499);
		assert.equal(s.unit.host.counts.writeText, 0, "debounced");
		await s.unit.clock.advance(2);
		await s.ctl.core.idle();
		assert.equal(s.unit.host.text("n.md"), "zero\none\nTWO\nthree\n");
		assert.equal(s.unit.host.counts.writeText, 1);
		await s.ctl.core.sync("event");
		assert.equal(s.unit.host.counts.writeText, 1, "the echo of our own write causes nothing");
	} finally {
		await finish(s);
	}
});

test("edits of different regions on both sides merge into both", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "alpha\nbeta\ngamma\ndelta\n");
		await s.ctl.materialise();
		s.unit.host.external.write("n.md", "alpha\nbeta\ngamma\nDELTA by disk\n");
		s.ytext.delete(0, 5);
		s.ytext.insert(0, "ALPHA by doc");
		await s.ctl.core.sync("event");
		const merged = "ALPHA by doc\nbeta\ngamma\nDELTA by disk\n";
		assert.equal(s.ytext.toString(), merged);
		assert.equal(s.unit.host.text("n.md"), merged);
		assert.equal(s.unit.baselines.get("f1")?.text, merged);
	} finally {
		await finish(s);
	}
});

for (const atomicWrite of [true, false]) {
	test(`a save that lands just before the engine writes is never overwritten (${atomicWrite ? "compare-and-swap" : "read, compare, write"} host)`, async () => {
		const unit = createUnitEnv({ atomicWrite });
		const doc = unit.doc("f1", { synced: true });
		const ctl = createMarkdownSync(unit.env, "f1", "n.md");
		const ytext = doc.ydoc.getText("contents");
		try {
			ytext.insert(0, "one\ntwo\nthree\n");
			await ctl.materialise();
			// the user saves the very moment after the engine looked at the file for a remote change
			const read = unit.host.readText.bind(unit.host);
			let armed = true;
			unit.host.readText = async (path) => {
				const text = await read(path);
				if (armed) {
					armed = false;
					unit.host.external.write("n.md", "one\ntwo\nthree\nsaved meanwhile\n");
				}
				return text;
			};
			const remote = new Y.Doc();
			Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc.ydoc));
			remote.getText("contents").insert(0, "zero\n");
			Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc.ydoc)), ORIGIN_REMOTE);
			await ctl.core.sync("remote");
			assert.equal(unit.host.text("n.md"), "zero\none\ntwo\nthree\nsaved meanwhile\n", "both the remote change and the save are there");
			assert.equal(ytext.toString(), "zero\none\ntwo\nthree\nsaved meanwhile\n");
			assert.equal(unit.backups.size, 0, "nothing had to be set aside");
		} finally {
			await ctl.core.dispose(false);
			unit.destroy();
		}
	});
}

test("first contact keeps the shared text and saves the local one losslessly", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "shared version\n");
		s.unit.host.seed("n.md", "local version\n");
		await s.ctl.materialise();
		assert.equal(s.unit.host.text("n.md"), "shared version\n");
		assert.equal([...s.unit.backups.values()][0], "local version\n");
		assert.equal(s.unit.issues.some((i) => i.level === "warning" && /shared/.test(i.message)), true);
		assert.equal(s.unit.lastStatus("n.md"), "conflict");
		await s.ctl.core.sync("scan");
		assert.equal(s.unit.backups.size, 1, "the same local text is not saved twice");
	} finally {
		await finish(s);
	}
});

test("first contact adopts the disk text into an empty synced doc and waits for an unsynced one", async () => {
	const synced = setup();
	try {
		synced.unit.host.seed("n.md", "only on disk\n");
		await synced.ctl.materialise();
		assert.equal(synced.ytext.toString(), "only on disk\n");
		assert.equal(synced.unit.baselines.get("f1")?.text, "only on disk\n");
	} finally {
		await finish(synced);
	}
	const waiting = setup({ synced: false });
	try {
		waiting.unit.host.seed("n.md", "only on disk\n");
		assert.equal(await waiting.ctl.core.sync("scan"), "waiting");
		assert.equal(waiting.ytext.toString(), "", "an unsynced empty doc must not absorb the file (the server's text may still arrive)");
		waiting.doc.ydoc.getText("contents").insert(0, "from the server\n");
		waiting.doc.markSynced();
		await waiting.ctl.core.idle();
		assert.equal(waiting.unit.host.text("n.md"), "from the server\n", "once synced the shared text wins and the local file is saved");
		assert.equal([...waiting.unit.backups.values()][0], "only on disk\n");
	} finally {
		await finish(waiting);
	}
});

test("a viewer never publishes: the disk is reverted and the local text kept in a backup", async () => {
	const s = setup({ writable: false });
	try {
		s.ytext.insert(0, "shared\n");
		await s.ctl.materialise();
		s.unit.host.external.write("n.md", "viewer typed this\n");
		await s.ctl.core.sync("event");
		assert.equal(s.ytext.toString(), "shared\n");
		assert.equal(s.unit.host.text("n.md"), "shared\n");
		assert.equal([...s.unit.backups.values()].includes("viewer typed this\n"), true);
		assert.equal(s.ctl.canWrite, false);
		// upgrading to editor: local edits are published again
		s.unit.setWritable(true);
		s.unit.host.external.write("n.md", "shared\nnow allowed\n");
		await s.ctl.core.sync("event");
		assert.equal(s.ytext.toString(), "shared\nnow allowed\n");
	} finally {
		await finish(s);
	}
});

test("attachView merges the editor text, owns the file and detachView takes it back", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "a\nb\nc\n");
		await s.ctl.materialise();
		// the doc moved on (remote) while the editor still has the old text plus its own edit
		s.ytext.insert(0, "remote line\n");
		const shown = await s.ctl.attachView("a\nb\nc local\n");
		assert.equal(shown, "remote line\na\nb\nc local\n");
		assert.equal(s.ytext.toString(), shown);
		s.unit.host.resetCounts();
		// while owned the engine does not write, even after remote edits
		s.ytext.insert(s.ytext.length, "later remote\n");
		await s.unit.clock.advance(5000);
		await s.ctl.core.idle();
		assert.equal(s.unit.host.counts.writeText, 0);
		// the editor saves: only the baseline moves
		s.unit.host.external.write("n.md", s.ytext.toString());
		await s.ctl.core.sync("event");
		assert.equal(s.unit.baselines.get("f1")?.text, s.ytext.toString());
		assert.equal(s.unit.host.counts.writeText, 0);
		// more remote text arrives, the editor closes before saving: the engine writes it
		s.ytext.insert(s.ytext.length, "after the last save\n");
		s.ctl.detachView();
		await s.ctl.core.idle();
		assert.equal(s.unit.host.text("n.md"), s.ytext.toString());
		assert.ok(s.unit.host.text("n.md")?.endsWith("after the last save\n"));
	} finally {
		await finish(s);
	}
});

test("attachView without a baseline is lossless in every case", async () => {
	// empty doc: the editor text is adopted
	const adopt = setup();
	try {
		assert.equal(await adopt.ctl.attachView("typed in the editor\n"), "typed in the editor\n");
		assert.equal(adopt.ytext.toString(), "typed in the editor\n");
	} finally {
		await finish(adopt);
	}
	// equal text: nothing happens
	const same = setup();
	try {
		same.ytext.insert(0, "same\n");
		assert.equal(await same.ctl.attachView("same\n"), "same\n");
		assert.equal(same.unit.backups.size, 0);
	} finally {
		await finish(same);
	}
	// different text: the doc wins, the editor text is saved and reported
	const differ = setup();
	try {
		differ.ytext.insert(0, "shared\n");
		assert.equal(await differ.ctl.attachView("editor\n"), "shared\n");
		assert.equal([...differ.unit.backups.values()][0], "editor\n");
		assert.ok(differ.unit.issues.some((i) => /editor text differed/.test(i.message)));
	} finally {
		await finish(differ);
	}
	// viewers see the doc and nothing is published
	const viewer = setup({ writable: false });
	try {
		viewer.ytext.insert(0, "shared\n");
		assert.equal(await viewer.ctl.attachView("something else\n"), "shared\n");
		assert.equal(viewer.ytext.toString(), "shared\n");
	} finally {
		await finish(viewer);
	}
});

test("CRLF on disk is the same text as LF in the doc and is not rewritten", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "a\nb\n");
		s.unit.host.seed("n.md", "a\r\nb\r\n");
		await s.ctl.materialise();
		assert.equal(s.unit.host.counts.writeText, 0);
		assert.equal(s.unit.host.text("n.md"), "a\r\nb\r\n");
		assert.equal(s.unit.baselines.get("f1")?.text, "a\nb\n");
		s.unit.host.external.write("n.md", "a\r\nb\r\nc\r\n");
		await s.ctl.core.sync("event");
		assert.equal(s.ytext.toString(), "a\nb\nc\n");
	} finally {
		await finish(s);
	}
});

test("a failing disk write is retried with backoff and recovers", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "text\n");
		s.unit.host.injectFailure("writeText", { times: 2 });
		await s.ctl.materialise();
		assert.equal(s.unit.host.has("n.md"), false);
		assert.equal(s.unit.lastStatus("n.md"), "error");
		assert.ok(s.unit.issues.some((i) => /Could not sync/.test(i.message)));
		await s.unit.clock.advance(1300);
		await s.ctl.core.idle();
		assert.equal(s.unit.host.has("n.md"), false, "second attempt fails too");
		await s.unit.clock.advance(2600);
		await s.ctl.core.idle();
		assert.equal(s.unit.host.text("n.md"), "text\n");
		assert.equal(s.unit.lastStatus("n.md"), "synced");
	} finally {
		await finish(s);
	}
});

test("dispose with flush writes pending changes and leaves no timers", async () => {
	const s = setup();
	try {
		s.ytext.insert(0, "v1\n");
		await s.ctl.materialise();
		s.ytext.insert(0, "v2 ");
		assert.equal(s.ctl.core.timersPending(), true);
		await s.ctl.core.dispose(true);
		assert.equal(s.unit.host.text("n.md"), "v2 v1\n");
		assert.equal(s.unit.clock.pending(), 0);
	} finally {
		s.unit.destroy();
	}
});
