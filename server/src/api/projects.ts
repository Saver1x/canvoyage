// Projects, members, roles, leaving, deleting and handing over ownership (docs/PROTOCOL.md §2.3).
import type { App } from "../app.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import type { Router } from "../http/router.ts";
import { reqName, reqRole } from "../http/validate.ts";
import { writeAudit } from "../services/audit.ts";
import { listActiveLinks, listProjectInvitations, toLinkJson } from "../services/invitations.ts";
import { invitationJson } from "./invitations.ts";
import {
	countOwnedProjects,
	createProject,
	getMemberRole,
	listMembers,
	listProjectsFor,
	projectBytes,
	removeMember,
	renameProject,
	setMemberRole,
	softDeleteProject,
	toProjectJson,
	transferOwnership,
} from "../services/projects.ts";
import { getUserById, getUserByLogin, toPublicUser, type UserRow } from "../services/users.ts";
import { normalizeLookupLogin } from "../util/text.ts";

function memberTarget(app: App, projectId: string, rawLogin: unknown): { user: UserRow; role: string } {
	const login = normalizeLookupLogin(rawLogin);
	if (!login) throw badRequest("login is not valid");
	const user = getUserByLogin(app.db, login);
	const role = user ? getMemberRole(app.db, projectId, user.id) : null;
	if (!user || !role) throw notFound("no such member");
	return { user, role };
}

export function registerProjectRoutes(router: Router, app: App): void {
	router.post("/api/projects", async (c) => {
		const auth = c.requireAccount();
		const body = await c.readJson();
		const name = reqName(body, "name", 80);
		if (app.diskLow) throw new ApiError("quota_exceeded", "the server is low on disk space, so it cannot create projects right now");
		if (countOwnedProjects(app.db, auth.user.id) >= app.tuning.maxProjectsPerUser) throw conflict("you own too many projects");
		const project = createProject(app.db, auth.user.id, name, app.clock.now());
		writeAudit(app.db, app.clock.now(), auth.user.id, "project.create", { projectId: project.id });
		c.json(200, { project: toProjectJson(project) });
	});

	router.get("/api/projects", (c) => {
		const auth = c.requireUser();
		const projects = listProjectsFor(app.db, auth.user.id)
			.filter((entry) => auth.guestProject === null || entry.project.id === auth.guestProject)
			.map((entry) => {
				const owner = getUserById(app.db, entry.project.owner_id);
				return {
					id: entry.project.id,
					name: entry.project.name,
					role: entry.role,
					owner: owner ? toPublicUser(owner) : null,
					memberCount: entry.memberCount,
					online: app.hub.onlineCount(entry.project.id),
					bytes: projectBytes(app.db, entry.project.id),
					createdAt: entry.project.created_at,
					updatedAt: entry.project.updated_at,
				};
			});
		c.json(200, { projects });
	});

	router.get("/api/projects/:id", (c) => {
		const { project, role } = c.requireProject(c.params.id, "viewer");
		const online = app.hub.onlineUserIds(project.id);
		const body: Record<string, unknown> = {
			project: toProjectJson(project),
			role,
			members: listMembers(app.db, project.id).map((m) => ({
				user: toPublicUser(m.user),
				role: m.role,
				online: online.has(m.user.id),
				joinedAt: m.joinedAt,
			})),
		};
		if (role === "owner") {
			body.invitations = listProjectInvitations(app.db, project.id).map(invitationJson);
			body.links = listActiveLinks(app.db, project.id, app.clock.now()).map((link) => toLinkJson(link, app.publicUrl()));
		}
		c.json(200, body);
	});

	router.patch("/api/projects/:id", async (c) => {
		const { project } = c.requireProject(c.params.id, "owner");
		const body = await c.readJson();
		const name = reqName(body, "name", 80);
		renameProject(app.db, project.id, name, app.clock.now());
		writeAudit(app.db, app.clock.now(), c.requireUser().user.id, "project.rename", { projectId: project.id });
		c.noContent();
	});

	router.delete("/api/projects/:id", (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		softDeleteProject(app.db, project.id, app.clock.now());
		writeAudit(app.db, app.clock.now(), auth.user.id, "project.delete", { projectId: project.id });
		app.hub.projectDeleted(project.id);
		c.noContent();
	});

	router.post("/api/projects/:id/leave", (c) => {
		const { project, role, auth } = c.requireProject(c.params.id, "viewer");
		if (role === "owner") throw forbidden("the owner cannot leave; transfer the project or delete it");
		removeMember(app.db, project.id, auth.user.id);
		writeAudit(app.db, app.clock.now(), auth.user.id, "member.leave", { projectId: project.id });
		app.hub.kick(project.id, auth.user.id);
		c.noContent();
	});

	router.patch("/api/projects/:id/members/:login", async (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		const body = await c.readJson();
		const role = reqRole(body, "role", ["editor", "viewer"]);
		const target = memberTarget(app, project.id, c.params.login);
		if (target.role === "owner") throw badRequest("the owner's role cannot be changed; transfer the project instead");
		if (!setMemberRole(app.db, project.id, target.user.id, role as "editor" | "viewer")) throw notFound("no such member");
		writeAudit(app.db, app.clock.now(), auth.user.id, "member.role", { projectId: project.id, target: target.user.id, detail: { role } });
		app.hub.setRole(project.id, target.user.id, role);
		c.noContent();
	});

	router.delete("/api/projects/:id/members/:login", (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		const target = memberTarget(app, project.id, c.params.login);
		if (target.role === "owner") throw badRequest("the owner cannot be removed");
		removeMember(app.db, project.id, target.user.id);
		writeAudit(app.db, app.clock.now(), auth.user.id, "member.kick", { projectId: project.id, target: target.user.id });
		app.hub.kick(project.id, target.user.id);
		c.noContent();
	});

	router.post("/api/projects/:id/transfer", async (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		const body = await c.readJson();
		const target = memberTarget(app, project.id, body.login);
		if (target.user.id === auth.user.id) throw badRequest("you already own this project");
		if (target.user.kind === "guest") throw badRequest("ownership cannot be given to a guest");
		if (countOwnedProjects(app.db, target.user.id) >= app.tuning.maxProjectsPerUser) throw conflict("that user owns too many projects");
		transferOwnership(app.db, project.id, auth.user.id, target.user.id, app.clock.now());
		writeAudit(app.db, app.clock.now(), auth.user.id, "project.transfer", { projectId: project.id, target: target.user.id });
		app.hub.setRole(project.id, auth.user.id, "editor");
		app.hub.setRole(project.id, target.user.id, "owner");
		c.noContent();
	});
}
