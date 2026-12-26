import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { frameAwareness } from "../../shared/protocol.ts";
import { makeProject, type ProjectFixture } from "./helpers/fixtures.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";
import { WsClient, awarenessUpdate, type SyncedDoc } from "./helpers/ws-client.ts";

const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The entries of every awareness frame a document received, flattened. */
const received = (doc: SyncedDoc): Array<{ clientId: number; clock: number; state: any }> => doc.awarenessFrames.flat();
const stateOf = (doc: SyncedDoc, clientId: number): any => doc.awareness.getStates().get(clientId);

describe("awareness relay", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	let docCounter = 0;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	const open = (who: "owner" | "editor" | "viewer" | "guest"): Promise<WsClient & { hello: any }> => WsClient.open(ts.srv.wsUrl, f[who].token, f.projectId);
	const nextDoc = (): string => `aw-doc-${++docCounter}`;
	const user = (who: "owner" | "editor" | "viewer" | "guest") => ({ id: f[who].user.id, name: f[who].user.name, color: "#ff0000", colorLight: "#ff000033" });

	it("relays a client's presence to the others and tells late subscribers who is there", async () => {
		const docId = nextDoc();
		const [a, b] = [await open("owner"), await open("editor")];
		try {
			const [da, db] = [await a.openDoc(docId), await b.openDoc(docId)];
			da.setPresence({ user: user("owner"), marker: { anchor: 1, head: 3 } });
			await b.waitUntil(() => (stateOf(db, da.ydoc.clientID) ? true : undefined));
			assert.deepEqual(stateOf(db, da.ydoc.clientID).marker, { anchor: 1, head: 3 });
			assert.equal(stateOf(db, da.ydoc.clientID).user.id, f.owner.user.id);
			// B's own presence reaches A but is not echoed back to B.
			const before = received(db).length;
			db.setPresence({ user: user("editor"), marker: { anchor: 0, head: 0 } });
			await a.waitUntil(() => (stateOf(da, db.ydoc.clientID) ? true : undefined));
			await settle();
			assert.equal(received(db).filter((e) => e.clientId === db.ydoc.clientID).length, 0, "no echo to the sender");
			assert.equal(received(db).length, before);
			// A newcomer gets the current states right after subscribing.
			const c = await open("viewer");
			try {
				const dc = await c.openDoc(docId);
				await c.waitUntil(() => (stateOf(dc, da.ydoc.clientID) && stateOf(dc, db.ydoc.clientID) ? true : undefined));
			} finally {
				await c.close();
			}
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("removes a client's presence when it disconnects or unsubscribes", async () => {
		const docId = nextDoc();
		const [a, b, c] = [await open("owner"), await open("editor"), await open("viewer")];
		try {
			const [da, db, dc] = [await a.openDoc(docId), await b.openDoc(docId), await c.openDoc(docId)];
			da.setPresence({ user: user("owner"), marker: null });
			db.setPresence({ user: user("editor"), marker: null });
			await c.waitUntil(() => (stateOf(dc, da.ydoc.clientID) && stateOf(dc, db.ydoc.clientID) ? true : undefined));
			a.unsubscribe(docId);
			await c.waitUntil(() => (stateOf(dc, da.ydoc.clientID) === undefined ? true : undefined));
			assert.ok(stateOf(dc, db.ydoc.clientID), "B is still there");
			await b.close();
			await c.waitUntil(() => (stateOf(dc, db.ydoc.clientID) === undefined ? true : undefined));
			// The removal came from the server with a higher clock than the last state.
			const removal = received(dc).filter((e) => e.clientId === db.ydoc.clientID && e.state === null).at(-1);
			const lastState = received(dc).filter((e) => e.clientId === db.ydoc.clientID && e.state !== null).at(-1);
			assert.ok(removal && lastState && removal.clock > lastState.clock);
		} finally {
			await Promise.all([a.close(), c.close()]);
		}
	});

	it("a connection cannot set or remove awareness clients it did not introduce", async () => {
		const docId = nextDoc();
		const [victim, observer, attacker] = [await open("owner"), await open("viewer"), await open("editor")];
		try {
			const [dv, dobs, da] = [await victim.openDoc(docId), await observer.openDoc(docId), await attacker.openDoc(docId)];
			dv.setPresence({ user: user("owner"), marker: { anchor: 5, head: 5 } });
			await observer.waitUntil(() => (stateOf(dobs, dv.ydoc.clientID) ? true : undefined));
			const victimId = dv.ydoc.clientID;
			const clock = dv.awareness.meta.get(victimId)!.clock;

			// Overwrite the victim's state with a fake one (higher clock), as the attacker's own user.
			attacker.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: victimId, clock: clock + 10, state: JSON.stringify({ user: user("editor"), marker: { anchor: 0, head: 99 } }) }])));
			assert.equal((await attacker.waitForControl("doc-error")).code, "forbidden");
			// Remove the victim.
			attacker.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: victimId, clock: clock + 11, state: "null" }])));
			assert.equal((await attacker.waitForControl("doc-error")).code, "forbidden");
			await settle(250);
			assert.deepEqual(stateOf(dobs, victimId).marker, { anchor: 5, head: 5 }, "the observer still sees the real state");
			assert.equal(received(dobs).filter((e) => e.clientId === victimId && e.clock >= clock + 10).length, 0);
			assert.equal(attacker.closed, null, "the attacker is told, not disconnected");

			// A late subscriber is told the real state as well.
			const late = await open("guest");
			try {
				const dl = await late.openDoc(docId);
				await late.waitUntil(() => (stateOf(dl, victimId) ? true : undefined));
				assert.deepEqual(stateOf(dl, victimId).marker, { anchor: 5, head: 5 });
			} finally {
				await late.close();
			}
			void da;
		} finally {
			await Promise.all([victim.close(), observer.close(), attacker.close()]);
		}
	});

	it("the same user's new connection may take over a client id from a half-dead one (a reconnect)", async () => {
		const docId = nextDoc();
		const [first, watcher] = [await open("editor"), await open("viewer")];
		try {
			const [d1, dw] = [await first.openDoc(docId), await watcher.openDoc(docId)];
			d1.setPresence({ user: user("editor"), marker: { anchor: 1, head: 1 } });
			await watcher.waitUntil(() => (stateOf(dw, d1.ydoc.clientID) ? true : undefined));
			const id = d1.ydoc.clientID;
			const clock = d1.awareness.meta.get(id)!.clock;
			// The old connection is still half-open on the server; the same user reconnects with the same client id.
			const second = await open("editor");
			try {
				await second.openDoc(docId);
				second.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: id, clock: clock + 1, state: JSON.stringify({ user: user("editor"), marker: { anchor: 7, head: 7 } }) }])));
				await watcher.waitUntil(() => (stateOf(dw, id)?.marker?.anchor === 7 ? true : undefined));
				assert.equal(second.all("doc-error").length, 0);
				// When the old, half-dead connection is finally cleaned up it must not wipe the new owner's state.
				first.drop();
				await settle(300);
				assert.equal(stateOf(dw, id)?.marker?.anchor, 7);
			} finally {
				await second.close();
			}
		} finally {
			await Promise.all([first.close(), watcher.close()]);
		}
	});

	it("limits how many client ids one connection may introduce per document", async () => {
		const docId = nextDoc();
		const [a, b] = [await open("owner"), await open("viewer")];
		try {
			await a.openDoc(docId);
			const db = await b.openDoc(docId);
			for (let i = 1; i <= 9; i++) {
				a.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: 1000 + i, clock: 1, state: JSON.stringify({ user: user("owner") }) }])));
			}
			assert.equal((await a.waitForControl("doc-error")).code, "forbidden");
			await settle(250);
			const ids = new Set(received(db).map((e) => e.clientId));
			assert.equal(ids.size, 8);
			assert.ok(!ids.has(1009));
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("ignores stale updates and removals of clients that were never introduced", async () => {
		const docId = nextDoc();
		const [a, b] = [await open("owner"), await open("viewer")];
		try {
			await a.openDoc(docId);
			const db = await b.openDoc(docId);
			const send = (clock: number, state: unknown) =>
				a.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: 555, clock, state: JSON.stringify(state) }])));
			send(5, { user: user("owner"), n: 5 });
			await b.waitUntil(() => (stateOf(db, 555)?.n === 5 ? true : undefined));
			send(3, { user: user("owner"), n: 3 });
			send(5, { user: user("owner"), n: 55 });
			a.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: 777, clock: 9, state: "null" }])));
			await settle(250);
			assert.equal(stateOf(db, 555).n, 5, "older or equal clocks do not overwrite");
			assert.equal(received(db).filter((e) => e.clientId === 777).length, 0);
			send(6, null);
			await b.waitUntil(() => (stateOf(db, 555) === undefined ? true : undefined));
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("viewers may send presence; unsubscribed connections may not", async () => {
		const docId = nextDoc();
		const [a, viewer, stray] = [await open("owner"), await open("viewer"), await open("editor")];
		try {
			const [da, dv] = [await a.openDoc(docId), await viewer.openDoc(docId)];
			dv.setPresence({ user: user("viewer"), marker: { anchor: 2, head: 2 } });
			await a.waitUntil(() => (stateOf(da, dv.ydoc.clientID) ? true : undefined));
			assert.equal(viewer.all("doc-error").length, 0);
			stray.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId: 31, clock: 1, state: "{}" }])));
			assert.equal((await stray.waitForControl("doc-error")).code, "not_subscribed");
		} finally {
			await Promise.all([a.close(), viewer.close(), stray.close()]);
		}
	});

	it("works the same for the project index document", async () => {
		const [a, b] = [await open("owner"), await open("editor")];
		try {
			const [da, db] = [await a.openDoc("index"), await b.openDoc("index")];
			da.setPresence({ user: user("owner"), viewing: { path: "a.canvas", docId: "f_x" }, active: true });
			await b.waitUntil(() => (stateOf(db, da.ydoc.clientID)?.active === true ? true : undefined));
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});
});

describe("awareness identity", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	it("drops states that claim another user, with doc-error forbidden; states without a user are fine", async () => {
		const docId = "identity-doc";
		const [liar, watcher] = [await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId)];
		try {
			await liar.openDoc(docId);
			const dw = await watcher.openDoc(docId);
			const send = (clientId: number, clock: number, state: unknown): void =>
				liar.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId, clock, state: JSON.stringify(state) }])));
			const mine = { id: f.editor.user.id, name: "Me", color: "#00ff00", colorLight: "#00ff0033" };

			// An honest state is relayed.
			send(201, 1, { user: mine, marker: { anchor: 0, head: 0 } });
			await watcher.waitUntil(() => (stateOf(dw, 201) ? true : undefined));
			assert.equal(liar.all("doc-error").length, 0);

			// Each kind of lie is dropped and reported; none is relayed or applied.
			const lies: Array<[string, unknown]> = [
				["another user's id", { user: { ...mine, id: f.owner.user.id }, marker: null }],
				["the owner's id on a fresh client id", { user: { id: f.owner.user.id, name: "The Owner" } }],
				["an id of a guest", { user: { ...mine, id: "guest:00000000-0000-0000-0000-000000000000" } }],
				["a user without an id", { user: { name: "Nameless" } }],
				["a user that is a string", { user: "someone" }],
				["a user that is null", { user: null }],
				["a user that is an array", { user: [mine] }],
				["a numeric id", { user: { ...mine, id: 5 } }],
				["an id with different case", { user: { ...mine, id: f.editor.user.id.toUpperCase() } }],
			];
			let clientId = 300;
			for (const [what, state] of lies) {
				clientId++;
				send(clientId, 1, state);
				const error = await liar.waitForControl("doc-error");
				assert.equal(error.code, "forbidden", what);
				assert.equal(error.docId, docId);
			}
			// A lie about an existing client of the sender does not change what others see either.
			send(201, 2, { user: { ...mine, id: f.owner.user.id }, marker: { anchor: 9, head: 9 } });
			assert.equal((await liar.waitForControl("doc-error")).code, "forbidden");
			await settle(250);
			assert.deepEqual(stateOf(dw, 201).marker, { anchor: 0, head: 0 });
			for (let id = 301; id <= clientId; id++) assert.equal(stateOf(dw, id), undefined, `client ${id} was never relayed`);
			assert.equal(liar.closed, null);

			// No `user` at all is allowed: it just shows nothing.
			send(250, 1, { marker: { anchor: 4, head: 4 } });
			await watcher.waitUntil(() => (stateOf(dw, 250) ? true : undefined));
			assert.equal(stateOf(dw, 250).user, undefined);
		} finally {
			await Promise.all([liar.close(), watcher.close()]);
		}
	});

	it("a mixed update keeps the honest entries and drops the dishonest ones", async () => {
		const docId = "mixed-doc";
		const [a, b] = [await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId)];
		try {
			await a.openDoc(docId);
			const db = await b.openDoc(docId);
			a.sendRaw(
				frameAwareness(
					docId,
					awarenessUpdate([
						{ clientId: 11, clock: 1, state: JSON.stringify({ user: { id: f.editor.user.id }, ok: true }) },
						{ clientId: 12, clock: 1, state: JSON.stringify({ user: { id: f.owner.user.id }, ok: false }) },
					]),
				),
			);
			assert.equal((await a.waitForControl("doc-error")).code, "forbidden");
			await b.waitUntil(() => (stateOf(db, 11)?.ok === true ? true : undefined));
			await settle(150);
			assert.equal(stateOf(db, 12), undefined);
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("colors, names and avatars that could carry CSS or markup are cleaned before they are relayed", async () => {
		const docId = "clean-doc";
		const [a, b] = [await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId)];
		try {
			await a.openDoc(docId);
			const db = await b.openDoc(docId);
			a.sendRaw(
				frameAwareness(
					docId,
					awarenessUpdate([
						{
							clientId: 71,
							clock: 1,
							state: JSON.stringify({
								user: {
									id: f.editor.user.id,
									name: "Eve\u202e<img src=x onerror=alert(1)>",
									color: "red; position: fixed; top: 0; left: 0; width: 100vw; height: 100vh",
									colorLight: "url(https://evil.example/x)",
									avatarUrl: "https://evil.example/a.png\") ; background: url(https://evil.example/y",
									secret: "extra",
								},
								marker: { anchor: 1, head: 2 },
							}),
						},
					]),
				),
			);
			await b.waitUntil(() => (stateOf(db, 71) ? true : undefined));
			const user = stateOf(db, 71).user;
			assert.equal(user.id, f.editor.user.id, "identity is kept");
			assert.equal(user.color, undefined);
			assert.equal(user.colorLight, undefined);
			assert.equal(user.avatarUrl, undefined);
			assert.equal(user.secret, undefined);
			assert.ok(!/[\u202e]/.test(user.name), "direction override removed");
			assert.deepEqual(stateOf(db, 71).marker, { anchor: 1, head: 2 }, "the rest of the state is relayed as sent");
			assert.equal(a.all("doc-error").length, 0, "cleaning is silent, not an error");

			// A late subscriber receives the cleaned state too.
			const c = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			try {
				const dc = await c.openDoc(docId);
				await c.waitUntil(() => (stateOf(dc, 71) ? true : undefined));
				assert.equal(stateOf(dc, 71).user.color, undefined);
			} finally {
				await c.close();
			}
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("guests are identified by their guest id", async () => {
		const docId = "guest-doc";
		const [guest, watcher] = [await WsClient.open(ts.srv.wsUrl, f.guest.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId)];
		try {
			await guest.openDoc(docId);
			const dw = await watcher.openDoc(docId);
			const send = (clientId: number, id: string): void =>
				guest.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId, clock: 1, state: JSON.stringify({ user: { id, name: "Guest" } }) }])));
			send(61, f.guest.user.id);
			await watcher.waitUntil(() => (stateOf(dw, 61) ? true : undefined));
			assert.match(stateOf(dw, 61).user.id, /^guest:/);
			send(62, f.owner.user.id);
			assert.equal((await guest.waitForControl("doc-error")).code, "forbidden");
			send(63, "guest:11111111-2222-3333-4444-555555555555");
			assert.equal((await guest.waitForControl("doc-error")).code, "forbidden");
			await settle(150);
			assert.equal(stateOf(dw, 62), undefined);
			assert.equal(stateOf(dw, 63), undefined);
		} finally {
			await Promise.all([guest.close(), watcher.close()]);
		}
	});
});

describe("awareness size", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	it("relays large presence (many dragged cards) up to 64 KiB and drops bigger states silently", async () => {
		const docId = "big-presence";
		const [a, b] = [await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId)];
		try {
			await a.openDoc(docId);
			const db = await b.openDoc(docId);
			const state = (bytes: number) => JSON.stringify({ user: { id: f.editor.user.id }, canvas: { selection: "n".repeat(bytes) } });
			const send = (clientId: number, clock: number, json: string) => a.sendRaw(frameAwareness(docId, awarenessUpdate([{ clientId, clock, state: json }])));

			send(90, 1, state(20_000)); // over the former 16 KiB cap
			await b.waitUntil(() => (stateOf(db, 90) ? true : undefined));
			send(91, 1, state(60_000));
			await b.waitUntil(() => (stateOf(db, 91) ? true : undefined));

			// Over the cap: no relay, no error, the connection stays open.
			send(92, 1, state(70_000));
			send(90, 2, state(70_000)); // an update of an existing client that grew too big is dropped, the old state stays
			await settle(400);
			assert.equal(stateOf(db, 92), undefined);
			assert.equal(stateOf(db, 90).canvas.selection.length, 20_000);
			assert.equal(a.all("doc-error").length, 0, "dropped silently: no doc-error");
			assert.equal(a.closed, null);
			assert.equal(b.closed, null);
			assert.ok(ts.logs.some((line) => line.includes("oversized awareness state") && line.includes('"level":"debug"')), "logged at debug level");
			// And the connection keeps working normally afterwards.
			send(90, 3, state(100));
			await b.waitUntil(() => (stateOf(db, 90)?.canvas?.selection?.length === 100 ? true : undefined));
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("a malformed awareness update is a doc-error, not a disconnect", async () => {
		const [a] = [await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId)];
		try {
			await a.openDoc("malformed-presence");
			a.sendRaw(frameAwareness("malformed-presence", awarenessUpdate([{ clientId: 1, clock: 1, state: "not json" }])));
			assert.equal((await a.waitForControl("doc-error")).code, "bad_request");
			assert.equal(a.closed, null);
		} finally {
			await a.close();
		}
	});
});
