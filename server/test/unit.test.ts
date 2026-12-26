import "../src/quiet.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as Y from "yjs";
import { parseRange } from "../src/api/blobs.ts";
import { Db } from "../src/db/db.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate } from "../src/db/migrations.ts";
import { createLogger } from "../src/log.ts";
import { captureContent, isEmptyContent } from "../src/services/history.ts";
import { randomCode, randomHex, safeEqual, sha256Hex } from "../src/util/crypto.ts";
import { cleanText, escapeHtml, escapeLike, isHexColor, isHttpsUrl, normalizeLogin, normalizeLookupLogin } from "../src/util/text.ts";
import { AwarenessStore, encodeAwarenessEntries, parseAwarenessUpdate } from "../src/ws/awareness.ts";

describe("text helpers", () => {
	it("escapes everything HTML cares about", () => {
		assert.equal(escapeHtml(`<a href="x" onclick='y'>&\`</a>`), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#96;&lt;/a&gt;");
		assert.equal(escapeHtml("plain text"), "plain text");
		assert.equal(escapeHtml("Привет ✓"), "Привет ✓");
	});

	it("cleans display names: NFC, no control or bidi characters, collapsed spaces, bounded length", () => {
		assert.equal(cleanText("  Ann \t  Lee  ", 20), "Ann Lee");
		assert.equal(cleanText("e\u0301", 5), "\u00e9", "NFC");
		assert.equal(cleanText("a\u202eb\u200bc\u0000d", 20), "a b c d", "bidi override, zero width, NUL");
		assert.equal(cleanText("", 5), null);
		assert.equal(cleanText("   ", 5), null);
		assert.equal(cleanText("x".repeat(6), 5), null);
		assert.equal(cleanText(5, 5), null);
		assert.equal(cleanText(undefined, 5), null);
		assert.equal(cleanText("y".repeat(100_000), 5), null);
	});

	it("validates logins", () => {
		assert.equal(normalizeLogin(" Octo-Cat "), "octo-cat");
		for (const bad of ["", "-start", "a b", "x".repeat(40), "ünï", "a_b", 5, null]) assert.equal(normalizeLogin(bad), null, String(bad));
		assert.equal(normalizeLookupLogin("Foo_Bar~gh1"), "foo_bar~gh1");
		for (const bad of ["", "~x", "a/b", "a b", "x".repeat(70)]) assert.equal(normalizeLookupLogin(bad), null, bad);
	});

	it("escapes LIKE wildcards and recognises colours and https URLs", () => {
		assert.equal(escapeLike("50%_off\\"), "50\\%\\_off\\\\");
		assert.ok(isHexColor("#aBc123"));
		for (const bad of ["#abc", "abc123", "#gggggg", 5, "#1234567"]) assert.ok(!isHexColor(bad));
		assert.ok(isHttpsUrl("https://avatars.example/u/1?v=4"));
		for (const bad of ["http://x.example/a.png", "javascript:alert(1)", "https://user:pw@x.example/", "https://", "not a url", "https://" + "a".repeat(500) + ".example", 5]) assert.ok(!isHttpsUrl(bad), String(bad));
	});
});

describe("crypto helpers", () => {
	it("compares secrets without regard to length differences and hashes consistently", () => {
		assert.ok(safeEqual("abc", "abc"));
		assert.ok(!safeEqual("abc", "abd"));
		assert.ok(!safeEqual("abc", "abcd"));
		assert.ok(!safeEqual("", "x"));
		assert.ok(safeEqual("", ""));
		assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		assert.match(randomHex(16), /^[0-9a-f]{32}$/);
	});

	it("random codes use the whole alphabet without an obvious bias", () => {
		const counts = new Map<string, number>();
		for (let i = 0; i < 4000; i++) for (const ch of randomCode(16)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
		assert.equal(counts.size, 62);
		const values = [...counts.values()];
		const mean = values.reduce((a, b) => a + b, 0) / values.length;
		assert.ok(Math.max(...values) < mean * 1.15 && Math.min(...values) > mean * 0.85, `min ${Math.min(...values)} max ${Math.max(...values)} mean ${mean}`);
		assert.notEqual(randomCode(16), randomCode(16));
	});
});

describe("logger", () => {
	it("writes one JSON line per message, filters by level and hides secret-looking fields", () => {
		const lines: string[] = [];
		const log = createLogger({ level: "info", sink: (l) => lines.push(l), now: () => Date.UTC(2026, 11, 22) });
		log.debug("hidden");
		log.info("hello", { route: "/x", token: "abc", Authorization: "Bearer zzz", deviceCode: "dc", code: "invite", nested: { password: "p", ok: 1 }, err: new Error("boom") });
		log.warn("careful");
		assert.equal(lines.length, 2);
		const first = JSON.parse(lines[0]);
		assert.equal(first.ts, "2026-12-22T00:00:00.000Z");
		assert.equal(first.level, "info");
		assert.equal(first.msg, "hello");
		assert.equal(first.route, "/x");
		assert.equal(first.token, "[redacted]");
		assert.equal(first.Authorization, "[redacted]");
		assert.equal(first.deviceCode, "[redacted]");
		assert.equal(first.code, "[redacted]");
		assert.deepEqual(first.nested, { password: "[redacted]", ok: 1 });
		assert.equal(first.err, "Error: boom");
		assert.ok(!lines[0].includes("abc") && !lines[0].includes("zzz"));
		assert.ok(!lines[0].includes("\n"));
	});

	it("never throws, even when the sink does", () => {
		const log = createLogger({
			sink: () => {
				throw new Error("disk full");
			},
		});
		assert.doesNotThrow(() => log.error("x"));
	});
});

describe("database layer", () => {
	const withDb = (fn: (db: Db, dir: string) => void): void => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-db-"));
		const db = new Db(path.join(dir, "t.sqlite"));
		try {
			fn(db, dir);
		} finally {
			db.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};

	it("creates the schema once, records the migration and refuses a database from the future", () => {
		withDb((db) => {
			assert.equal(migrate(db, 1000), LATEST_SCHEMA_VERSION);
			assert.equal(migrate(db, 2000), LATEST_SCHEMA_VERSION, "running it again does nothing");
			assert.equal(db.value<number>("SELECT COUNT(*) FROM schema_migrations"), MIGRATIONS.length);
			assert.equal(db.value<number>("PRAGMA foreign_keys"), 1);
			assert.equal(db.value<string>("PRAGMA journal_mode"), "wal");
			for (const table of ["users", "bans", "github_mutuals", "friend_requests", "friendships", "blocks", "projects", "members", "invitations", "link_invites", "doc_updates", "history_versions", "blobs", "project_blobs", "audit_log", "kv"]) {
				assert.equal(db.value<number>("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", table), 1, table);
			}
			db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'from the future', 1)");
			assert.throws(() => migrate(db, 3000), /newer than this server supports/);
		});
	});

	it("enforces foreign keys and unique logins", () => {
		withDb((db) => {
			migrate(db, 1);
			assert.throws(() => db.run("INSERT INTO members (project_id, user_id, role, joined_at) VALUES ('p_x', 'u', 'owner', 1)"));
			db.run("INSERT INTO users (id, kind, login, name, color, created_at) VALUES ('dev:a', 'dev', 'a', 'A', '#000000', 1)");
			assert.throws(() => db.run("INSERT INTO users (id, kind, login, name, color, created_at) VALUES ('dev:b', 'dev', 'a', 'B', '#000000', 1)"), /UNIQUE/);
			assert.throws(() => db.run("INSERT INTO users (id, kind, login, name, color, created_at) VALUES ('x', 'robot', 'r', 'R', '#000000', 1)"), /CHECK/);
		});
	});

	it("transactions commit, roll back, nest as savepoints and refuse asynchronous callbacks", () => {
		withDb((db) => {
			db.exec("CREATE TABLE t (n INTEGER)");
			db.transaction(() => db.run("INSERT INTO t VALUES (1)"));
			assert.throws(() =>
				db.transaction(() => {
					db.run("INSERT INTO t VALUES (2)");
					throw new Error("abort");
				}),
			);
			assert.equal(db.value<number>("SELECT COUNT(*) FROM t"), 1, "rolled back");
			db.transaction(() => {
				db.run("INSERT INTO t VALUES (3)");
				assert.throws(() =>
					db.transaction(() => {
						db.run("INSERT INTO t VALUES (4)");
						throw new Error("inner abort");
					}),
				);
				db.transaction(() => db.run("INSERT INTO t VALUES (5)"));
			});
			assert.deepEqual(
				db.all<{ n: number }>("SELECT n FROM t ORDER BY n").map((r) => r.n),
				[1, 3, 5],
				"only the inner one was undone",
			);
			assert.throws(() => db.transaction((async () => 1) as never), /synchronous/);
			assert.equal(db.raw.isTransaction, false, "no transaction is left open");
			assert.equal(db.run("DELETE FROM t WHERE n = ?", 99).changes, 0);
		});
	});

	it("binds booleans, nulls and byte arrays and returns bytes as Uint8Array", () => {
		withDb((db) => {
			db.exec("CREATE TABLE t (a INTEGER, b TEXT, c BLOB)");
			db.run("INSERT INTO t VALUES (?, ?, ?)", true, undefined, new Uint8Array([1, 2, 3]));
			const row = db.get<{ a: number; b: string | null; c: Uint8Array }>("SELECT * FROM t")!;
			assert.equal(row.a, 1);
			assert.equal(row.b, null);
			assert.deepEqual([...row.c], [1, 2, 3]);
			assert.equal(db.get("SELECT * FROM t WHERE a = 5"), undefined);
			assert.equal(db.value("SELECT a FROM t WHERE a = 5"), null);
		});
	});

	it("treats hostile text as data, never as SQL", () => {
		withDb((db) => {
			db.exec("CREATE TABLE t (name TEXT)");
			const evil = "x'); DROP TABLE t; --";
			db.run("INSERT INTO t VALUES (?)", evil);
			assert.equal(db.get<{ name: string }>("SELECT name FROM t WHERE name = ?", evil)?.name, evil);
			assert.equal(db.value<number>("SELECT COUNT(*) FROM sqlite_master WHERE name = 't'"), 1);
		});
	});
});

describe("awareness store and parser", () => {
	const owner = (userId: string) => ({ userId });
	const entry = (clientId: number, clock: number, state: unknown) => ({ clientId, clock, state: JSON.stringify(state) });

	it("encodes and parses updates, rejecting malformed and non-object states", () => {
		const bytes = encodeAwarenessEntries([entry(1, 1, { user: { id: "u" } }), { clientId: 2, clock: 3, state: "null" }]);
		const parsed = parseAwarenessUpdate(bytes, 1000)!;
		assert.deepEqual(parsed.entries.map((e) => [e.clientId, e.clock, e.userId]), [[1, 1, "u"], [2, 3, undefined]]);
		assert.equal(parsed.oversized, 0);
		for (const bad of [new Uint8Array([]), new Uint8Array([1]), new Uint8Array([200, 1]), encodeAwarenessEntries([entry(1, 1, [1, 2])]), encodeAwarenessEntries([{ clientId: 1, clock: 1, state: "12" }]), encodeAwarenessEntries([{ clientId: 1, clock: 1, state: "{bad" }])]) {
			assert.equal(parseAwarenessUpdate(bad, 1000), null);
		}
		const many = encodeAwarenessEntries(Array.from({ length: 65 }, (_, i) => entry(i, 1, {})));
		assert.equal(parseAwarenessUpdate(many, 1000), null, "more than 64 entries in one update");
		const trailing = Uint8Array.from([...encodeAwarenessEntries([entry(1, 1, {})]), 7]);
		assert.equal(parseAwarenessUpdate(trailing, 1000), null);
	});

	it("reports which user a state claims", () => {
		const claim = (state: unknown) => parseAwarenessUpdate(encodeAwarenessEntries([entry(1, 1, state)]), 10_000)!.entries[0].userId;
		assert.equal(claim({ user: { id: "u1" } }), "u1");
		assert.equal(claim({ cursor: 1 }), undefined);
		for (const bad of [{ user: null }, { user: "x" }, { user: [] }, { user: {} }, { user: { id: 3 } }]) assert.equal(claim(bad), null, JSON.stringify(bad));
	});

	it("counts oversized states and skips them", () => {
		const big = entry(1, 1, { pad: "x".repeat(2000) });
		const small = entry(2, 1, { ok: 1 });
		const parsed = parseAwarenessUpdate(encodeAwarenessEntries([big, small]), 1000)!;
		assert.equal(parsed.oversized, 1);
		assert.deepEqual(parsed.entries.map((e) => e.clientId), [2]);
	});

	it("tracks owners, clocks, removals and takeovers", () => {
		const store = new AwarenessStore<{ userId: string }>();
		const [a, a2, b] = [owner("alice"), owner("alice"), owner("bob")];
		let r = store.apply([entry(1, 1, { n: 1 })], a, 4);
		assert.equal(r.relay.length, 1);
		assert.equal(store.size, 1);
		r = store.apply([entry(1, 1, { n: 99 })], a, 4);
		assert.equal(r.relay.length, 0, "same clock is not news");
		r = store.apply([entry(1, 2, { n: 2 })], b, 4);
		assert.equal(r.rejected, 1, "another user cannot touch it");
		r = store.apply([entry(1, 3, { n: 3 })], a2, 4);
		assert.equal(r.relay.length, 1);
		assert.deepEqual(r.takenOver.map((t) => t.clientId), [1], "the same user's other connection takes it over");
		assert.deepEqual(store.idsOwnedBy(a), []);
		assert.deepEqual(store.idsOwnedBy(a2), [1]);
		assert.deepEqual(store.removeOwner(a), [], "the old owner owns nothing any more");
		const removals = store.removeOwner(a2);
		assert.deepEqual(removals, [{ clientId: 1, clock: 4, state: "null" }]);
		assert.equal(store.size, 0);
		assert.deepEqual(store.snapshot(), []);
	});

	it("caps the ids per owner", () => {
		const store = new AwarenessStore<{ userId: string }>();
		const a = owner("alice");
		const r = store.apply([entry(1, 1, {}), entry(2, 1, {}), entry(3, 1, {})], a, 2);
		assert.equal(r.relay.length, 2);
		assert.equal(r.rejected, 1);
	});
});

describe("blob range parser", () => {
	it("understands single ranges and ignores the rest", () => {
		assert.deepEqual(parseRange("bytes=0-9", 100), { start: 0, end: 9 });
		assert.deepEqual(parseRange("bytes=90-", 100), { start: 90, end: 99 });
		assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
		assert.deepEqual(parseRange("bytes=-500", 100), { start: 0, end: 99 });
		assert.deepEqual(parseRange("bytes=95-500", 100), { start: 95, end: 99 });
		assert.equal(parseRange("bytes=100-", 100), "unsatisfiable");
		assert.equal(parseRange("bytes=-0", 100), "unsatisfiable");
		assert.equal(parseRange("bytes=0-0", 0), "unsatisfiable");
		for (const ignored of [undefined, "", "bytes=", "bytes=-", "bytes=5-2", "bytes=0-1,3-4", "lines=0-1", "bytes=a-b", "BYTES=0-1x"]) assert.equal(parseRange(ignored, 100), null, String(ignored));
	});
});

describe("snapshot content detection", () => {
	it("recognises notes and canvases by their content and tolerates anything else", () => {
		const note = new Y.Doc();
		note.getText("contents").insert(0, "hi");
		assert.deepEqual(captureContent(note), { kind: "md", text: "hi" });
		const canvas = new Y.Doc();
		canvas.getMap("nodes").set("n1", new Y.Map([["type", "group"]]));
		const content = captureContent(canvas)!;
		assert.equal(content.kind, "canvas");
		assert.equal(JSON.parse(content.text).nodes[0].id, "n1");
		assert.equal(captureContent(new Y.Doc()), null);
		const odd = new Y.Doc();
		odd.getMap("contents").set("x", 1);
		assert.equal(captureContent(odd), null);
		assert.ok(isEmptyContent({ kind: "md", text: "" }));
		assert.ok(isEmptyContent({ kind: "canvas", text: JSON.stringify({ nodes: [], edges: [] }) }));
		assert.ok(isEmptyContent({ kind: "canvas", text: "garbage" }));
		assert.ok(!isEmptyContent({ kind: "md", text: "x" }));
	});
});
