// Link invitations (docs/PROTOCOL.md §2.3) and the public join page.
import type { App } from "../app.ts";
import { ApiError, conflict, notFound } from "../errors.ts";
import { joinPageHtml } from "../http/pages.ts";
import { newNonce, sendHtml } from "../http/respond.ts";
import type { Router } from "../http/router.ts";
import { optBool, optInt, reqRole } from "../http/validate.ts";
import { writeAudit } from "../services/audit.ts";
import {
	consumeLinkUse,
	countActiveLinks,
	createLink,
	deepLinkFor,
	getLink,
	linkState,
	revokeLink,
	toLinkJson,
	type LinkRow,
} from "../services/invitations.ts";
import { addMember, countMembers, getLiveProject, getMemberRole, toProjectJson, type ProjectRow } from "../services/projects.ts";
import { getUserById } from "../services/users.ts";

const HOUR_MS = 3_600_000;

/** The project of a usable link; 404 for unknown links and deleted projects, 410 for expired or used-up ones. */
function usableLink(app: App, code: string): { link: LinkRow; project: ProjectRow } {
	const link = getLink(app.db, code);
	const project = link ? getLiveProject(app.db, link.project_id) : undefined;
	if (!link || !project) throw notFound("invitation not found");
	const state = linkState(link, app.clock.now());
	if (state === "expired") throw new ApiError("expired", "this invitation has expired");
	if (state === "used_up") throw new ApiError("expired", "this invitation has been used up");
	return { link, project };
}

export function registerLinkRoutes(router: Router, app: App): void {
	router.post("/api/projects/:id/links", async (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		const body = await c.readJson();
		const role = reqRole(body, "role", ["editor", "viewer"]) as "editor" | "viewer";
		const ttlHours = optInt(body, "ttlHours", 1, 168) ?? 168;
		const maxUses = optInt(body, "maxUses", 1, 100) ?? 10;
		const guestAllowed = optBool(body, "guestAllowed") ?? false;
		const now = app.clock.now();
		if (countActiveLinks(app.db, project.id, now) >= app.tuning.maxLinksPerProject) throw conflict("too many active invitation links; revoke one first");
		const row = createLink(app.db, project.id, auth.user.id, { role, ttlMs: ttlHours * HOUR_MS, maxUses, guestAllowed }, now);
		writeAudit(app.db, now, auth.user.id, "link.create", { projectId: project.id, detail: { role, ttlHours, maxUses, guestAllowed } });
		c.json(200, { link: toLinkJson(row, app.publicUrl()) });
	});

	router.delete("/api/projects/:id/links/:code", (c) => {
		const { project, auth } = c.requireProject(c.params.id, "owner");
		if (!revokeLink(app.db, project.id, c.params.code)) throw notFound("no such invitation link");
		writeAudit(app.db, app.clock.now(), auth.user.id, "link.revoke", { projectId: project.id });
		c.noContent();
	});

	router.get("/api/links/:code", (c) => {
		const { link, project } = usableLink(app, c.params.code);
		const owner = getUserById(app.db, project.owner_id);
		c.json(200, {
			projectName: project.name,
			ownerLogin: owner?.login ?? "",
			role: link.role,
			guestAllowed: link.guest_allowed === 1,
			expiresAt: link.expires_at,
		});
	});

	router.post("/api/links/:code/accept", (c) => {
		const auth = c.requireAccount();
		const now = app.clock.now();
		const { link, project } = usableLink(app, c.params.code);
		const role = app.db.transaction(() => {
			const current = getMemberRole(app.db, project.id, auth.user.id);
			if (current) return current; // joining again changes nothing and costs no use
			if (countMembers(app.db, project.id) >= app.cfg.maxMembers) throw conflict("this project has reached its member limit");
			if (!consumeLinkUse(app.db, link.code, now)) throw new ApiError("expired", "this invitation has been used up");
			addMember(app.db, project.id, auth.user.id, link.role, now);
			return link.role;
		});
		writeAudit(app.db, now, auth.user.id, "member.join", { projectId: project.id, detail: { via: "link" } });
		c.json(200, { project: toProjectJson(project), role });
	});

	router.get("/join/:code", (c) => {
		const nonce = newNonce();
		const link = getLink(app.db, c.params.code);
		const project = link ? getLiveProject(app.db, link.project_id) : undefined;
		if (!link || !project) {
			sendHtml(c.res, 404, joinPageHtml(nonce, { state: "invalid" }), nonce);
			return;
		}
		const state = linkState(link, app.clock.now());
		if (state !== "ok") {
			sendHtml(c.res, 410, joinPageHtml(nonce, { state }), nonce);
			return;
		}
		const owner = getUserById(app.db, project.owner_id);
		sendHtml(
			c.res,
			200,
			joinPageHtml(nonce, {
				state: "ok",
				projectName: project.name,
				ownerLogin: owner?.login ?? "",
				role: link.role,
				deepLink: deepLinkFor(app.publicUrl(), link.code),
				pageUrl: `${app.publicUrl()}/join/${link.code}`,
			}),
			nonce,
		);
	});
}
