import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { BLOB_TYPES } from "../../shared/files.ts";
import { jpegBytes, makeProject, pngBytes, putBlob, sha256, type ProjectFixture } from "./helpers/fixtures.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";

const blobFileOf = (ts: TestServer, hash: string): string => path.join(ts.srv.config.dataDir, "blobs", hash.slice(0, 2), hash);
const tmpFiles = (ts: TestServer): string[] => fs.readdirSync(path.join(ts.srv.config.dataDir, "blobs", "tmp"));

function bytesFor(ext: string, seed: string): Buffer {
	const pad = Buffer.from(`-${seed}-`.padEnd(32, "x"));
	const ascii = (s: string): Buffer => Buffer.from(s, "latin1");
	switch (ext) {
		case "png":
			return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pad]);
		case "jpg":
		case "jpeg":
			return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pad]);
		case "gif":
			return Buffer.concat([ascii("GIF89a"), pad]);
		case "webp":
			return Buffer.concat([ascii("RIFF"), Buffer.alloc(4), ascii("WEBP"), pad]);
		case "avif":
			return Buffer.concat([Buffer.alloc(4), ascii("ftypavif"), pad]);
		case "bmp":
			return Buffer.concat([ascii("BM"), pad]);
		case "svg":
			return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/><!-- ${seed} --></svg>`);
		case "pdf":
			return Buffer.concat([ascii("%PDF-1.7\n"), pad]);
		case "mp3":
			return Buffer.concat([ascii("ID3"), pad]);
		case "m4a":
		case "mp4":
		case "m4v":
		case "mov":
			return Buffer.concat([Buffer.alloc(4), ascii("ftypisom"), pad]);
		case "webm":
			return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), pad]);
		case "ogg":
		case "oga":
		case "ogv":
			return Buffer.concat([ascii("OggS"), pad]);
		case "wav":
			return Buffer.concat([ascii("RIFF"), Buffer.alloc(4), ascii("WAVE"), pad]);
		case "flac":
			return Buffer.concat([ascii("fLaC"), pad]);
	}
	throw new Error(`no sample for ${ext}`);
}

describe("blobs: upload and download", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	it("stores an upload, answers 201 then 200, and serves it back with the protective headers", async () => {
		const png = pngBytes("happy", 5000);
		const hash = sha256(png);
		const first = await putBlob(f.owner, ts.api, f.projectId, png);
		assert.equal(first.status, 201);
		assert.deepEqual(first.json, { hash, size: png.length, mime: "image/png" });
		const second = await putBlob(f.owner, ts.api, f.projectId, png);
		assert.equal(second.status, 200);
		assert.deepEqual(second.json, first.json);
		assert.ok(fs.existsSync(blobFileOf(ts, hash)), "stored at data/blobs/<aa>/<hash>");
		assert.deepEqual(fs.readFileSync(blobFileOf(ts, hash)), png);

		const head = await ts.api.call("HEAD", `/api/projects/${f.projectId}/blobs/${hash}`, { token: f.viewer.token });
		assert.equal(head.status, 200);
		assert.equal(head.headers.get("content-length"), String(png.length));
		assert.equal(head.bytes.length, 0);

		const got = await f.viewer.get(`/api/projects/${f.projectId}/blobs/${hash}`);
		assert.equal(got.status, 200);
		assert.deepEqual(Buffer.from(got.bytes), png);
		assert.equal(got.headers.get("content-type"), "image/png");
		assert.equal(got.headers.get("cache-control"), "private, max-age=31536000, immutable");
		assert.equal(got.headers.get("x-content-type-options"), "nosniff");
		assert.equal(got.headers.get("content-security-policy"), "sandbox");
		assert.equal(got.headers.get("content-disposition"), "inline");
		assert.equal(got.headers.get("accept-ranges"), "bytes");
		assert.equal(got.headers.get("etag"), `"${hash}"`);
		const notModified = await ts.api.call("GET", `/api/projects/${f.projectId}/blobs/${hash}`, { token: f.viewer.token, headers: { "If-None-Match": `"${hash}"` } });
		assert.equal(notModified.status, 304);
		assert.equal(tmpFiles(ts).length, 0, "no temporary files are left behind");
	});

	it("HEAD of something that is not there is 404", async () => {
		const r = await ts.api.call("HEAD", `/api/projects/${f.projectId}/blobs/${"0".repeat(64)}`, { token: f.owner.token });
		assert.equal(r.status, 404);
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}/blobs/${"0".repeat(64)}`)).json.error.code, "not_found");
	});

	it("accepts every allowed type with the right signature and reports its MIME type", async () => {
		for (const [ext, mime] of Object.entries(BLOB_TYPES)) {
			const bytes = bytesFor(ext, `type-${ext}`);
			const r = await putBlob(f.owner, ts.api, f.projectId, bytes, `file.${ext}`);
			assert.equal(r.status, 201, `${ext}: ${r.text}`);
			assert.equal(r.json.mime, mime, ext);
			const back = await f.owner.get(`/api/projects/${f.projectId}/blobs/${sha256(bytes)}`);
			assert.equal(back.headers.get("content-type"), mime);
			assert.equal(back.headers.get("content-disposition"), ext === "svg" ? "attachment" : "inline", `${ext} disposition`);
		}
	});

	it("round-trips a multi-megabyte file byte for byte", async () => {
		const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3 * 1024 * 1024 + 123).map((_, i) => (i * 31 + 7) & 0xff)]);
		const hash = sha256(big);
		const up = await putBlob(f.owner, ts.api, f.projectId, big, "big.png");
		assert.equal(up.status, 201);
		const down = await f.editor.get(`/api/projects/${f.projectId}/blobs/${hash}`);
		assert.equal(sha256(down.bytes), hash);
		assert.equal(down.bytes.length, big.length);
	});

	it("supports one byte range", async () => {
		const bytes = pngBytes("range", 200);
		const hash = sha256(bytes);
		await putBlob(f.owner, ts.api, f.projectId, bytes);
		const url = `/api/projects/${f.projectId}/blobs/${hash}`;
		const ranged = async (range: string) => ts.api.call("GET", url, { token: f.owner.token, headers: { Range: range } });
		const a = await ranged("bytes=0-9");
		assert.equal(a.status, 206);
		assert.equal(a.headers.get("content-range"), `bytes 0-9/${bytes.length}`);
		assert.equal(a.headers.get("content-length"), "10");
		assert.deepEqual(Buffer.from(a.bytes), bytes.subarray(0, 10));
		const b = await ranged("bytes=20-");
		assert.equal(b.status, 206);
		assert.deepEqual(Buffer.from(b.bytes), bytes.subarray(20));
		const c = await ranged("bytes=-7");
		assert.equal(c.status, 206);
		assert.deepEqual(Buffer.from(c.bytes), bytes.subarray(bytes.length - 7));
		const d = await ranged(`bytes=${bytes.length - 3}-${bytes.length + 500}`);
		assert.equal(d.status, 206, "an end past the file is clamped");
		assert.deepEqual(Buffer.from(d.bytes), bytes.subarray(bytes.length - 3));
		const e = await ranged(`bytes=${bytes.length}-`);
		assert.equal(e.status, 416);
		assert.equal(e.headers.get("content-range"), `bytes */${bytes.length}`);
		for (const ignored of ["bytes=abc", "bytes=0-1,5-6", "bytes=5-2", "items=0-1", "bytes=-"]) {
			const r = await ranged(ignored);
			assert.equal(r.status, 200, ignored);
			assert.equal(r.bytes.length, bytes.length, ignored);
		}
	});
});

describe("blobs: what is refused", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer({ maxBlobBytes: 5000 });
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	const urlOf = (hash: string): string => `/api/projects/${f.projectId}/blobs/${hash}`;

	it("hash mismatch: nothing is stored and no partial file stays", async () => {
		const bytes = pngBytes("mismatch");
		const wrong = sha256("something else");
		const r = await putBlob(f.owner, ts.api, f.projectId, bytes, "a.png", wrong);
		assert.equal(r.status, 400);
		assert.equal(r.json.error.code, "invalid_hash");
		assert.ok(!fs.existsSync(blobFileOf(ts, wrong)));
		assert.ok(!fs.existsSync(blobFileOf(ts, sha256(bytes))));
		assert.equal((await f.owner.get(urlOf(wrong))).status, 404);
		assert.equal(tmpFiles(ts).length, 0);
	});

	it("wrong magic bytes: a file that only pretends to be an image is refused", async () => {
		const cases: Array<[string, Buffer]> = [
			["a.png", jpegBytes("not-png")],
			["a.jpg", pngBytes("not-jpg")],
			["a.png", Buffer.from("MZ\x90\x00\x03\x00\x00\x00 this is a Windows executable renamed to png".padEnd(80, "\0"), "latin1")],
			["a.png", Buffer.from("#!/bin/sh\nrm -rf /\n")],
			["a.gif", pngBytes("png-as-gif")],
			["a.pdf", Buffer.from("<html><script>alert(1)</script></html>")],
			["a.png", Buffer.alloc(0)],
			["a.png", Buffer.from("PK\x03\x04zipfile".padEnd(30, "\0"), "latin1")],
		];
		for (const [name, bytes] of cases) {
			const r = await putBlob(f.owner, ts.api, f.projectId, bytes, name);
			assert.equal(r.status, 415, `${name}: ${r.text}`);
			assert.equal(r.json.error.code, "unsupported_type");
			assert.ok(!fs.existsSync(blobFileOf(ts, sha256(bytes))), "refused content is never stored");
		}
		assert.equal(tmpFiles(ts).length, 0);
	});

	it("extensions that are not on the list are refused whatever the content", async () => {
		const png = pngBytes("ext");
		for (const name of ["a.exe", "a.dll", "a.js", "a.html", "a.zip", "a.sh", "a.bat", "a.png.exe", "a", "a.", "noext", ".png", "a.png.", "a.PNG.txt"]) {
			const r = await putBlob(f.owner, ts.api, f.projectId, png, name);
			assert.equal(r.status, 415, name);
		}
		assert.equal((await putBlob(f.owner, ts.api, f.projectId, png, "UPPER.PNG")).status, 201, "extensions are case-insensitive");
	});

	it("SVG with active content is refused, wherever the script hides", async () => {
		const bad = [
			`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
			`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>`,
			`<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>`,
			`<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><iframe src="x"/></foreignObject></svg>`,
			`<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html,<script>1</script>"/></svg>`,
		];
		for (const text of bad) {
			const r = await putBlob(f.owner, ts.api, f.projectId, Buffer.from(text), "x.svg");
			assert.equal(r.status, 415, text);
		}
		const notSvg = await putBlob(f.owner, ts.api, f.projectId, Buffer.from("<html>nope</html>"), "x.svg");
		assert.equal(notSvg.status, 415);
		// Past the first 256 KiB that the shared quick check looks at: the server scans the whole file.
		const big = await startTestServer({ maxBlobBytes: 2_000_000 });
		try {
			const bf = await makeProject(big);
			const hidden = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><!--${"a".repeat(300_000)}--><script>alert(1)</script></svg>`);
			assert.equal((await putBlob(bf.owner, big.api, bf.projectId, hidden, "hidden.svg")).status, 415, "script after 300 KB of padding");
			const clean = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><!--${"a".repeat(300_000)}--><rect width="1" height="1"/></svg>`);
			assert.equal((await putBlob(bf.owner, big.api, bf.projectId, clean, "clean.svg")).status, 201, "a large clean SVG is fine");
		} finally {
			await big.cleanup();
		}
	});

	it("too large: refused from the Content-Length before the body is read", async () => {
		const bytes = Buffer.concat([pngBytes("big"), Buffer.alloc(6000)]);
		const r = await putBlob(f.owner, ts.api, f.projectId, bytes);
		assert.equal(r.status, 413);
		assert.equal(r.json.error.code, "too_large");
		assert.ok(!fs.existsSync(blobFileOf(ts, sha256(bytes))));
		// Exactly at the limit is fine.
		const edge = Buffer.concat([pngBytes("edge"), Buffer.alloc(5000 - pngBytes("edge").length)]);
		assert.equal(edge.length, 5000);
		assert.equal((await putBlob(f.owner, ts.api, f.projectId, edge)).status, 201);
	});

	it("too large without a Content-Length (chunked): stopped while streaming, nothing stored", async () => {
		const chunk = pngBytes("chunked", 1500);
		const hash = sha256(Buffer.concat([chunk, chunk, chunk, chunk]));
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < 4; i++) controller.enqueue(chunk);
				controller.close();
			},
		});
		let status = 0;
		try {
			const response = await fetch(`${ts.srv.url}${urlOf(hash)}`, {
				method: "PUT",
				headers: { Authorization: `Bearer ${f.owner.token}`, "X-CT-Name": "c.png" },
				body,
				duplex: "half",
			} as RequestInit);
			status = response.status;
		} catch {
			status = -1; // the server may close the connection right after answering
		}
		assert.ok(status === 413 || status === -1, `status ${status}`);
		await new Promise((r) => setTimeout(r, 50));
		assert.ok(!fs.existsSync(blobFileOf(ts, hash)));
		assert.equal(tmpFiles(ts).length, 0);
	});

	it("requires the X-CT-Name header and a sane name", async () => {
		const bytes = pngBytes("name");
		const call = (headers: Record<string, string>) => ts.api.call("PUT", urlOf(sha256(bytes)), { token: f.owner.token, raw: bytes, headers });
		assert.equal((await call({})).status, 400);
		assert.equal((await call({ "X-CT-Name": "%E0%A4%A" })).status, 400, "broken percent-encoding");
		assert.equal((await call({ "X-CT-Name": "a%00.png" })).status, 400, "control characters");
		assert.equal((await call({ "X-CT-Name": "x".repeat(2000) })).status, 400);
		assert.equal((await call({ "X-CT-Name": encodeURIComponent("картинка №1.png") })).status, 201, "non-ASCII names are fine");
	});

	it("hashes that look like paths never touch the file system", async () => {
		const bytes = pngBytes("traversal");
		const hostile = [
			"..%2F..%2F..%2Fetc%2Fpasswd",
			"%2e%2e%2f%2e%2e%2fsecret",
			"..",
			"%2e%2e",
			"A".repeat(64),
			sha256(bytes).toUpperCase(),
			"0".repeat(63),
			"0".repeat(65),
			"g".repeat(64),
			"0".repeat(60) + "%00%00",
			"0".repeat(32) + "%2F" + "0".repeat(31),
			"0".repeat(32) + "%5C" + "0".repeat(31),
			"%EF%BC%8E%EF%BC%8E",
		];
		const dataDir = ts.srv.config.dataDir;
		const before = JSON.stringify(fs.readdirSync(path.dirname(dataDir)));
		for (const hash of hostile) {
			for (const method of ["HEAD", "GET", "PUT"] as const) {
				const r = await ts.api.call(method, urlOf(hash), { token: f.owner.token, raw: method === "PUT" ? bytes : undefined, headers: { "X-CT-Name": "t.png" } });
				assert.ok(r.status === 400 || r.status === 404, `${method} ${hash} -> ${r.status}`);
				if (method !== "HEAD" && r.status === 400) assert.equal(r.json.error.code, "invalid_hash");
			}
		}
		// Unnormalised raw paths do not match any route.
		const raw = await new Promise<string>((resolve) => {
			const socket = net.connect(ts.srv.port, "127.0.0.1", () => socket.write(`GET /api/projects/${f.projectId}/blobs/../../../etc/passwd HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${f.owner.token}\r\nConnection: close\r\n\r\n`));
			let data = "";
			socket.on("data", (d) => (data += d.toString()));
			socket.on("close", () => resolve(data));
		});
		assert.match(raw, /^HTTP\/1\.1 404/);
		assert.equal(JSON.stringify(fs.readdirSync(path.dirname(dataDir))), before, "nothing was created next to the data directory");
		assert.equal(tmpFiles(ts).length, 0);
	});

	it("an interrupted upload leaves nothing behind", async () => {
		const bytes = pngBytes("interrupted", 4000);
		const hash = sha256(bytes);
		await new Promise<void>((resolve) => {
			const socket = net.connect(ts.srv.port, "127.0.0.1", () => {
				socket.write(`PUT ${urlOf(hash)} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${f.owner.token}\r\nX-CT-Name: i.png\r\nContent-Length: ${bytes.length}\r\n\r\n`);
				socket.write(bytes.subarray(0, 500));
				setTimeout(() => {
					socket.destroy();
					resolve();
				}, 100);
			});
			socket.on("error", () => undefined);
		});
		await new Promise((r) => setTimeout(r, 200));
		assert.ok(!fs.existsSync(blobFileOf(ts, hash)));
		assert.equal(tmpFiles(ts).length, 0);
		assert.equal((await f.owner.get(urlOf(hash))).status, 404);
		assert.equal((await putBlob(f.owner, ts.api, f.projectId, bytes)).status, 201, "the upload can simply be repeated");
	});

	it("viewers, strangers and anonymous callers cannot upload", async () => {
		const bytes = pngBytes("denied");
		assert.equal((await putBlob(f.viewer, ts.api, f.projectId, bytes)).status, 403);
		assert.equal((await putBlob(f.stranger, ts.api, f.projectId, bytes)).status, 404);
		assert.equal((await putBlob(null, ts.api, f.projectId, bytes)).status, 401);
		assert.ok(!fs.existsSync(blobFileOf(ts, sha256(bytes))));
	});

	it("a damaged or missing file on disk is reported without internals", async () => {
		const bytes = pngBytes("damaged", 300);
		const hash = sha256(bytes);
		await putBlob(f.owner, ts.api, f.projectId, bytes);
		fs.writeFileSync(blobFileOf(ts, hash), bytes.subarray(0, 50));
		const damaged = await f.owner.get(urlOf(hash));
		assert.equal(damaged.status, 500);
		assert.equal(damaged.json.error.code, "server_error");
		assert.ok(!damaged.text.includes(ts.srv.config.dataDir), "no paths in error bodies");
		fs.rmSync(blobFileOf(ts, hash));
		assert.equal((await f.owner.get(urlOf(hash))).status, 404);
		// Uploading again repairs it.
		assert.equal((await putBlob(f.owner, ts.api, f.projectId, bytes)).status, 200);
		assert.deepEqual(Buffer.from((await f.owner.get(urlOf(hash))).bytes), bytes);
	});
});

describe("blobs: concurrency, quota and disk space", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer({ maxBlobBytes: 100_000, maxProjectBytes: 1000, minFreeDiskBytes: 10_000 });
	});
	after(async () => ts.cleanup());

	it("concurrent identical uploads store one blob: exactly one 201, the rest 200", async () => {
		const owner = await ts.login("cc-owner");
		const projectId = await owner.createProject("Concurrent");
		const bytes = pngBytes("parallel", 100);
		const results = await Promise.all(Array.from({ length: 10 }, () => putBlob(owner, ts.api, projectId, bytes)));
		const statuses = results.map((r) => r.status).sort();
		assert.equal(statuses.filter((s) => s === 201).length, 1, JSON.stringify(statuses));
		assert.equal(statuses.filter((s) => s === 200).length, 9, JSON.stringify(statuses));
		assert.deepEqual(Buffer.from((await owner.get(`/api/projects/${projectId}/blobs/${sha256(bytes)}`)).bytes), bytes);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM blobs WHERE hash = ?", sha256(bytes)), 1);
		assert.equal(tmpFiles(ts).length, 0);
	});

	it("concurrent different uploads all succeed", async () => {
		const owner = await ts.login("cc-owner2");
		const projectId = await owner.createProject("Many");
		const files = Array.from({ length: 6 }, (_, i) => pngBytes(`many-${i}`, 20));
		const results = await Promise.all(files.map((bytes) => putBlob(owner, ts.api, projectId, bytes)));
		assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201, 201, 201]);
	});

	it("the project quota refuses an upload that would exceed it, and counts each project separately", async () => {
		const owner = await ts.login("q-owner");
		const projectId = await owner.createProject("Quota");
		const a = pngBytes("qa", 500); // 8 + 8 + 500 bytes: about 516
		assert.equal((await putBlob(owner, ts.api, projectId, a)).status, 201);
		const b = pngBytes("qb", 500);
		const over = await putBlob(owner, ts.api, projectId, b);
		assert.equal(over.status, 413);
		assert.equal(over.json.error.code, "quota_exceeded");
		assert.ok(!fs.existsSync(blobFileOf(ts, sha256(b))));
		assert.equal((await putBlob(owner, ts.api, projectId, a)).status, 200, "re-uploading what the project already has costs nothing");
		const other = await owner.createProject("Quota 2");
		assert.equal((await putBlob(owner, ts.api, other, b)).status, 201, "another project has its own quota");
		const third = await owner.createProject("Quota 3");
		assert.equal((await putBlob(owner, ts.api, third, a)).status, 201, "a blob stored for another project is still referenced, and paid for, here");
		const again = await putBlob(owner, ts.api, other, a);
		assert.equal(again.status, 413, "stored once on disk, but each project's quota counts its own references");
		assert.equal(again.json.error.code, "quota_exceeded");
	});

	it("low free disk space refuses uploads (judged from Content-Length and the configured minimum)", async () => {
		const owner = await ts.login("d-owner");
		const projectId = await owner.createProject("Disk");
		const bytes = pngBytes("disk", 100);
		ts.disk.value = 10_050; // 10 000 must stay free; the upload needs about 116
		const low = await putBlob(owner, ts.api, projectId, bytes);
		assert.equal(low.status, 413);
		assert.equal(low.json.error.code, "quota_exceeded");
		assert.ok(!fs.existsSync(blobFileOf(ts, sha256(bytes))));
		ts.disk.value = 10_000 + bytes.length;
		assert.equal((await putBlob(owner, ts.api, projectId, bytes)).status, 201, "exactly enough room");
		ts.disk.value = null;
	});

	it("checks run in the documented order: role, size, disk, hash, type, quota", async () => {
		const owner = await ts.login("o-owner");
		const viewer = await ts.login("o-viewer");
		const projectId = await owner.createProject("Order");
		await owner.addMember(projectId, viewer, "viewer");
		const huge = Buffer.concat([pngBytes("order"), Buffer.alloc(200_000)]); // over maxBlobBytes
		const exe = Buffer.from("MZ not an image at all".padEnd(600, "x"));
		const fits = pngBytes("order-fit", 100);
		const send = (who: typeof owner, bytes: Buffer, name: string, hash: string) => putBlob(who, ts.api, projectId, bytes, name, hash);

		// role comes first
		assert.equal((await send(viewer, huge, "a.png", sha256("x"))).status, 403);
		// size before disk
		ts.disk.value = 0;
		assert.equal((await send(owner, huge, "a.png", sha256("x"))).json.error.code, "too_large");
		// disk before hash
		assert.equal((await send(owner, fits, "a.png", sha256("wrong"))).json.error.code, "quota_exceeded");
		ts.disk.value = null;
		// hash before type
		assert.equal((await send(owner, exe, "a.png", sha256("wrong"))).json.error.code, "invalid_hash");
		// type before quota
		const bigExe = Buffer.from("MZ".padEnd(1500, "x"));
		assert.equal((await send(owner, bigExe, "a.png", sha256(bigExe))).json.error.code, "unsupported_type");
		// quota last
		const bigPng = pngBytes("order-big", 1200);
		assert.equal((await send(owner, bigPng, "a.png", sha256(bigPng))).json.error.code, "quota_exceeded");
		// and a good one passes
		assert.equal((await send(owner, fits, "a.png", sha256(fits))).status, 201);
	});

	it("limits simultaneous uploads", async () => {
		const owner = await ts.login("sim-owner");
		const projectId = await owner.createProject("Simultaneous");
		const stalled: net.Socket[] = [];
		try {
			for (let i = 0; i < 16; i++) {
				const bytes = pngBytes(`stall-${i}`, 100);
				const socket = net.connect(ts.srv.port, "127.0.0.1");
				socket.on("error", () => undefined);
				socket.write(`PUT /api/projects/${projectId}/blobs/${sha256(bytes)} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${owner.token}\r\nX-CT-Name: s.png\r\nContent-Length: ${bytes.length}\r\n\r\n`);
				socket.write(bytes.subarray(0, 20));
				stalled.push(socket);
			}
			await new Promise((r) => setTimeout(r, 300));
			const extra = pngBytes("one-too-many", 50);
			const r = await putBlob(owner, ts.api, projectId, extra);
			assert.equal(r.status, 429);
			assert.equal(r.json.error.code, "rate_limited");
			assert.ok(r.headers.get("retry-after"));
		} finally {
			for (const s of stalled) s.destroy();
		}
		await new Promise((r) => setTimeout(r, 300));
		assert.equal((await putBlob(owner, ts.api, projectId, pngBytes("after", 50))).status, 201);
	});
});

describe("blobs: projects stay apart", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("a blob uploaded to one project is invisible to members of another", async () => {
		const [a, b] = [await makeProject(ts), await makeProject(ts)];
		const bytes = pngBytes("secret-of-a", 64);
		const hash = sha256(bytes);
		assert.equal((await putBlob(a.owner, ts.api, a.projectId, bytes)).status, 201);
		for (const who of [b.owner, b.editor, b.viewer, b.guest]) {
			assert.equal((await who.get(`/api/projects/${b.projectId}/blobs/${hash}`)).status, 404, "not in B");
			assert.equal((await ts.api.call("HEAD", `/api/projects/${b.projectId}/blobs/${hash}`, { token: who.token })).status, 404);
			assert.equal((await who.get(`/api/projects/${a.projectId}/blobs/${hash}`)).status, 404, "and B's people cannot ask A directly");
		}
		assert.equal((await a.stranger.get(`/api/projects/${a.projectId}/blobs/${hash}`)).status, 404);
	});

	it("claiming a hash without the bytes does not grant access; having the bytes does", async () => {
		const [a, b] = [await makeProject(ts), await makeProject(ts)];
		const bytes = pngBytes("shared-content", 64);
		const hash = sha256(bytes);
		await putBlob(a.owner, ts.api, a.projectId, bytes);
		const forged = await putBlob(b.owner, ts.api, b.projectId, pngBytes("not the same", 64), "x.png", hash);
		assert.equal(forged.status, 400);
		assert.equal(forged.json.error.code, "invalid_hash");
		assert.equal((await b.owner.get(`/api/projects/${b.projectId}/blobs/${hash}`)).status, 404, "still no access");
		const honest = await putBlob(b.owner, ts.api, b.projectId, bytes);
		assert.equal(honest.status, 201, "B's own copy is a new reference in B");
		assert.deepEqual(Buffer.from((await b.viewer.get(`/api/projects/${b.projectId}/blobs/${hash}`)).bytes), bytes);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM blobs WHERE hash = ?", hash), 1, "stored once on disk");
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM project_blobs WHERE hash = ?", hash), 2, "referenced by both projects");
	});
});
