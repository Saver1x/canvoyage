// Direct invitations (to friends) and link invitations (docs/PROTOCOL.md §2.3).
import { newId } from "../../../shared/protocol.ts";
import type { Db } from "../db/db.ts";
import { randomCode } from "../util/crypto.ts";
import type { UserRow } from "./users.ts";

export type InviteRole = "editor" | "viewer";

export interface InvitationRow {
	id: string;
	project_id: string;
	from_id: string;
	to_id: string;
	role: InviteRole;
	created_at: number;
}

export function getInvitation(db: Db, id: string): InvitationRow | undefined {
	return db.get<InvitationRow>("SELECT * FROM invitations WHERE id = ?", id);
}

/** Create the invitation, or update the role of the one that already exists for this person. */
export function upsertInvitation(db: Db, projectId: string, fromId: string, toId: string, role: InviteRole, now: number): InvitationRow {
	return db.transaction(() => {
		const existing = db.get<InvitationRow>("SELECT * FROM invitations WHERE project_id = ? AND to_id = ?", projectId, toId);
		if (existing) {
			if (existing.role !== role) db.run("UPDATE invitations SET role = ? WHERE id = ?", role, existing.id);
			return getInvitation(db, existing.id) as InvitationRow;
		}
		const id = newId("i_");
		db.run("INSERT INTO invitations (id, project_id, from_id, to_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, projectId, fromId, toId, role, now);
		return getInvitation(db, id) as InvitationRow;
	});
}

export function deleteInvitation(db: Db, id: string): boolean {
	return db.run("DELETE FROM invitations WHERE id = ?", id).changes > 0;
}

export function countProjectInvitations(db: Db, projectId: string): number {
	return db.value<number>("SELECT COUNT(*) FROM invitations WHERE project_id = ?", projectId) ?? 0;
}

export function countIncomingInvitations(db: Db, userId: string): number {
	return db.value<number>("SELECT COUNT(*) FROM invitations WHERE to_id = ?", userId) ?? 0;
}

export interface InvitationView {
	row: InvitationRow;
	projectName: string;
	from: UserRow;
	to: UserRow;
}

type InvitationJoin = InvitationRow & { project_name: string };

function hydrate(db: Db, rows: InvitationJoin[]): InvitationView[] {
	const views: InvitationView[] = [];
	for (const row of rows) {
		const from = db.get<UserRow>("SELECT * FROM users WHERE id = ?", row.from_id);
		const to = db.get<UserRow>("SELECT * FROM users WHERE id = ?", row.to_id);
		if (from && to) views.push({ row, projectName: row.project_name, from, to });
	}
	return views;
}

export function listIncomingInvitations(db: Db, userId: string): InvitationView[] {
	return hydrate(
		db,
		db.all<InvitationJoin>(
			`SELECT i.*, p.name AS project_name FROM invitations i JOIN projects p ON p.id = i.project_id
			 WHERE i.to_id = ? AND p.deleted_at IS NULL ORDER BY i.created_at DESC, i.id`,
			userId,
		),
	);
}

export function listProjectInvitations(db: Db, projectId: string): InvitationView[] {
	return hydrate(
		db,
		db.all<InvitationJoin>(
			`SELECT i.*, p.name AS project_name FROM invitations i JOIN projects p ON p.id = i.project_id
			 WHERE i.project_id = ? ORDER BY i.created_at DESC, i.id`,
			projectId,
		),
	);
}

// ---------------------------------------------------------------------------------------------------------------
// Link invitations

export interface LinkRow {
	code: string;
	project_id: string;
	role: InviteRole;
	created_by: string;
	created_at: number;
	expires_at: number;
	max_uses: number;
	uses: number;
	guest_allowed: number;
}

export interface LinkJson {
	code: string;
	url: string;
	deepLink: string;
	role: InviteRole;
	expiresAt: number;
	maxUses: number;
	uses: number;
	guestAllowed: boolean;
}

export const LINK_CODE_RE = /^[A-Za-z0-9]{16}$/;

export function deepLinkFor(publicUrl: string, code: string): string {
	return `obsidian://canvoyage?op=join&server=${encodeURIComponent(publicUrl)}&code=${code}`;
}

export function toLinkJson(row: LinkRow, publicUrl: string): LinkJson {
	return {
		code: row.code,
		url: `${publicUrl}/join/${row.code}`,
		deepLink: deepLinkFor(publicUrl, row.code),
		role: row.role,
		expiresAt: row.expires_at,
		maxUses: row.max_uses,
		uses: row.uses,
		guestAllowed: row.guest_allowed === 1,
	};
}

export function createLink(
	db: Db,
	projectId: string,
	createdBy: string,
	options: { role: InviteRole; ttlMs: number; maxUses: number; guestAllowed: boolean },
	now: number,
): LinkRow {
	const code = randomCode(16);
	db.run(
		"INSERT INTO link_invites (code, project_id, role, created_by, created_at, expires_at, max_uses, guest_allowed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		code,
		projectId,
		options.role,
		createdBy,
		now,
		now + options.ttlMs,
		options.maxUses,
		options.guestAllowed ? 1 : 0,
	);
	return db.get<LinkRow>("SELECT * FROM link_invites WHERE code = ?", code) as LinkRow;
}

export function getLink(db: Db, code: string): LinkRow | undefined {
	return LINK_CODE_RE.test(code) ? db.get<LinkRow>("SELECT * FROM link_invites WHERE code = ?", code) : undefined;
}

export function listActiveLinks(db: Db, projectId: string, now: number): LinkRow[] {
	return db.all<LinkRow>(
		"SELECT * FROM link_invites WHERE project_id = ? AND expires_at > ? AND uses < max_uses ORDER BY created_at DESC, code",
		projectId,
		now,
	);
}

export function countActiveLinks(db: Db, projectId: string, now: number): number {
	return db.value<number>("SELECT COUNT(*) FROM link_invites WHERE project_id = ? AND expires_at > ? AND uses < max_uses", projectId, now) ?? 0;
}

export function revokeLink(db: Db, projectId: string, code: string): boolean {
	return db.run("DELETE FROM link_invites WHERE project_id = ? AND code = ?", projectId, code).changes > 0;
}

/** Take one use of a link. False when it expired or is used up (checked atomically in the statement). */
export function consumeLinkUse(db: Db, code: string, now: number): boolean {
	return db.run("UPDATE link_invites SET uses = uses + 1 WHERE code = ? AND uses < max_uses AND expires_at > ?", code, now).changes > 0;
}

export type LinkState = "ok" | "expired" | "used_up";

export function linkState(row: LinkRow, now: number): LinkState {
	if (row.expires_at <= now) return "expired";
	if (row.uses >= row.max_uses) return "used_up";
	return "ok";
}
