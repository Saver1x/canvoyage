import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { sanitizeAwarenessCursor, sanitizeAwarenessState, sanitizeAwarenessUpdate, sanitizeAwarenessUser } from "../awareness.ts";

function encode(entries: Array<{ clientId: number; clock: number; state: string }>): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, entries.length);
	for (const e of entries) {
		encoding.writeVarUint(encoder, e.clientId);
		encoding.writeVarUint(encoder, e.clock);
		encoding.writeVarString(encoder, e.state);
	}
	return encoding.toUint8Array(encoder);
}

function decode(bytes: Uint8Array): Array<{ clientId: number; clock: number; state: string }> {
	const decoder = decoding.createDecoder(bytes);
	const count = decoding.readVarUint(decoder);
	const out = [];
	for (let i = 0; i < count; i++) out.push({ clientId: decoding.readVarUint(decoder), clock: decoding.readVarUint(decoder), state: decoding.readVarString(decoder) });
	return out;
}

describe("awareness user sanitizing", () => {
	test("a well-formed user passes through unchanged", () => {
		const user = { id: "u_1", name: "Анна", login: "anna-k", color: "#4c6ef5", colorLight: "#4c6ef533", avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4" };
		assert.deepEqual(sanitizeAwarenessUser(user), user);
	});

	test("colors that are not plain hex are dropped, so CSS cannot be injected through them", () => {
		const hostile = [
			"red; position: fixed; top: 0; left: 0; width: 100vw; height: 100vh",
			"#fff; background: url(https://evil.example/x)",
			"url(https://evil.example/x)",
			"var(--x)",
			"#12345",
			"#1234567",
			"rgb(0,0,0)",
			"#ggg000",
			"",
		];
		for (const color of hostile) {
			const cleaned = sanitizeAwarenessUser({ id: "u_1", color, colorLight: color });
			assert.equal(cleaned!.color, undefined, `color ${JSON.stringify(color)} must go`);
			assert.equal(cleaned!.colorLight, undefined, `colorLight ${JSON.stringify(color)} must go`);
		}
		assert.equal(sanitizeAwarenessUser({ id: "u", colorLight: "#aabbcc80" })!.colorLight, "#aabbcc80");
	});

	test("names lose control and direction characters and are cut to 60", () => {
		assert.equal(sanitizeAwarenessUser({ id: "u", name: "A\u0000B\u202eC\nD" })!.name, "ABCD");
		assert.equal(sanitizeAwarenessUser({ id: "u", name: "x".repeat(500) })!.name!.length, 60);
		assert.equal(sanitizeAwarenessUser({ id: "u", name: "   " })!.name, undefined);
		assert.equal(sanitizeAwarenessUser({ id: "u", name: 42 })!.name, undefined);
	});

	test("avatars must be plain https URLs", () => {
		for (const avatarUrl of ["http://x.example/a.png", "javascript:alert(1)", "https://x.example/a.png\") ; background: url(", "https://x.example/a b.png", "https://x.example/(a).png", "data:image/png;base64,AAAA", "https://" + "a".repeat(600)]) {
			assert.equal(sanitizeAwarenessUser({ id: "u", avatarUrl })!.avatarUrl, undefined, avatarUrl.slice(0, 40));
		}
		assert.equal(sanitizeAwarenessUser({ id: "u", avatarUrl: "https://avatars.githubusercontent.com/u/9?v=4&s=64" })!.avatarUrl, "https://avatars.githubusercontent.com/u/9?v=4&s=64");
	});

	test("unknown keys are dropped; ids and logins are checked", () => {
		const cleaned = sanitizeAwarenessUser({ id: "u_1", login: "bad login!", extra: { deep: 1 }, __proto__: { polluted: true } });
		assert.deepEqual(cleaned, { id: "u_1" });
		assert.equal(sanitizeAwarenessUser({ id: "x".repeat(200) })!.id, undefined);
		assert.equal(sanitizeAwarenessUser("nope"), null);
		assert.equal(sanitizeAwarenessUser(null), null);
		assert.equal(sanitizeAwarenessUser([1]), null);
	});

	test("a state keeps its other fields; a state without user is untouched; a broken user is removed", () => {
		const state = { canvas: { x: 1 }, ping: { id: "p" }, user: { id: "u", color: "bad" } };
		assert.deepEqual(sanitizeAwarenessState(state), { canvas: { x: 1 }, ping: { id: "p" }, user: { id: "u" } });
		const noUser = { other: 1 };
		assert.equal(sanitizeAwarenessState(noUser), noUser);
		assert.deepEqual(sanitizeAwarenessState({ user: "x", other: 1 }), { other: 1 });
	});
});

describe("awareness cursor sanitizing", () => {
	function realCursor(index: number): { anchor: unknown; head: unknown } {
		const ydoc = new Y.Doc();
		const ytext = ydoc.getText("contents");
		ytext.insert(0, "hello world");
		// Over the wire it is JSON: plain objects, not the ID class instances Yjs hands out.
		const pos = (i: number) => JSON.parse(JSON.stringify(Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(ytext, i)))) as unknown;
		return { anchor: pos(index), head: pos(index + 2 > 11 ? 11 : index + 2) };
	}

	test("positions produced by y-codemirror.next pass unchanged, in the middle and at the very end of the text", () => {
		for (const index of [0, 3, 9, 11]) {
			const cursor = realCursor(index);
			assert.deepEqual(sanitizeAwarenessCursor(cursor), cursor, `index ${index}`);
		}
		const same = realCursor(4);
		assert.deepEqual(sanitizeAwarenessState({ cursor: same, user: { id: "u" } }).cursor, same);
	});

	test("anything that would make the receiving editor throw while drawing the caret is refused", () => {
		const good = realCursor(3).anchor as Record<string, unknown>;
		const broken: unknown[] = [
			{},
			{ anchor: {}, head: {} },
			{ anchor: good },
			{ anchor: good, head: null },
			{ anchor: good, head: {} },
			{ anchor: good, head: { tname: "evil-root" } },
			{ anchor: good, head: { item: { client: -1, clock: 0 } } },
			{ anchor: good, head: { item: { client: 1.5, clock: 0 } } },
			{ anchor: good, head: { item: { client: 1 } } },
			{ anchor: good, head: { item: "x" } },
			{ anchor: good, head: { type: [] , tname: "contents" } },
			{ anchor: good, head: { tname: "contents", assoc: "left" } },
			{ anchor: good, head: { tname: "contents", assoc: Infinity } },
			{ anchor: [good], head: good },
			"cursor",
			42,
			[],
		];
		for (const cursor of broken) assert.equal(sanitizeAwarenessCursor(cursor), null, JSON.stringify(cursor));
	});

	test("a state keeps no broken caret: it becomes null, and a missing or null caret stays as it is", () => {
		assert.equal(sanitizeAwarenessState({ cursor: { anchor: {}, head: {} }, other: 1 }).cursor, null);
		const noCaret = { cursor: null, other: 1 };
		assert.equal(sanitizeAwarenessState(noCaret), noCaret);
		const none = { other: 1 };
		assert.equal(sanitizeAwarenessState(none), none);
	});

	test("an update carrying a broken caret is cleaned in place and stays decodable", () => {
		const update = encode([{ clientId: 3, clock: 1, state: JSON.stringify({ user: { id: "u" }, cursor: { anchor: {}, head: {} } }) }]);
		const out = sanitizeAwarenessUpdate(update)!;
		assert.deepEqual(JSON.parse(decode(out)[0].state), { user: { id: "u" }, cursor: null });
	});
});

describe("awareness update sanitizing", () => {
	test("each state of an update is cleaned and the framing is preserved", () => {
		const update = encode([
			{ clientId: 7, clock: 3, state: JSON.stringify({ user: { id: "u_1", color: "red;x" }, other: { a: 1 } }) },
			{ clientId: 8, clock: 1, state: "null" },
			{ clientId: 9, clock: 2, state: JSON.stringify({ user: { id: "u_2", color: "#112233" } }) },
		]);
		const out = sanitizeAwarenessUpdate(update);
		assert.ok(out);
		const entries = decode(out!);
		assert.deepEqual(entries.map((e) => [e.clientId, e.clock]), [[7, 3], [8, 1], [9, 2]]);
		assert.deepEqual(JSON.parse(entries[0].state), { user: { id: "u_1" }, other: { a: 1 } });
		assert.equal(entries[1].state, "null");
		assert.deepEqual(JSON.parse(entries[2].state), { user: { id: "u_2", color: "#112233" } });
	});

	test("malformed updates are refused", () => {
		assert.equal(sanitizeAwarenessUpdate(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f])), null);
		assert.equal(sanitizeAwarenessUpdate(encode([{ clientId: 1, clock: 1, state: "{not json" }])), null);
		assert.equal(sanitizeAwarenessUpdate(encode([{ clientId: 1, clock: 1, state: "[1,2]" }])), null);
		assert.equal(sanitizeAwarenessUpdate(encode([{ clientId: 1, clock: 1, state: "42" }])), null);
		const withTrailing = new Uint8Array([...encode([{ clientId: 1, clock: 1, state: "null" }]), 0]);
		assert.equal(sanitizeAwarenessUpdate(withTrailing), null);
		assert.equal(sanitizeAwarenessUpdate(new Uint8Array()), null);
	});
});
