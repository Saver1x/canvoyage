// Shared test data: tiny valid files and a ready-made project with one user of every kind.
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { newId } from "../../../shared/protocol.ts";
import { Session, type Api, type ApiResult } from "./api.ts";
import type { TestServer } from "./server.ts";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A file that passes the PNG signature check; `seed` makes it unique. */
export function pngBytes(seed: string, extra = 32): Buffer {
	return Buffer.concat([PNG_SIGNATURE, Buffer.from(`IHDR-${seed}-`), Buffer.alloc(extra, seed.length % 251)]);
}

export function jpegBytes(seed: string): Buffer {
	return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`JFIF-${seed}`), Buffer.alloc(40, 7)]);
}

export function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export async function putBlob(session: Session | null, api: Api, projectId: string, bytes: Uint8Array, name = "image.png", hash = sha256(bytes), token?: string): Promise<ApiResult> {
	return api.call("PUT", `/api/projects/${projectId}/blobs/${hash}`, {
		token: session?.token ?? token ?? null,
		raw: bytes,
		headers: { "X-CT-Name": encodeURIComponent(name), "Content-Type": "application/octet-stream" },
	});
}

/** Add a file entry to the project's index document on the server side, the way a client would have synced it. */
export function addIndexEntry(ts: TestServer, projectId: string, entry: { path: string; kind: "canvas" | "md" | "blob"; hash?: string; size?: number; mime?: string; del?: number; id?: string; mtime?: number }): string {
	const id = entry.id ?? newId("f_");
	ts.srv.app.docs.transact(projectId, "index", (ydoc) => {
		const files = ydoc.getMap<Y.Map<unknown>>("files");
		const meta = ydoc.getMap<unknown>("meta");
		if (!meta.has("v")) meta.set("v", 1);
		const file = new Y.Map<unknown>();
		file.set("path", entry.path);
		file.set("kind", entry.kind);
		if (entry.hash) file.set("hash", entry.hash);
		if (entry.size !== undefined) file.set("size", entry.size);
		if (entry.mime) file.set("mime", entry.mime);
		file.set("mtime", entry.mtime ?? Date.now());
		file.set("by", "dev:test");
		if (entry.del !== undefined) file.set("del", entry.del);
		files.set(id, file);
	});
	return id;
}

/** Put text into a note document on the server side. */
export function setNoteText(ts: TestServer, projectId: string, docId: string, text: string): void {
	ts.srv.app.docs.transact(projectId, docId, (ydoc) => {
		const ytext = ydoc.getText("contents");
		ytext.delete(0, ytext.length);
		ytext.insert(0, text);
	});
}

export interface ProjectFixture {
	projectId: string;
	owner: Session;
	editor: Session;
	viewer: Session;
	/** A guest with the editor role, bound to this project. */
	guest: Session;
	guestToken: string;
	stranger: Session;
	/** A guest of a different project. */
	foreignGuest: Session;
	friend: Session;
	/** Ids prepared for the endpoint matrix. */
	invitationId: string;
	linkCode: string;
	blobHash: string;
	docId: string;
	versionId: string;
}

let counter = 0;

/** A project with an owner, editor, viewer, editor-guest, stranger, foreign guest and a friend of the owner. */
export async function makeProject(ts: TestServer): Promise<ProjectFixture> {
	const n = ++counter;
	const [owner, editor, viewer, stranger, friend] = [
		await ts.login(`own${n}`),
		await ts.login(`edi${n}`),
		await ts.login(`vie${n}`),
		await ts.login(`str${n}`),
		await ts.login(`fri${n}`),
	];
	const projectId = await owner.createProject(`Project ${n}`);
	await owner.addMember(projectId, editor, "editor");
	await owner.addMember(projectId, viewer, "viewer");
	await owner.befriend(friend);

	const guestLink = await owner.post(`/api/projects/${projectId}/links`, { role: "editor", guestAllowed: true, maxUses: 50 });
	const guestLogin = await ts.api.post("/api/auth/guest", { code: guestLink.json.link.code, name: `Guest ${n}` });
	const guest = sessionFrom(ts, guestLogin);

	const otherOwner = await ts.login(`oth${n}`);
	const otherProject = await otherOwner.createProject("Other");
	const otherLink = await otherOwner.post(`/api/projects/${otherProject}/links`, { role: "editor", guestAllowed: true });
	const foreignLogin = await ts.api.post("/api/auth/guest", { code: otherLink.json.link.code, name: "Foreign" });
	const foreignGuest = sessionFrom(ts, foreignLogin);

	const invitation = await owner.post(`/api/projects/${projectId}/invitations`, { login: friend.user.login, role: "viewer" });
	const link = await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" });
	const png = pngBytes(`fixture-${n}`);
	const blobHash = sha256(png);
	const upload = await putBlob(owner, ts.api, projectId, png);
	if (upload.status !== 201) throw new Error(`fixture upload failed: ${upload.status} ${upload.text}`);

	const docId = addIndexEntry(ts, projectId, { path: "notes/a.md", kind: "md" });
	setNoteText(ts, projectId, docId, "hello history");
	const version = await ts.srv.app.docs.snapshot(ts.srv.app.docs.get(projectId, docId), { label: "first", by: owner.user.id });
	if (!version) throw new Error("fixture snapshot failed");

	return {
		projectId,
		owner,
		editor,
		viewer,
		guest,
		guestToken: guest.token,
		stranger,
		foreignGuest,
		friend,
		invitationId: invitation.json.invitation.id,
		linkCode: link.json.link.code,
		blobHash,
		docId,
		versionId: version.id,
	};
}

function sessionFrom(ts: TestServer, login: ApiResult): Session {
	if (login.status !== 200) throw new Error(`guest login failed: ${login.status} ${login.text}`);
	return new Session(ts.api, login.json.token, login.json.user);
}
