// The client network layer (ApiClient + ProjectConnection) driving the REAL server in-process: api, websocket docs, awareness, roster, roles, guests.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Y from "yjs";
import { startServer } from "../../../server/src/index.ts";
import type { RunningServer } from "../../../server/src/index.ts";
import { createLogger } from "../../../server/src/log.ts";
import { ApiClient } from "../../src/core/net/api.ts";
import { fetchTransport } from "../../src/core/net/fetch-transport.ts";
import { createProjectConnection } from "../../src/core/net/connection.ts";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import { memoryLogger } from "../../src/core/log.ts";
import { sha256Hex } from "../../../shared/hash.ts";
import { createWsAdapter, waitFor, settle } from "../net/helpers.ts";

let server: RunningServer | null = null;
let dir = "";
const cleanups: Array<() => Promise<void>> = [];

async function boot(): Promise<RunningServer> {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-smoke-"));
	server = await startServer({
		port: 0,
		host: "127.0.0.1",
		dataDir: path.join(dir, "data"),
		devLogin: true,
		jobs: false,
		minFreeDiskBytes: 0,
		freeDisk: async () => 50 * 1024 ** 3,
		log: createLogger({ level: "warn", sink: () => {} }),
		tuning: { shutdownGraceMs: 500, rateAuthPerMin: 1e6, rateAuthPollPerMin: 1e6, rateApiPerMin: 1e6, rateBlobPutPerMin: 1e6, rateWsConnectPerMin: 1e6 },
	});
	return server;
}

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {});
	if (server) await server.close().catch(() => {});
	server = null;
	if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

interface Person {
	api: ApiClient;
	token: string;
	user: { id: string; login: string };
	unauthorized: number;
}

async function person(srv: RunningServer, login: string): Promise<Person> {
	const holder: Person = { api: undefined as never, token: "", user: { id: "", login }, unauthorized: 0 };
	holder.api = new ApiClient({ baseUrl: srv.url, transport: fetchTransport(), getToken: () => holder.token || null, onUnauthorized: () => holder.unauthorized++ });
	const result = await holder.api.devLogin(login);
	holder.token = result.token;
	holder.user = result.user;
	return holder;
}

function connect(srv: RunningServer, who: Person, projectId: string) {
	const adapter = createWsAdapter();
	const log = memoryLogger();
	const conn = createProjectConnection({
		baseUrl: srv.url,
		projectId,
		getToken: () => who.token || null,
		webSocketCtor: adapter.ctor,
		store: new MemoryDocStore(),
		storeKey: `smoke/${projectId}`,
		log,
		clientName: "smoke/1",
	});
	cleanups.push(() => conn.stop());
	conn.start();
	return { conn, log, adapter };
}

const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));

describe("real server smoke", () => {
	test("api: config, auth, friends, projects, invitations, links, history, blobs, export", async () => {
		const srv = await boot();
		const anon = new ApiClient({ baseUrl: srv.url, transport: fetchTransport(), getToken: () => null });
		const cfg = await anon.config();
		console.log("config", JSON.stringify(cfg));
		const alice = await person(srv, "alice");
		const bob = await person(srv, "bob");
		const carol = await person(srv, "carol");
		const me = await alice.api.me();
		console.log("me", JSON.stringify(me));
		const updated = await alice.api.updateMe({ name: "Alice A", listed: true });
		console.log("updateMe", JSON.stringify(updated));

		const project = await alice.api.createProject("Board");
		console.log("createProject", JSON.stringify(project));
		const list = await alice.api.listProjects();
		console.log("listProjects", JSON.stringify(list));
		await alice.api.renameProject(project.id, "Board 2");

		const req = await alice.api.requestFriend("bob");
		console.log("requestFriend", JSON.stringify(req));
		await bob.api.acceptFriend("alice");
		const friends = await alice.api.friends();
		console.log("friends", JSON.stringify(friends));
		console.log("lookup", JSON.stringify(await alice.api.lookupUser("bob")), JSON.stringify(await alice.api.lookupUser("nobody-here")));
		console.log("catalog", JSON.stringify(await alice.api.catalog("al")));
		console.log("suggestions", JSON.stringify(await alice.api.suggestions()));

		const invitation = await alice.api.inviteFriend(project.id, "bob", "editor");
		console.log("invitation", JSON.stringify(invitation));
		const incoming = await bob.api.myInvitations();
		console.log("myInvitations", JSON.stringify(incoming));
		const joined = await bob.api.acceptInvitation(incoming[0]!.id);
		console.log("acceptInvitation", JSON.stringify(joined));
		const details = await alice.api.getProject(project.id);
		console.log("getProject", JSON.stringify(details));

		const link = await alice.api.createLink(project.id, { role: "editor", ttlHours: 2, maxUses: 3, guestAllowed: true });
		console.log("createLink", JSON.stringify(link));
		console.log("linkInfo", JSON.stringify(await anon.linkInfo(link.code)), await anon.linkInfo("nonexistentcode00"));
		const accepted = await carol.api.acceptLink(link.code);
		console.log("acceptLink", JSON.stringify(accepted));
		const guest = await anon.guestLogin(link.code, "Guesty");
		console.log("guestLogin", JSON.stringify({ ...guest, token: "<t>" }));

		const hash = await sha256Hex(PNG);
		console.log("headBlob(before)", await alice.api.headBlob(project.id, hash));
		console.log("putBlob", JSON.stringify(await alice.api.putBlob(project.id, hash, "Фото 1.png", PNG)));
		console.log("putBlob again", JSON.stringify(await alice.api.putBlob(project.id, hash, "Фото 1.png", PNG)));
		console.log("headBlob(after)", await alice.api.headBlob(project.id, hash));
		const back = await bob.api.getBlob(project.id, hash);
		assert.deepEqual([...back], [...PNG]);
		await assert.rejects(alice.api.putBlob(project.id, "00".repeat(32), "x.png", PNG), (e: unknown) => (e as { code: string }).code === "invalid_hash");
		await assert.rejects(alice.api.putBlob(project.id, await sha256Hex(new Uint8Array([1, 2, 3])), "evil.exe", new Uint8Array([1, 2, 3])), (e: unknown) => { console.log("exe rejected:", (e as { code: string }).code); return true; });

		const exported = await alice.api.downloadExport(project.id);
		console.log("export bytes", exported.byteLength, String.fromCharCode(exported[0]!, exported[1]!));

		await bob.api.leaveProject(project.id);
		await alice.api.logoutAll();
		await assert.rejects(alice.api.me(), (e: unknown) => (e as { code: string }).code === "unauthorized");
		console.log("unauthorized callbacks:", alice.unauthorized);
	});

	test("ws: two clients, docs, awareness, roster, roles, kick, delete", async () => {
		const srv = await boot();
		const alice = await person(srv, "alice");
		const bob = await person(srv, "bob");
		const project = await alice.api.createProject("Live");
		await alice.api.requestFriend("bob");
		await bob.api.acceptFriend("alice");
		await alice.api.inviteFriend(project.id, "bob", "editor");
		const inv = await bob.api.myInvitations();
		await bob.api.acceptInvitation(inv[0]!.id);

		const a = connect(srv, alice, project.id);
		const b = connect(srv, bob, project.id);
		await waitFor(() => a.conn.status === "online" && b.conn.status === "online", `online (${a.conn.status}, ${b.conn.status}) ${a.log.entries.map((e) => e.text).join("|")}`);
		console.log("hello a:", a.conn.role, JSON.stringify(a.conn.self), JSON.stringify(a.conn.limits));
		const ia = a.conn.openDoc("index");
		const ib = b.conn.openDoc("index");
		const da = a.conn.openDoc("f_0123456789abcdef01234567");
		const db = b.conn.openDoc("f_0123456789abcdef01234567");
		assert.equal(await ia.whenServerSynced(), true);
		assert.equal(await ib.whenServerSynced(), true);
		assert.equal(await da.whenServerSynced(), true);
		assert.equal(await db.whenServerSynced(), true);
		da.ydoc.getText("contents").insert(0, "hello from alice");
		await waitFor(() => db.ydoc.getText("contents").toString() === "hello from alice", "bob got alice's text");
		db.ydoc.getText("contents").insert(0, ">> ");
		await waitFor(() => da.ydoc.getText("contents").toString() === ">> hello from alice", "alice got bob's text");

		da.awareness.setLocalStateField("user", { id: a.conn.self!.id, name: "Alice", color: "#ff0000" });
		db.awareness.setLocalStateField("user", { id: b.conn.self!.id, name: "Bob", color: "#00ff00" });
		await waitFor(() => (db.awareness.getStates().get(da.awareness.clientID) as { user?: unknown } | undefined)?.user !== undefined, "bob sees alice's user");
		await waitFor(() => (da.awareness.getStates().get(db.awareness.clientID) as { user?: unknown } | undefined)?.user !== undefined, "alice sees bob's user");
		console.log("roster:", JSON.stringify(a.conn.roster.map((u) => `${u.login}:${u.role}:${u.connections}`)));
		const snap = await alice.api.snapshot(project.id, "f_0123456789abcdef01234567", "manual one");
		console.log("snapshot", JSON.stringify(snap));
		console.log("history", JSON.stringify(await alice.api.history(project.id, "f_0123456789abcdef01234567")));
		console.log("historyVersion", JSON.stringify(await alice.api.historyVersion(project.id, "f_0123456789abcdef01234567", snap.id)));
		const exported = await alice.api.downloadExport(project.id);
		console.log("export", exported.byteLength, String.fromCharCode(exported[0]!, exported[1]!));

		// reconnect awareness check
		for (const socket of a.adapter.sockets) socket.inner.terminate();
		await waitFor(() => a.conn.status === "offline", "alice offline");
		await waitFor(() => !(db.awareness.getStates().has(da.awareness.clientID)), "bob drops alice");
		a.conn.reconnectNow();
		await waitFor(() => da.serverSynced, "alice synced again");
		await waitFor(() => (db.awareness.getStates().get(da.awareness.clientID) as { user?: unknown } | undefined)?.user !== undefined, "bob sees alice again");
		await waitFor(() => (da.awareness.getStates().get(db.awareness.clientID) as { user?: unknown } | undefined)?.user !== undefined, "alice sees bob again");
		console.log("reconnect + awareness OK; alice log:", a.log.entries.filter((e) => e.level !== "debug").map((e) => e.text).join(" | "));

		// role change
		const roles: string[] = [];
		b.conn.onRole((r) => roles.push(r));
		await alice.api.setMemberRole(project.id, "bob", "viewer");
		await waitFor(() => roles.includes("viewer"), "bob demoted");
		db.ydoc.getText("contents").insert(0, "blocked ");
		await settle(120);
		assert.ok(!da.ydoc.getText("contents").toString().includes("blocked"));
		await alice.api.setMemberRole(project.id, "bob", "editor");
		await waitFor(() => da.ydoc.getText("contents").toString().includes("blocked"), "bob's held-back edit delivered after promotion");
		console.log("bob doc errors:", b.log.entries.filter((e) => e.text.includes("rejected")).map((e) => e.text));

		// persisted state survives a server restart? (skip) kick:
		await alice.api.kickMember(project.id, "bob");
		await waitFor(() => b.conn.status === "kicked", `bob kicked (${b.conn.status})`);
		console.log("kicked:", b.conn.closeReason, b.conn.lastCloseCode);

		// delete
		await alice.api.deleteProject(project.id);
		await waitFor(() => a.conn.status === "deleted", `alice sees deletion (${a.conn.status})`);
		console.log("deleted:", a.conn.closeReason, a.conn.lastCloseCode);
	});

	test("ws: a guest and an expired/revoked session", async () => {
		const srv = await boot();
		const alice = await person(srv, "alice");
		const project = await alice.api.createProject("Guests");
		const link = await alice.api.createLink(project.id, { role: "viewer", ttlHours: 1, maxUses: 2, guestAllowed: true });
		const anon = new ApiClient({ baseUrl: srv.url, transport: fetchTransport(), getToken: () => null });
		const guest = await anon.guestLogin(link.code, "Guesty");
		const g: Person = { api: anon, token: guest.token, user: guest.user, unauthorized: 0 };
		const c = connect(srv, g, project.id);
		await waitFor(() => c.conn.status === "online", "guest online");
		console.log("guest role:", c.conn.role, JSON.stringify(c.conn.self));
		await alice.api.logoutAll();
		const d = connect(srv, alice, project.id);
		await waitFor(() => d.conn.status === "unauthorized", `revoked token rejected (${d.conn.status})`);
		console.log("revoked:", d.conn.closeReason, d.conn.lastCloseCode);
	});
});
