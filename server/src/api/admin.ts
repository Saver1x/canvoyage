// Operator interface (docs/PROTOCOL.md §2.6): separate bearer token, never mixed with user sessions.
import type { App } from "../app.ts";
import { badRequest, notFound } from "../errors.ts";
import { adminPageHtml } from "../http/pages.ts";
import { newNonce, sendHtml } from "../http/respond.ts";
import type { Router } from "../http/router.ts";
import { optBool, optString } from "../http/validate.ts";
import { listAudit, writeAudit } from "../services/audit.ts";
import { totalBlobBytes, totalDocBytes } from "../services/blobs.ts";
import { getProject, projectBytes, softDeleteProject } from "../services/projects.ts";
import { banInfo, bumpTokenVersion, getUserById, setBan } from "../services/users.ts";
import { fileSize } from "../util/fsutil.ts";
import { escapeLike } from "../util/text.ts";
import { SERVER_VERSION } from "../version.ts";

interface AdminUserRow {
	id: string;
	kind: string;
	login: string;
	name: string;
	created_at: number;
	last_login_at: number | null;
	projects: number;
}

interface AdminProjectRow {
	id: string;
	name: string;
	owner_login: string | null;
	members: number;
	created_at: number;
	updated_at: number;
	deleted_at: number | null;
}

export function registerAdminRoutes(router: Router, app: App): void {
	router.get("/admin", (c) => {
		const nonce = newNonce();
		sendHtml(c.res, 200, adminPageHtml(nonce), nonce);
	});

	router.get("/api/admin/stats", async (c) => {
		c.requireAdmin();
		const db = app.db;
		const dbBytes = (await fileSize(app.paths.dbFile)) + (await fileSize(`${app.paths.dbFile}-wal`));
		let free = 0;
		try {
			free = await app.freeDisk();
		} catch {
			free = 0;
		}
		c.json(200, {
			users: db.value<number>("SELECT COUNT(*) FROM users WHERE kind <> 'guest'") ?? 0,
			guests: db.value<number>("SELECT COUNT(*) FROM users WHERE kind = 'guest'") ?? 0,
			projects: db.value<number>("SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL") ?? 0,
			online: app.hub.onlineUserCount(),
			connections: app.hub.connectionCount,
			docsLoaded: app.docs.loadedCount,
			dbBytes,
			docBytes: totalDocBytes(db),
			blobBytes: totalBlobBytes(db),
			freeDiskBytes: free,
			uptimeSeconds: Math.floor((app.clock.now() - app.startedAt) / 1000),
			serverVersion: SERVER_VERSION,
		});
	});

	router.get("/api/admin/users", (c) => {
		c.requireAdmin();
		const q = (c.query.get("q") ?? "").trim().toLowerCase();
		const pattern = `%${escapeLike(q.slice(0, 64))}%`;
		const rows = app.db.all<AdminUserRow>(
			`SELECT u.id, u.kind, u.login, u.name, u.created_at, u.last_login_at,
			        (SELECT COUNT(*) FROM members m JOIN projects p ON p.id = m.project_id WHERE m.user_id = u.id AND p.deleted_at IS NULL) AS projects
			 FROM users u
			 WHERE ? = '' OR lower(u.login) LIKE ? ESCAPE '\\' OR lower(u.name) LIKE ? ESCAPE '\\' OR u.id = ?
			 ORDER BY u.kind = 'guest', u.login
			 LIMIT 100`,
			q,
			pattern,
			pattern,
			q,
		);
		c.json(200, {
			users: rows.map((row) => {
				const ban = banInfo(app.db, row.id);
				return {
					id: row.id,
					kind: row.kind,
					login: row.login,
					name: row.name,
					projects: row.projects,
					createdAt: row.created_at,
					lastLoginAt: row.last_login_at,
					banned: ban !== undefined,
					banReason: ban?.reason ?? null,
				};
			}),
		});
	});

	router.post("/api/admin/users/:id/ban", async (c) => {
		c.requireAdmin();
		const body = await c.readJson();
		const banned = optBool(body, "banned");
		if (banned === undefined) throw badRequest("banned must be true or false");
		const reason = optString(body, "reason", 200) ?? null;
		const user = getUserById(app.db, c.params.id);
		if (!user) throw notFound("no such user");
		const now = app.clock.now();
		setBan(app.db, user.id, banned, reason, "admin", now);
		// A ban also ends every session the person has: after an unban they sign in again, old tokens must not come back to life.
		if (banned) bumpTokenVersion(app.db, user.id);
		writeAudit(app.db, now, "admin", banned ? "ban" : "unban", { target: user.id, detail: reason ? { reason } : undefined });
		if (banned) app.hub.ban(user.id);
		c.noContent();
	});

	router.get("/api/admin/projects", (c) => {
		c.requireAdmin();
		const rows = app.db.all<AdminProjectRow>(
			`SELECT p.id, p.name, u.login AS owner_login, (SELECT COUNT(*) FROM members m WHERE m.project_id = p.id) AS members,
			        p.created_at, p.updated_at, p.deleted_at
			 FROM projects p LEFT JOIN users u ON u.id = p.owner_id
			 ORDER BY p.deleted_at IS NOT NULL, p.updated_at DESC
			 LIMIT 500`,
		);
		c.json(200, {
			projects: rows.map((row) => ({
				id: row.id,
				name: row.name,
				owner: row.owner_login,
				members: row.members,
				bytes: projectBytes(app.db, row.id),
				createdAt: row.created_at,
				updatedAt: row.updated_at,
				deletedAt: row.deleted_at,
			})),
		});
	});

	router.delete("/api/admin/projects/:id", (c) => {
		c.requireAdmin();
		const project = getProject(app.db, c.params.id);
		if (!project || project.deleted_at !== null) throw notFound("no such project");
		const now = app.clock.now();
		softDeleteProject(app.db, project.id, now);
		writeAudit(app.db, now, "admin", "project.delete", { projectId: project.id });
		app.hub.projectDeleted(project.id);
		c.noContent();
	});

	router.get("/api/admin/audit", (c) => {
		c.requireAdmin();
		const limit = Math.min(Math.max(Number(c.query.get("limit") ?? 100) || 100, 1), 1000);
		c.json(200, { entries: listAudit(app.db, limit) });
	});

	router.post("/api/admin/backup", async (c) => {
		c.requireAdmin();
		const result = await app.jobs.backupNow();
		c.json(200, { file: result.file, bytes: result.bytes });
	});
}
