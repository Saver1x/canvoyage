import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {
	normalizeProjectPath,
	normalizeRootFolder,
	sniffFile,
	kindForPath,
	toProjectPath,
	toVaultPath,
	withSuffix,
	pathCollisionKey,
	isSha256Hex,
} from "../files.ts";
import { sha256Hex } from "../hash.ts";
import {
	MSG_CONTROL,
	MSG_SYNC,
	decodeFrame,
	frameControl,
	frameSyncStep1,
	frameSyncUpdate,
	frameAwareness,
	readControl,
	readAwarenessPayload,
	newId,
	backoffMs,
	colorForId,
	roleAtLeast,
	FILE_ID_RE,
} from "../protocol.ts";
import {
	applyCanvasData,
	canvasFromShared,
	canvasToShared,
	ensureCanvasHeader,
	exportCanvas,
	formatCanvasData,
	mergeCanvasThreeWay,
	mergeCanvasViewData,
	parseCanvasJson,
	areCanvasDataEqual,
	viewDataBelongsToFile,
	type CanvasJson,
} from "../canvas-data.ts";
import { diffTextChanges, mergeText, normalizeNoteText, setYTextContent } from "../text-diff.ts";

test("normalizeProjectPath accepts normal paths and rejects traversal tricks", () => {
	assert.equal(normalizeProjectPath("notes/a.md"), "notes/a.md");
	assert.equal(normalizeProjectPath("attachments/Pasted image 1.png"), "attachments/Pasted image 1.png");
	assert.equal(normalizeProjectPath("Привет/мир.canvas"), "Привет/мир.canvas");
	const bad = [
		"", "/abs/x.md", "../x.md", "a/../b.md", "a/./b.md", "a//b.md", "a/", "C:/x.md", "C:\\x.md", "a\\b.md",
		".obsidian/app.json", "a/.git/config", ".hidden.md", "CON", "con.md", "a/NUL.txt", "COM1.png", "lpt9",
		"a.md.", "a.md ", "a/ b.md", "a/b\u0000c.md", "a/\u202eb.md", "a/b<c.md", "a/b|c.md", "a/b?.md", "a:b.md", "a.txt:stream",
		"x".repeat(201) + ".md", "a/".repeat(300) + "b.md",
	];
	for (const p of bad) assert.equal(normalizeProjectPath(p), null, JSON.stringify(p));
	assert.equal(normalizeProjectPath(undefined), null);
	assert.equal(normalizeProjectPath(42), null);
});

test("normalizeProjectPath normalises unicode and keeps NFC", () => {
	const nfd = "e\u0301.md";
	assert.equal(normalizeProjectPath(nfd), "\u00e9.md");
});

test("root folder and path mapping", () => {
	assert.equal(normalizeRootFolder(""), "");
	assert.equal(normalizeRootFolder("/Shared/Proj/"), "Shared/Proj");
	assert.equal(normalizeRootFolder("../x"), null);
	assert.equal(toProjectPath("Shared/P", "Shared/P/a/b.md"), "a/b.md");
	assert.equal(toProjectPath("Shared/P", "Other/b.md"), null);
	assert.equal(toProjectPath("Shared/P", "Shared/Pother/b.md"), null);
	assert.equal(toProjectPath("", "a.md"), "a.md");
	assert.equal(toVaultPath("Shared/P", "a.md"), "Shared/P/a.md");
	assert.equal(toVaultPath("", "a.md"), "a.md");
	assert.equal(withSuffix("a/b.md", " (x)"), "a/b (x).md");
	assert.equal(withSuffix("a/b", " (x)"), "a/b (x)");
	assert.equal(pathCollisionKey("A/B.MD"), pathCollisionKey("a/b.md"));
});

test("kindForPath", () => {
	assert.equal(kindForPath("a/b.md"), "md");
	assert.equal(kindForPath("a/b.canvas"), "canvas");
	assert.equal(kindForPath("a/b.PNG"), "blob");
	assert.equal(kindForPath("a/b.exe"), null);
	assert.equal(kindForPath("a/b.txt"), null);
	assert.equal(kindForPath("a/noext"), null);
});

test("sniffFile checks extension and magic bytes", () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
	assert.deepEqual(sniffFile("a.png", png), { ok: true, mime: "image/png", category: "image" });
	assert.equal(sniffFile("a.jpg", png).ok, false, "png bytes with jpg name");
	const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]);
	assert.equal(sniffFile("a.png", exe).ok, false, "exe renamed to png");
	assert.equal(sniffFile("a.exe", exe).ok, false);
	const zip = new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0]);
	assert.equal(sniffFile("a.zip", zip).ok, false);
	assert.equal(sniffFile("a.png", new Uint8Array(0)).ok, false);
	const svgOk = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>');
	assert.equal(sniffFile("a.svg", svgOk).ok, true);
	const svgBad = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
	assert.equal(sniffFile("a.svg", svgBad).ok, false);
	const svgHandler = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>');
	assert.equal(sniffFile("a.svg", svgHandler).ok, false);
	const pdf = new TextEncoder().encode("%PDF-1.7\n...");
	assert.equal(sniffFile("a.pdf", pdf).ok, true);
	const mp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
	assert.equal(sniffFile("a.mp4", mp4).ok, true);
});

test("sha256Hex and id helpers", async () => {
	assert.equal(await sha256Hex(new TextEncoder().encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	assert.ok(isSha256Hex("a".repeat(64)));
	assert.ok(!isSha256Hex("A".repeat(64)));
	assert.ok(FILE_ID_RE.test(newId("f_")));
	assert.notEqual(newId("f_"), newId("f_"));
});

test("frames round trip and malformed input never throws", () => {
	const doc = new Y.Doc();
	doc.getText("x").insert(0, "hi");
	const f1 = decodeFrame(frameSyncStep1("abc", doc));
	assert.ok(f1 && f1.type === MSG_SYNC && f1.docId === "abc");
	const f2 = decodeFrame(frameSyncUpdate("abc", Y.encodeStateAsUpdate(doc)));
	assert.ok(f2 && f2.type === MSG_SYNC);
	const f3 = decodeFrame(frameAwareness("abc", new Uint8Array([1, 2, 3])));
	assert.ok(f3);
	assert.deepEqual([...readAwarenessPayload(f3.decoder)!], [1, 2, 3]);
	const f4 = decodeFrame(frameControl({ t: "auth", token: "tok", projectId: "p_" + "0".repeat(24), protocol: 1 }));
	assert.ok(f4 && f4.type === MSG_CONTROL && f4.docId === "");
	assert.equal(readControl(f4.decoder)?.t, "auth");
	assert.equal(decodeFrame(new Uint8Array([])), null);
	assert.equal(decodeFrame(new Uint8Array([9, 0])), null);
	assert.equal(decodeFrame(new Uint8Array([0, 200, 1, 2])), null);
	for (let i = 0; i < 200; i++) {
		const junk = new Uint8Array(Math.floor(Math.random() * 40));
		crypto.getRandomValues(junk);
		const f = decodeFrame(junk);
		if (f) readControl(f.decoder);
	}
});

test("backoff, color, roles", () => {
	assert.ok(backoffMs(0, () => 0.5) === 1000);
	assert.ok(backoffMs(3, () => 0.5) === 8000);
	assert.ok(backoffMs(20, () => 0.5) === 30000);
	assert.ok(backoffMs(20, () => 1) <= 36000);
	const c = colorForId("gh:1");
	assert.match(c.color, /^#[0-9a-f]{6}$/);
	assert.equal(colorForId("gh:1").color, c.color);
	assert.ok(roleAtLeast("owner", "editor"));
	assert.ok(!roleAtLeast("viewer", "editor"));
	assert.ok(!roleAtLeast(null, "viewer"));
});

const sample: CanvasJson = {
	nodes: [
		{ id: "n1", type: "text", text: "Hello", x: 0, y: 0, width: 200, height: 60, color: "1" },
		{ id: "n2", type: "file", file: "Shared/P/attachments/a.png", x: 300, y: 0, width: 160, height: 120 },
		{ id: "g1", type: "group", label: "Group", x: -50, y: -50, width: 600, height: 400 },
	],
	edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }],
};

test("canvas Yjs roundtrip keeps data, orders groups first", () => {
	const doc = new Y.Doc();
	assert.equal(applyCanvasData(doc, sample, "t", { by: "u1", now: 5 }), true);
	const out = exportCanvas(doc);
	assert.equal(out.nodes[0].id, "g1");
	assert.deepEqual(out.nodes.map((n) => n.id).sort(), ["g1", "n1", "n2"]);
	assert.equal(out.nodes.find((n) => n.id === "n1")!.text, "Hello");
	assert.equal(out.edges.length, 1);
	assert.equal(applyCanvasData(doc, out, "t"), false, "re-applying the export changes nothing");
	assert.equal(doc.getMap("authors").get("n1") !== undefined, true);
	ensureCanvasHeader(doc);
	assert.equal(doc.getMap("meta").get("v"), 1);
});

test("canvas apply is field-level: concurrent move and recolor both survive", () => {
	const a = new Y.Doc();
	applyCanvasData(a, sample, "t");
	const b = new Y.Doc();
	Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
	const dataA = exportCanvas(a);
	dataA.nodes.find((n) => n.id === "n1")!.x = 999;
	applyCanvasData(a, dataA, "a");
	const dataB = exportCanvas(b);
	dataB.nodes.find((n) => n.id === "n1")!.color = "4";
	applyCanvasData(b, dataB, "b");
	Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
	Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
	const n1a = exportCanvas(a).nodes.find((n) => n.id === "n1")!;
	const n1b = exportCanvas(b).nodes.find((n) => n.id === "n1")!;
	assert.equal(n1a.x, 999);
	assert.equal(n1a.color, "4");
	assert.deepEqual(n1a, n1b);
});

test("canvas text edits in the same card merge at character level", () => {
	const a = new Y.Doc();
	applyCanvasData(a, { nodes: [{ id: "n", type: "text", text: "one two three", x: 0, y: 0, width: 1, height: 1 }], edges: [] }, "t");
	const b = new Y.Doc();
	Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
	const da = exportCanvas(a);
	da.nodes[0].text = "ONE two three";
	applyCanvasData(a, da, "a");
	const db = exportCanvas(b);
	db.nodes[0].text = "one two THREE";
	applyCanvasData(b, db, "b");
	Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
	Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
	assert.equal(exportCanvas(a).nodes[0].text, "ONE two THREE");
	assert.equal(exportCanvas(b).nodes[0].text, "ONE two THREE");
});

test("canvas deletion respects the baseline", () => {
	const doc = new Y.Doc();
	applyCanvasData(doc, sample, "t");
	const withoutN1: CanvasJson = { nodes: sample.nodes.filter((n) => n.id !== "n1"), edges: [] };
	applyCanvasData(doc, withoutN1, "t", { deletionBaseline: { nodes: [{ id: "n2" } as never], edges: [] } });
	assert.ok(exportCanvas(doc).nodes.some((n) => n.id === "n1"), "n1 was not in the baseline, so it must not be deleted");
	applyCanvasData(doc, withoutN1, "t");
	assert.ok(!exportCanvas(doc).nodes.some((n) => n.id === "n1"));
});

test("three-way merge keeps edits from both sides and does not resurrect deletions", () => {
	const base = sample;
	const ours: CanvasJson = structuredClone(base);
	ours.nodes.find((n) => n.id === "n1")!.x = 10;
	const theirs: CanvasJson = structuredClone(base);
	theirs.nodes.find((n) => n.id === "n1")!.color = "5";
	theirs.nodes = theirs.nodes.filter((n) => n.id !== "n2");
	theirs.nodes.push({ id: "n3", type: "text", text: "new", x: 1, y: 1, width: 1, height: 1 });
	const merged = mergeCanvasThreeWay(base, ours, theirs);
	const n1 = merged.nodes.find((n) => n.id === "n1")!;
	assert.equal(n1.x, 10);
	assert.equal(n1.color, "5");
	assert.ok(merged.nodes.some((n) => n.id === "n3"));
	assert.ok(!merged.nodes.some((n) => n.id === "n2"), "deleted by theirs, unchanged by ours");
	assert.equal(merged.edges.length, 0, "edge to the deleted node is dropped");
});

test("mergeCanvasViewData is additive and viewDataBelongsToFile detects a foreign view", () => {
	const crdt: CanvasJson = { nodes: [sample.nodes[0]], edges: [] };
	const view: CanvasJson = { nodes: [sample.nodes[0], sample.nodes[1]], edges: [] };
	const merged = mergeCanvasViewData(crdt, view);
	assert.equal(merged, null, "view has everything crdt has and more: nothing to change");
	const merged2 = mergeCanvasViewData(view, crdt);
	assert.equal(merged2!.nodes.length, 2);
	assert.equal(viewDataBelongsToFile(view, crdt, view), true);
	const foreign: CanvasJson = { nodes: [{ id: "zz", type: "text", text: "other", x: 0, y: 0, width: 1, height: 1 }], edges: [] };
	assert.equal(viewDataBelongsToFile(foreign, crdt, crdt), false);
	assert.ok(areCanvasDataEqual(sample, structuredClone(sample)));
});

test("formatCanvasData matches Obsidian's layout and parses back", () => {
	const text = formatCanvasData(sample);
	assert.ok(text.startsWith("{\n\t\"nodes\":[\n\t\t{"));
	assert.deepEqual(parseCanvasJson(text), sample);
	assert.deepEqual(parseCanvasJson(""), { nodes: [], edges: [] });
	assert.equal(parseCanvasJson("{broken"), null);
	assert.equal(parseCanvasJson("[]"), null);
});

test("canvas path mapping between vault and project", () => {
	const shared = canvasToShared(sample, "Shared/P");
	assert.equal(shared.nodes.find((n) => n.id === "n2")!.file, "attachments/a.png");
	const outside = canvasToShared({ nodes: [{ id: "x", type: "file", file: "Other/z.png", x: 0, y: 0, width: 1, height: 1 }], edges: [] }, "Shared/P");
	assert.equal(outside.nodes[0].file, "../vault/Other/z.png");
	const back = canvasFromShared(shared, "Other/Root");
	assert.equal(back.nodes.find((n) => n.id === "n2")!.file, "Other/Root/attachments/a.png");
	assert.equal(canvasFromShared(outside, "Z").nodes[0].file, "Other/z.png");
	const evil = canvasFromShared({ nodes: [{ id: "x", type: "file", file: "../../secret.md", x: 0, y: 0, width: 1, height: 1 }], edges: [] }, "Shared/P");
	assert.equal(evil.nodes[0].file, "Shared/P/invalid-path");
	assert.equal(canvasFromShared(shared, "").nodes.find((n) => n.id === "n2")!.file, "attachments/a.png");
	// An external marker coming from the network must not smuggle in paths that escape the vault or point at hidden folders.
	for (const hostile of ["../vault/../../Users/x/secret.png", "../vault//etc/passwd.png", "../vault/C:/Users/x/a.png", "../vault/.obsidian/plugins/x/data.png", "../vault/a\\..\\b.png", "../vault/"]) {
		const out = canvasFromShared({ nodes: [{ id: "x", type: "file", file: hostile, x: 0, y: 0, width: 1, height: 1 }], edges: [] }, "Shared/P");
		assert.equal(out.nodes[0].file, "Shared/P/invalid-path", hostile);
	}
});

test("text diff applies minimal edits and merges", () => {
	const doc = new Y.Doc();
	const t = doc.getText("contents");
	t.insert(0, "line1\nline2\nline3\n");
	assert.equal(setYTextContent(t, "line1\nLINE2\nline3\nline4\n", "x"), true);
	assert.equal(t.toString(), "line1\nLINE2\nline3\nline4\n");
	assert.equal(setYTextContent(t, t.toString()), false);
	assert.deepEqual(diffTextChanges("abc", "abc"), []);
	assert.equal(normalizeNoteText("a\r\nb\rc\n"), "a\nb\nc\n");
	assert.equal(mergeText("a b c", "A b c", "a b C").text, "A b C");
	const emoji = new Y.Doc().getText("x");
	assert.ok(emoji);
	const d2 = new Y.Doc();
	const t2 = d2.getText("c");
	t2.insert(0, "x😀y");
	setYTextContent(t2, "x😀😀y");
	assert.equal(t2.toString(), "x😀😀y");
});
