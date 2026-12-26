// Projects and their members (docs/PROTOCOL.md §2.3). Pure database functions; the API layer adds permissions,
// live notifications and the audit trail.
import { isRole, newId, type Role } from "../../../shared/protocol.ts";
import type { Db } from "../db/db.ts";
import type { UserRow } from "./users.ts";

export interface ProjectRow {
	id: string;
	name: string;
	owner_id: string;
	created_at: number;
	updated_at: number;
	deleted_at: number | null;
}

export interface ProjectJson {
	id: string;
	name: string;
	ownerId: string;
	createdAt: number;
	updatedAt: number;
}

export function toProjectJson(row: ProjectRow): ProjectJson {
	return { id: row.id, name: row.name, ownerId: row.owner_id, createdAt: row.created_at, updatedAt: row.updated_at };
}

export function getProject(db: Db, id: string): ProjectRow | undefined {
	return db.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", id);
}

/** A project that has not been deleted. */
export function getLiveProject(db: Db, id: string): ProjectRow | undefined {
	return db.get<ProjectRow>("SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL", id);
}

export function getMemberRole(db: Db, projectId: string, userId: string): Role | null {
	const row = db.get<{ role: string }>("SELECT role FROM members WHERE project_id = ? AND user_id = ?", projectId, userId);
	return row && isRole(row.role) ? row.role : null;
}

export function createProject(db: Db, ownerId: string, name: string, now: number): ProjectRow {
	const id = newId("p_");
	db.transaction(() => {
		db.run("INSERT INTO projects (id, name, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", id, name, ownerId, now, now);
		db.run("INSERT INTO members (project_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)", id, ownerId, now);
	});
	return getProject(db, id) as ProjectRow;
}

export function countOwnedProjects(db: Db, userId: string): number {
	return db.value<number>("SELECT COUNT(*) FROM projects WHERE owner_id = ? AND deleted_at IS NULL", userId) ?? 0;
}

export function renameProject(db: Db, id: string, name: string, now: number): void {
	db.run("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?", name, now, id);
}

export function touchProject(db: Db, id: string, now: number): void {
	db.run("UPDATE projects SET updated_at = ? WHERE id = ? AND updated_at < ?", now, id, now);
}

export function softDeleteProject(db: Db, id: string, now: number): void {
	db.run("UPDATE projects SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", now, now, id);
}

/** Remove a project and everything that belongs to it (members, documents, history, invitations, blob references). */
export function purgeProject(db: Db, id: string): void {
	db.run("DELETE FROM projects WHERE id = ?", id);
}

export function countMembers(db: Db, projectId: string): number {
	return db.value<number>("SELECT COUNT(*) FROM members WHERE project_id = ?", projectId) ?? 0;
}

/** Returns false when the user already was a member (the role is left untouched). */
export function addMember(db: Db, projectId: string, userId: string, role: Role, now: number): boolean {
	return db.run("INSERT OR IGNORE INTO members (project_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)", projectId, userId, role, now).changes > 0;
}

export function removeMember(db: Db, projectId: string, userId: string): boolean {
	return db.run("DELETE FROM members WHERE project_id = ? AND user_id = ? AND role <> 'owner'", projectId, userId).changes > 0;
}

export function setMemberRole(db: Db, projectId: string, userId: string, role: "editor" | "viewer"): boolean {
	return db.run("UPDATE members SET role = ? WHERE project_id = ? AND user_id = ? AND role <> 'owner'", role, projectId, userId).changes > 0;
}

export function transferOwnership(db: Db, projectId: string, fromId: string, toId: string, now: number): void {
	db.transaction(() => {
		db.run("UPDATE members SET role = 'editor' WHERE project_id = ? AND user_id = ?", projectId, fromId);
		db.run("UPDATE members SET role = 'owner' WHERE project_id = ? AND user_id = ?", projectId, toId);
		db.run("UPDATE projects SET owner_id = ?, updated_at = ? WHERE id = ?", toId, now, projectId);
	});
}

export interface MemberEntry {
	user: UserRow;
	role: Role;
	joinedAt: number;
}

type MemberJoin = UserRow & { member_role: string; member_joined_at: number };

export function listMembers(db: Db, projectId: string): MemberEntry[] {
	const rows = db.all<MemberJoin>(
		`SELECT u.*, m.role AS member_role, m.joined_at AS member_joined_at
		 FROM members m JOIN users u ON u.id = m.user_id
		 WHERE m.project_id = ?
		 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.login`,
		projectId,
	);
	return rows.map((row) => ({ user: row, role: row.member_role as Role, joinedAt: row.member_joined_at }));
}

export interface ProjectListEntry {
	project: ProjectRow;
	role: Role;
	memberCount: number;
}

export function listProjectsFor(db: Db, userId: string): ProjectListEntry[] {
	type Row = ProjectRow & { member_role: string; member_count: number };
	const rows = db.all<Row>(
		`SELECT p.*, m.role AS member_role, (SELECT COUNT(*) FROM members x WHERE x.project_id = p.id) AS member_count
		 FROM members m JOIN projects p ON p.id = m.project_id
		 WHERE m.user_id = ? AND p.deleted_at IS NULL
		 ORDER BY p.updated_at DESC, p.id`,
		userId,
	);
	return rows.map((row) => ({ project: row, role: row.member_role as Role, memberCount: row.member_count }));
}

/** Bytes a project occupies: attachments it references plus its stored document data. */
export function projectBytes(db: Db, projectId: string): number {
	return db.value<number>(
		`SELECT COALESCE((SELECT SUM(b.size) FROM project_blobs pb JOIN blobs b ON b.hash = pb.hash WHERE pb.project_id = ?), 0)
		      + COALESCE((SELECT SUM(LENGTH(data)) FROM doc_updates WHERE project_id = ?), 0)`,
		projectId,
		projectId,
	) ?? 0;
}

/** Ids of every live project (for background jobs). */
export function liveProjectIds(db: Db): string[] {
	return db.all<{ id: string }>("SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY id").map((row) => row.id);
}
