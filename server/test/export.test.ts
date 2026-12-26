import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { applyCanvasData, formatCanvasData, parseCanvasJson } from "../../shared/canvas-data.ts";
import { buildZip, crc32Of, zipChunks, zipLength, ZipLimitError, type ZipEntry } from "../src/services/zip.ts";
import { addIndexEntry, makeProject, pngBytes, putBlob, setNoteText, sha256 } from "./helpers/fixtures.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";
import { readZip } from "./helpers/zip-reader.ts";

describe("zip encoder", () => {
	it("writes archives that an independent reader accepts, with UTF-8 names and exact lengths", async () => {
		const files = [
			{ name: "a.txt", data: Buffer.from("hello") },
			{ name: "folder/ünï/δ.md", data: Buffer.from("# заголовок\n") },
			{ name: "empty.bin", data: Buffer.alloc(0) },
			{ name: "big.bin", data: Buffer.alloc(300_000, 7) },
		];
		const zip = await buildZip(files);
		const read = readZip(zip);
		assert.deepEqual(
			read.map((f) => f.name),
			files.map((f) => f.name),
		);
		for (const [i, entry] of read.entries()) {
			assert.deepEqual(entry.data, files[i].data, entry.name);
			assert.ok(entry.utf8Flag);
		}
		const entries: ZipEntry[] = files.map((f) => ({ name: f.name, mtime: 0, size: f.data.length, crc32: crc32Of(f.data), body: () => [f.data] }));
		assert.equal(zip.length, zipLength(entries), "the announced length is exact");
	});

	it("an empty archive is just the end record", async () => {
		const zip = await buildZip([]);
		assert.equal(zip.length, 22);
		assert.deepEqual(readZip(zip), []);
	});

	it("streams entries delivered in several chunks and detects entries that change size", async () => {
		const parts = [Buffer.from("ab"), Buffer.from("cd"), Buffer.from("ef")];
		const joined = Buffer.concat(parts);
		const entry: ZipEntry = { name: "chunked.txt", mtime: Date.UTC(2026, 11, 22), size: joined.length, crc32: crc32Of(joined), body: () => parts };
		const chunks: Uint8Array[] = [];
		for await (const chunk of zipChunks([entry])) chunks.push(chunk);
		assert.deepEqual(readZip(Buffer.concat(chunks))[0].data, joined);
		const liar: ZipEntry = { ...entry, size: joined.length + 1 };
		await assert.rejects(async () => {
			for await (const chunk of zipChunks([liar])) void chunk;
		}, ZipLimitError);
	});

	it("refuses what the 32-bit format cannot hold", () => {
		const entry = (name: string, size: number): ZipEntry => ({ name, mtime: 0, size, crc32: 0, body: () => [] });
		assert.throws(() => zipLength([entry("huge", 0x1_0000_0000)]), ZipLimitError);
		assert.throws(() => zipLength([entry("a", 0x9000_0000), entry("b", 0x9000_0000)]), ZipLimitError);
		assert.throws(() => zipLength(Array.from({ length: 70_000 }, (_, i) => entry(`f${i}`, 0))), ZipLimitError);
		assert.throws(() => zipLength([entry("", 1)]), ZipLimitError);
		assert.throws(() => zipLength([entry("x".repeat(70_000), 1)]), ZipLimitError);
	});

	it("clamps dates outside the DOS range", async () => {
		const zip = await buildZip([
			{ name: "old", data: Buffer.from("x"), mtime: 0 },
			{ name: "future", data: Buffer.from("y"), mtime: Date.UTC(2200, 0, 1) },
		]);
		assert.equal(readZip(zip).length, 2);
	});
});

describe("project export", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("exports notes, canvases (project-relative) and attachments, and skips everything unsafe", async () => {
		const f = await makeProject(ts);
		const png = pngBytes("export-image", 300);
		assert.equal((await putBlob(f.owner, ts.api, f.projectId, png, "photo.png")).status, 201);
		const pngHash = sha256(png);

		const note = addIndexEntry(ts, f.projectId, { path: "Notes/Привет ✓.md", kind: "md" });
		setNoteText(ts, f.projectId, note, "# Привет\nhello 世界 ✓\n");
		const canvas = addIndexEntry(ts, f.projectId, { path: "Boards/main.canvas", kind: "canvas" });
		const data = {
			nodes: [
				{ id: "t1", type: "text", x: 0, y: 0, width: 200, height: 100, text: "card" },
				{ id: "i1", type: "file", x: 300, y: 0, width: 200, height: 200, file: "attachments/photo.png" },
			],
			edges: [{ id: "e1", fromNode: "t1", toNode: "i1" }],
		};
		ts.srv.app.docs.transact(f.projectId, canvas, (ydoc) => applyCanvasData(ydoc, data));
		addIndexEntry(ts, f.projectId, { path: "attachments/photo.png", kind: "blob", hash: pngHash, size: png.length, mime: "image/png" });

		// Entries that must not appear.
		addIndexEntry(ts, f.projectId, { path: "deleted.md", kind: "md", del: Date.now() });
		for (const bad of ["../evil.md", "a\\b.md", "/abs.md", "CON.md", ".hidden.md", "dir/../x.md", "trailing.md ", "with:colon.md", "x".repeat(500) + ".md"]) {
			const id = addIndexEntry(ts, f.projectId, { path: bad, kind: "md" });
			setNoteText(ts, f.projectId, id, "should never be exported");
		}
		addIndexEntry(ts, f.projectId, { path: "notes/NOTES/privet.MD", kind: "md" }); // fine on its own
		const dupA = addIndexEntry(ts, f.projectId, { path: "Dup/Case.md", kind: "md" });
		const dupB = addIndexEntry(ts, f.projectId, { path: "dup/case.MD", kind: "md" });
		setNoteText(ts, f.projectId, dupA, "first");
		setNoteText(ts, f.projectId, dupB, "second");
		addIndexEntry(ts, f.projectId, { path: "unknown-kind.txt", kind: "folder" as never, id: "f_" + "9".repeat(24) });
		addIndexEntry(ts, f.projectId, { path: "pics/other-project.png", kind: "blob", hash: sha256("never uploaded here"), size: 5, mime: "image/png" });
		addIndexEntry(ts, f.projectId, { path: "pics/no-hash.png", kind: "blob" });
		addIndexEntry(ts, f.projectId, { path: "pics/gone.png", kind: "blob", hash: f.blobHash, size: 1, mime: "image/png" });
		fs.rmSync(path.join(ts.srv.config.dataDir, "blobs", f.blobHash.slice(0, 2), f.blobHash)); // the fixture's blob vanished from disk

		const res = await f.viewer.get(`/api/projects/${f.projectId}/export`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "application/zip");
		assert.equal(res.headers.get("content-length"), String(res.bytes.length));
		assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="[A-Za-z0-9._-]+\.zip"; filename\*=UTF-8''[A-Za-z0-9._%-]+\.zip$/);
		assert.equal(res.headers.get("cache-control"), "no-store");

		const files = readZip(res.bytes);
		const byName = new Map(files.map((e) => [e.name, e]));
		assert.equal(byName.get("Notes/Привет ✓.md")!.data.toString("utf8"), "# Привет\nhello 世界 ✓\n");
		assert.deepEqual(byName.get("attachments/photo.png")!.data, png);
		const canvasText = byName.get("Boards/main.canvas")!.data.toString("utf8");
		assert.deepEqual(parseCanvasJson(canvasText), {
			nodes: [
				{ id: "t1", type: "text", text: "card", x: 0, y: 0, width: 200, height: 100 },
				{ id: "i1", type: "file", file: "attachments/photo.png", x: 300, y: 0, width: 200, height: 200 },
			],
			edges: [{ id: "e1", fromNode: "t1", toNode: "i1" }],
		});
		assert.ok(canvasText.includes("\t"), "formatted the way Obsidian writes canvases");
		assert.equal(canvasText, formatCanvasData(parseCanvasJson(canvasText)!));

		const names = [...byName.keys()];
		assert.ok(names.includes("notes/NOTES/privet.MD"));
		assert.ok(names.includes("Dup/Case.md") !== names.includes("dup/case.MD"), "of two paths that differ only by case, exactly one is exported");
		for (const forbidden of ["deleted.md", "../evil.md", "a\\b.md", "/abs.md", "CON.md", ".hidden.md", "dir/../x.md", "with:colon.md", "unknown-kind.txt", "pics/other-project.png", "pics/no-hash.png", "pics/gone.png"]) {
			assert.ok(!names.includes(forbidden), forbidden);
		}
		assert.ok(names.every((n) => !n.includes("..") && !n.startsWith("/") && !n.includes("\\")));
		assert.ok(![...byName.values()].some((e) => e.data.toString("utf8").includes("should never be exported")));
	});

	it("exports an empty project as a valid empty archive, for every member role", async () => {
		const owner = await ts.login("exp-owner");
		const projectId = await owner.createProject("Empty");
		const r = await owner.get(`/api/projects/${projectId}/export`);
		assert.equal(r.status, 200);
		assert.deepEqual(readZip(r.bytes), []);
		const f = await makeProject(ts);
		for (const who of ["owner", "editor", "viewer", "guest"] as const) assert.equal((await f[who].get(`/api/projects/${f.projectId}/export`)).status, 200, who);
		assert.equal((await f.stranger.get(`/api/projects/${f.projectId}/export`)).status, 404);
		assert.equal((await ts.api.get(`/api/projects/${f.projectId}/export`)).status, 401);
	});

	it("builds a file name that cannot break out of the header", async () => {
		const owner = await ts.login("exp-owner2");
		for (const name of ['a"; filename="evil.exe', "x\r\nSet-Cookie: a=b", "../../etc/passwd", "ÄÖÜ ✓ 日本語", "   "]) {
			const created = await owner.post("/api/projects", { name });
			if (created.status !== 200) continue; // names that are not plain text are refused earlier
			const r = await owner.get(`/api/projects/${created.json.project.id}/export`);
			const header = r.headers.get("content-disposition") ?? "";
			assert.equal(r.status, 200);
			assert.ok(!/[\r\n]/.test(header));
			assert.match(header, /^attachment; filename="[A-Za-z0-9._-]+\.zip"; filename\*=UTF-8''[A-Za-z0-9._%-]+\.zip$/, `${JSON.stringify(name)} -> ${header}`);
		}
	});

	it("limits how many exports run at once", async () => {
		const limited = await startTestServer({ maxBlobBytes: 20_000_000, tuning: { maxConcurrentExports: 1 } });
		try {
			const f = await makeProject(limited);
			const big = Buffer.concat([pngBytes("big-export"), Buffer.alloc(8_000_000, 3)]);
			assert.equal((await putBlob(f.owner, limited.api, f.projectId, big, "big.png")).status, 201);
			addIndexEntry(limited, f.projectId, { path: "big.png", kind: "blob", hash: sha256(big), size: big.length, mime: "image/png" });
			const slow = await fetch(`${limited.srv.url}/api/projects/${f.projectId}/export`, { headers: { Authorization: `Bearer ${f.owner.token}` } });
			assert.equal(slow.status, 200);
			const reader = slow.body!.getReader();
			await reader.read(); // the download is under way and the server is blocked on our reading
			await new Promise((r) => setTimeout(r, 100));
			const second = await f.owner.get(`/api/projects/${f.projectId}/export`);
			assert.equal(second.status, 429);
			assert.equal(second.json.error.code, "rate_limited");
			assert.ok(second.headers.get("retry-after"));
			// Finish the first download; then a new one is accepted.
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.length;
			}
			assert.ok(total > 7_000_000);
			await new Promise((r) => setTimeout(r, 100));
			assert.equal((await f.owner.get(`/api/projects/${f.projectId}/export`)).status, 200);
		} finally {
			await limited.cleanup();
		}
	});
});
