import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../../../shared/hash.ts";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";
import { DEFAULT_LIMITS } from "../../src/core/testing/loopback.ts";
import { canvasFileText, createTestProject, fakePng, fileNode, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";
import { FakeApiError } from "../../src/core/testing/fake-blob-api.ts";

const limits = (maxBlobBytes: number) => ({ ...DEFAULT_LIMITS, maxBlobBytes });

test("uploads dedupe identical files and a second user downloads and verifies every blob", async () => {
	const p = createTestProject();
	try {
		const png = fakePng(1);
		const alice = await p.addUser("alice", { role: "owner", files: { "a.png": png, "copy of a.png": png, "pics/b.png": fakePng(2), "doc.pdf": new TextEncoder().encode("%PDF-1.4\nbody") } });
		await p.settle();
		assert.equal(alice.sync.index.list().length, 4);
		assert.equal(p.blobs.callsOf("put").length, 3, "identical content is uploaded once");
		assert.ok(p.blobs.callsOf("head").length <= 4);
		const bob = await p.addUser("bob");
		await p.settle();
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
		assert.equal(p.blobs.callsOf("get", "bob").length, 4);
		assert.equal(bob.sync.statusOf("a.png")?.state, "synced");
		assert.deepEqual(bob.sync.blobProgress(), { uploading: 0, downloading: 0, queued: 0, failed: 0 });
		assert.ok(p.blobs.peakConcurrency <= 4);
	} finally {
		await p.close();
	}
});

test("a download whose bytes do not match the entry's hash is discarded and reported", async () => {
	const p = createTestProject();
	try {
		const png = fakePng(3);
		await p.addUser("alice", { role: "owner", files: { "a.png": png } });
		await p.settle();
		p.blobs.corrupt(await sha256Hex(png));
		const bob = await p.addUser("bob");
		await p.settle({ timers: false });
		assert.equal(bob.host.has("a.png"), false, "corrupt data never reaches the vault");
		assert.ok(bob.sync.issues().some((i) => /does not match its checksum/.test(i.message)));
		assert.equal(bob.sync.statusOf("a.png")?.state, "error");
		p.blobs.clearFaults();
		await p.settle();
		assert.deepEqual([...(bob.bytes("a.png") as Uint8Array)], [...png], "after the fault is gone the retry succeeds");
		assert.equal(bob.sync.statusOf("a.png")?.state, "synced");
	} finally {
		await p.close();
	}
});

test("too large, wrong type and corrupt headers are rejected once and not retried until the file changes", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", limits: limits(2000) });
		await p.settle();
		alice.host.external.write("big.png", fakePng(4, 5000));
		alice.host.external.write("fake.png", new TextEncoder().encode("MZ this is an executable pretending to be a png"));
		alice.host.external.write("tool.exe", new Uint8Array([0x4d, 0x5a, 0, 1, 2, 3]));
		alice.host.external.write("empty.png", new Uint8Array(0));
		alice.host.external.write("ok.png", fakePng(5, 100));
		await p.settle();
		assert.deepEqual(
			alice.sync.index.list().map((e) => e.path),
			["ok.png"],
		);
		assert.equal(alice.sync.statusOf("big.png")?.state, "rejected");
		assert.match(alice.sync.statusOf("big.png")?.detail ?? "", /larger than the limit/);
		assert.equal(alice.sync.statusOf("fake.png")?.state, "rejected");
		assert.match(alice.sync.statusOf("fake.png")?.detail ?? "", /does not look like/);
		assert.equal(alice.sync.statusOf("empty.png")?.state, "rejected");
		assert.equal(alice.sync.statusOf("tool.exe"), null, "files of unsupported types are not even looked at");
		assert.ok(alice.sync.issues().filter((i) => i.level === "warning").length >= 3);
		const callsBefore = p.blobs.calls.length;
		await alice.sync.syncNow();
		await p.clock.advance(125_000);
		await p.settle();
		assert.equal(p.blobs.calls.length, callsBefore, "rejected files are not retried while unchanged");
		// the user fixes the file: it is uploaded
		alice.host.external.write("big.png", fakePng(6, 100));
		await p.settle();
		assert.ok(alice.sync.index.list().some((e) => e.path === "big.png"));
		assert.equal(alice.sync.statusOf("big.png")?.state, "synced");
	} finally {
		await p.close();
	}
});

test("a quota error from the server rejects the file without retry storms", async () => {
	const p = createTestProject({ blobs: { maxProjectBytes: 1200 } });
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		await p.settle();
		alice.host.external.write("one.png", fakePng(7, 800));
		await p.settle();
		alice.host.external.write("two.png", fakePng(8, 800));
		await p.settle();
		assert.deepEqual(
			alice.sync.index.list().map((e) => e.path),
			["one.png"],
		);
		assert.equal(alice.sync.statusOf("two.png")?.state, "rejected");
		assert.match(alice.sync.statusOf("two.png")?.detail ?? "", /quota exceeded/);
		const puts = p.blobs.callsOf("put").length;
		await p.clock.advance(70_000);
		await p.settle();
		assert.equal(p.blobs.callsOf("put").length, puts, "not retried");
	} finally {
		await p.close();
	}
});

test("server errors are retried with backoff and the counters show it", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		await p.settle();
		p.blobs.failNext("put", 3);
		alice.host.external.write("flaky.png", fakePng(9));
		await p.settle({ timers: false });
		assert.equal(alice.sync.index.list().length, 0, "nothing published while the upload keeps failing");
		assert.equal(alice.sync.blobProgress().failed, 1);
		assert.equal(p.blobs.callsOf("put").length, 1);
		await p.clock.advance(1300);
		await p.settle({ timers: false });
		assert.equal(p.blobs.callsOf("put").length, 2, "second attempt after about one second");
		await p.clock.advance(2600);
		await p.settle({ timers: false });
		assert.equal(p.blobs.callsOf("put").length, 3, "third attempt after about two more seconds");
		await p.settle();
		assert.equal(p.blobs.callsOf("put").length, 4);
		assert.equal(alice.sync.index.list().length, 1);
		assert.equal(alice.sync.blobProgress().failed, 0);
		assert.equal(alice.sync.statusOf("flaky.png")?.state, "synced");
		// a 413 from the server is permanent
		p.blobs.failNext("put", 1, new FakeApiError("too_large", 413, "nope"));
		alice.host.external.write("heavy.png", fakePng(10));
		await p.settle();
		assert.equal(alice.sync.statusOf("heavy.png")?.state, "rejected");
	} finally {
		await p.close();
	}
});

test("a 40 MB file moves between users with sane memory use", async () => {
	const p = createTestProject();
	try {
		const big = fakePng(11, 40 * 1024 * 1024);
		const baseline = process.memoryUsage().arrayBuffers;
		const alice = await p.addUser("alice", { role: "owner", files: { "video.mp4": new Uint8Array(0) } });
		alice.host.external.delete("video.mp4");
		await p.settle();
		let peak = 0;
		const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().arrayBuffers)), 5);
		alice.host.external.write("huge.png", big);
		await p.settle();
		const bob = await p.addUser("bob");
		await p.settle();
		clearInterval(sampler);
		assert.equal(bob.bytes("huge.png")?.length, big.length);
		assert.ok(sameBytesAll(alice.tree(), bob.tree()).length === 0);
		const grown = (peak - baseline) / (1024 * 1024);
		// three copies are inherent (two vaults and the server) plus the `big` source and short-lived buffers
		assert.ok(grown < 40 * 8, `array buffer peak grew by ${grown.toFixed(0)} MB`);
		assert.equal(p.blobs.callsOf("put").length, 1);
	} finally {
		await p.close();
	}
});

test("a local edit of an image uploads a new version into the same entry; deleting and restoring work", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "img.png": fakePng(20) } });
		const bob = await p.addUser("bob");
		await p.settle();
		const id = alice.sync.index.list()[0].id;
		const v2 = fakePng(21, 300);
		bob.host.external.write("img.png", v2);
		await p.settle();
		assert.equal(alice.sync.index.list().length, 1);
		assert.equal(alice.sync.index.get(id)?.hash, await sha256Hex(v2), "same entry, new hash");
		assert.deepEqual([...(alice.bytes("img.png") as Uint8Array)], [...v2], "alice received the new version");
		assert.equal(alice.sync.index.get(id)?.by, bob.user.id);
		// delete: the other side moves it to the trash
		alice.host.external.delete("img.png");
		await p.settle();
		assert.equal(bob.bytes("img.png"), null);
		assert.ok(bob.host.trashed.some((t) => t.path === "img.png"));
		assert.equal(alice.sync.index.trash().length, 1);
		// restore from the trash view: the file returns on both sides
		alice.sync.index.restore(id, alice.user.id);
		await p.settle();
		assert.deepEqual([...(bob.bytes("img.png") as Uint8Array)], [...v2]);
		assert.deepEqual([...(alice.bytes("img.png") as Uint8Array)], [...v2]);
	} finally {
		await p.close();
	}
});

test("pasting an image next to a card shares both; an image that differs on first contact keeps the local copy as a backup", async () => {
	const p = createTestProject();
	try {
		const pasted = fakePng(31);
		const alice = await p.addUser("alice", {
			role: "owner",
			files: { "board.canvas": canvasFileText({ nodes: [textNode("t", "card"), fileNode("img", "attachments/Pasted image 1.png", 0, 200)], edges: [] }), "attachments/Pasted image 1.png": pasted },
		});
		await p.settle();
		// bob already has a different file under the same name before he joins: the shared image wins, his copy is kept
		const bob = await p.addUser("bob", { files: { "attachments/Pasted image 1.png": fakePng(30) } });
		await p.settle();
		assert.deepEqual([...(bob.bytes("attachments/Pasted image 1.png") as Uint8Array)], [...pasted], "the shared image wins");
		assert.equal(bob.backups().length, 1, "the local different image is kept in the backup folder");
		assert.deepEqual([...(bob.host.bytes(bob.backups()[0]) as Uint8Array)], [...fakePng(30)]);
		assert.ok(bob.sync.issues().some((i) => /the shared version was kept/.test(i.message) && i.path === "attachments/Pasted image 1.png"));
		// Ctrl+V later: alice pastes another image and puts a card on the board; bob gets both
		const second = fakePng(32);
		alice.host.external.write("attachments/Pasted image 2.png", second);
		const board = parseCanvasJson(alice.text("board.canvas") as string)!;
		board.nodes.push(fileNode("img2", "attachments/Pasted image 2.png", 500, 200));
		alice.host.external.write("board.canvas", canvasFileText(board));
		await p.settle();
		assert.deepEqual([...(bob.bytes("attachments/Pasted image 2.png") as Uint8Array)], [...second]);
		assert.ok(bob.text("board.canvas")?.includes("Pasted image 2.png"));
	} finally {
		await p.close();
	}
});

test("a hostile entry cannot make the client store data that does not match the hash, or something too big", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		await p.settle();
		const real = fakePng(40);
		const realHash = await sha256Hex(real);
		// a rogue editor writes an entry whose hash points at planted data of a different content
		p.blobs.plant(p.projectId, realHash, new TextEncoder().encode("not what the hash says"));
		alice.sync.projectIndex.create({ kind: "blob", path: "evil.png", hash: realHash, size: 3, mime: "image/png" }, "dev:rogue");
		alice.sync.projectIndex.create({ kind: "blob", path: "huge.png", hash: "f".repeat(64), size: 10 * 1024 * 1024 * 1024, mime: "image/png" }, "dev:rogue");
		const bob = await p.addUser("bob", { limits: limits(5000) });
		await p.settle({ timers: false });
		assert.equal(bob.host.has("evil.png"), false);
		assert.equal(bob.host.has("huge.png"), false);
		assert.ok(bob.sync.issues().some((i) => /checksum/.test(i.message)));
		assert.ok(bob.sync.issues().some((i) => /larger than the limit/.test(i.message)));
		assert.equal(p.blobs.callsOf("get", "bob").filter((c) => c.hash === "f".repeat(64)).length, 0, "an oversized claim is never downloaded");
	} finally {
		await p.close();
	}
});
