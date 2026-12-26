// Direct invitations to friends (docs/PROTOCOL.md §2.3).
import type { App } from "../app.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import type { Router } from "../http/router.ts";
import { reqRole } from "../http/validate.ts";
import { writeAudit } from "../services/audit.ts";
import { areFriends, hasBlocked } from "../services/friends.ts";
import {
	countIncomingInvitations,
	countProjectInvitations,
	deleteInvitation,
	getInvitation,
	listIncomingInvitations,
	upsertInvitation,
	type InvitationView,
} from "../services/invitations.ts";
import { addMember, countMembers, getLiveProject, getMemberRole, toProjectJson } from "../services/projects.ts";
import { getMemberAccountByLogin, getUserById, isBanned, toPublicUser } from "../services/users.ts";
import { normalizeLookupLogin } from "../util/text.ts";

const MAX_INCOMING_INVITATIONS = 100;

export function invitationJson(view: InvitationView): Record<string, unknown> {
	return {
		id: view.row.id,
		project: { id: view.row.project_id, name: view.projectName },
		from: toPublicUser(view.from),
		to: toPublicUser(view.to),
		role: view.row.role,
		createdAt: view.row.created_at,
	};
}

export function registerInvitationRoutes(router: Router, app: App): void {
	router.post("/api/projects/:id/invitations", async (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		const body = await c.readJson();
		const login = normalizeLookupLogin(body.login);
		if (!login) throw badRequest("login is not valid");
		const role = reqRole(body, "role", ["editor", "viewer"]) as "editor" | "viewer";
		const target = getMemberAccountByLogin(app.db, login);
		if (!target || isBanned(app.db, target.id) || hasBlocked(app.db, target.id, auth.user.id)) throw notFound("no such user");
		if (target.id === auth.user.id) throw badRequest("you are already in this project");
		if (hasBlocked(app.db, auth.user.id, target.id)) throw conflict("you blocked this user; unblock them first");
		if (!areFriends(app.db, auth.user.id, target.id)) throw forbidden("only friends can be invited; send a friend request first");
		if (getMemberRole(app.db, project.id, target.id)) throw conflict("this user is already a member");
		const existing = app.db.value<number>("SELECT COUNT(*) FROM invitations WHERE project_id = ? AND to_id = ?", project.id, target.id) ?? 0;
		if (existing === 0) {
			if (countProjectInvitations(app.db, project.id) >= app.tuning.maxInvitationsPerProject) throw conflict("too many pending invitations");
			if (countIncomingInvitations(app.db, target.id) >= MAX_INCOMING_INVITATIONS) throw conflict("this user has too many pending invitations");
		}
		const now = app.clock.now();
		const row = upsertInvitation(app.db, project.id, auth.user.id, target.id, role, now);
		writeAudit(app.db, now, auth.user.id, "invite.create", { projectId: project.id, target: target.id, detail: { role } });
		c.json(200, {
			invitation: invitationJson({ row, projectName: project.name, from: auth.user, to: target }),
		});
	});

	router.delete("/api/projects/:id/invitations/:invId", (c) => {
		const { project } = c.requireProject(c.params.id, "owner");
		const invitation = getInvitation(app.db, c.params.invId);
		if (!invitation || invitation.project_id !== project.id) throw notFound("no such invitation");
		deleteInvitation(app.db, invitation.id);
		c.noContent();
	});

	router.get("/api/invitations", (c) => {
		const auth = c.requireAccount();
		c.json(200, {
			invitations: listIncomingInvitations(app.db, auth.user.id).map((view) => ({
				id: view.row.id,
				project: { id: view.row.project_id, name: view.projectName },
				from: toPublicUser(view.from),
				role: view.row.role,
				createdAt: view.row.created_at,
			})),
		});
	});

	router.post("/api/invitations/:id/accept", (c) => {
		const auth = c.requireAccount();
		const invitation = getInvitation(app.db, c.params.id);
		if (!invitation || invitation.to_id !== auth.user.id) throw notFound("no such invitation");
		const project = getLiveProject(app.db, invitation.project_id);
		if (!project) {
			deleteInvitation(app.db, invitation.id);
			throw notFound("no such invitation");
		}
		const now = app.clock.now();
		const role = app.db.transaction(() => {
			const current = getMemberRole(app.db, project.id, auth.user.id);
			if (!current) {
				if (countMembers(app.db, project.id) >= app.cfg.maxMembers) throw conflict("this project has reached its member limit");
				addMember(app.db, project.id, auth.user.id, invitation.role, now);
			}
			deleteInvitation(app.db, invitation.id);
			return current ?? invitation.role;
		});
		const inviter = getUserById(app.db, invitation.from_id);
		writeAudit(app.db, now, auth.user.id, "member.join", { projectId: project.id, detail: { via: "invitation", from: inviter?.id ?? null } });
		c.json(200, { project: toProjectJson(project), role });
	});

	router.post("/api/invitations/:id/decline", (c) => {
		const auth = c.requireAccount();
		const invitation = getInvitation(app.db, c.params.id);
		if (!invitation || invitation.to_id !== auth.user.id) throw notFound("no such invitation");
		deleteInvitation(app.db, invitation.id);
		c.noContent();
	});
}
