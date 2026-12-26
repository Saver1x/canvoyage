// Login flows (docs/PROTOCOL.md §2.1): GitHub device flow proxy, dev login, guest login, logout-all.
import type { App } from "../app.ts";
import { GithubError } from "../auth/github.ts";
import { PRIVATE_SERVER_MESSAGE, issueToken } from "../auth/session.ts";
import { isLoginAllowed } from "../config.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import type { Router } from "../http/router.ts";
import { hasField, optBool, optString, reqName, reqString } from "../http/validate.ts";
import { writeAudit } from "../services/audit.ts";
import { consumeLinkUse, getLink, linkState } from "../services/invitations.ts";
import { addMember, countMembers, getLiveProject, toProjectJson } from "../services/projects.ts";
import { replaceGithubMutuals } from "../services/friends.ts";
import { bumpTokenVersion, createGuest, getUserById, isBanned, toPublicUser, upsertDevUser, upsertGithubUser } from "../services/users.ts";
import { cleanText, isHexColor, normalizeLookupLogin } from "../util/text.ts";

const GUEST_MAX_LIFETIME_MS = 7 * 24 * 3600 * 1000;

function githubFailure(err: unknown): ApiError {
	if (err instanceof GithubError) {
		return new ApiError("server_error", err.kind === "config" ? "GitHub login is not configured correctly on this server" : "GitHub is not reachable right now, try again later");
	}
	return new ApiError("server_error", "login failed");
}

export function registerAuthRoutes(router: Router, app: App): void {
	router.post(
		"/api/auth/device/start",
		async (c) => {
			if (!app.github.enabled) throw new ApiError("github_disabled", "GitHub login is not configured on this server");
			let start;
			try {
				start = await app.github.deviceStart();
			} catch (err) {
				throw githubFailure(err);
			}
			app.devices.add(start.deviceCode, start.expiresIn);
			c.json(200, start);
		},
		{ limiter: "auth" },
	);

	router.post(
		"/api/auth/device/poll",
		async (c) => {
			if (!app.github.enabled) throw new ApiError("github_disabled", "GitHub login is not configured on this server");
			const body = await c.readJson();
			const deviceCode = reqString(body, "deviceCode", 200);
			if (!app.devices.has(deviceCode)) {
				c.json(200, { status: "expired" });
				return;
			}
			let result;
			try {
				result = await app.github.devicePoll(deviceCode);
			} catch (err) {
				throw githubFailure(err);
			}
			if (result.status !== "ok") {
				if (result.status === "expired" || result.status === "denied") app.devices.forget(deviceCode);
				c.json(200, { status: result.status });
				return;
			}
			const accessToken = result.accessToken;
			let ghUser;
			try {
				ghUser = await app.github.fetchUser(accessToken);
			} catch (err) {
				throw githubFailure(err);
			}
			app.devices.forget(deviceCode);
			const now = app.clock.now();
			if (!isLoginAllowed(app.cfg, ghUser.login)) {
				// Nothing is created for somebody who is not on the list; the audit log keeps the attempt.
				writeAudit(app.db, now, null, "login.denied", { detail: { method: "github", login: String(ghUser.login).slice(0, 40) } });
				throw forbidden(PRIVATE_SERVER_MESSAGE);
			}
			const user = upsertGithubUser(app.db, ghUser, now);
			if (isBanned(app.db, user.id)) throw new ApiError("banned", "this account is banned");
			writeAudit(app.db, now, user.id, "login", { detail: { method: "github" } });
			c.json(200, { status: "ok", token: issueToken(app, user), user: toPublicUser(user) });
			// After the answer: read the public follow lists once to prepare friend suggestions. The GitHub token lives
			// only inside this closure and is dropped when the task ends.
			app.background.run("github-mutuals", async () => {
				try {
					const logins = await app.github.fetchMutualLogins(accessToken, 5);
					replaceGithubMutuals(app.db, user.id, logins);
				} catch {
					/* suggestions are optional */
				}
			});
		},
		{ limiter: "authPoll" },
	);

	router.post(
		"/api/auth/dev",
		async (c) => {
			if (!app.cfg.devLogin) throw notFound();
			const body = await c.readJson();
			const login = normalizeLookupLogin(body.login);
			if (!login || !/^[a-z0-9][a-z0-9_-]{0,38}$/.test(login) || login.startsWith("guest-")) throw badRequest("login must be 1-39 letters, digits, '-' or '_'");
			const nameText = optString(body, "name", 80);
			const name = nameText === undefined ? null : cleanText(nameText, 80);
			if (nameText !== undefined && name === null) throw badRequest("name must be plain text");
			const now = app.clock.now();
			const user = upsertDevUser(app.db, login, name, now);
			if (isBanned(app.db, user.id)) throw new ApiError("banned", "this account is banned");
			writeAudit(app.db, now, user.id, "login", { detail: { method: "dev" } });
			c.json(200, { token: issueToken(app, user), user: toPublicUser(user) });
		},
		{ limiter: "auth" },
	);

	router.post(
		"/api/auth/guest",
		async (c) => {
			const body = await c.readJson();
			const code = reqString(body, "code", 64);
			const name = reqName(body, "name", 40);
			const now = app.clock.now();
			const link = getLink(app.db, code);
			if (!link) throw notFound("invitation not found");
			const project = getLiveProject(app.db, link.project_id);
			if (!project) throw notFound("invitation not found");
			const state = linkState(link, now);
			if (state !== "ok") throw new ApiError("expired", state === "expired" ? "this invitation has expired" : "this invitation has been used up");
			if (link.guest_allowed !== 1) throw forbidden("this invitation does not allow guests");
			const expiresAt = Math.min(link.expires_at, now + GUEST_MAX_LIFETIME_MS);
			const guest = app.db.transaction(() => {
				if (countMembers(app.db, project.id) >= app.cfg.maxMembers) throw conflict("this project has reached its member limit");
				if (!consumeLinkUse(app.db, link.code, now)) throw new ApiError("expired", "this invitation has been used up");
				const row = createGuest(app.db, name, expiresAt, now);
				addMember(app.db, project.id, row.id, link.role, now);
				return row;
			});
			writeAudit(app.db, now, guest.id, "login.guest", { projectId: project.id, detail: { role: link.role } });
			c.json(200, {
				token: issueToken(app, guest, { guestProject: project.id, expiresAtMs: expiresAt }),
				user: toPublicUser(guest),
				project: toProjectJson(project),
				role: link.role,
			});
		},
		{ limiter: "auth" },
	);

	router.post("/api/auth/logout-all", (c) => {
		const auth = c.requireUser();
		bumpTokenVersion(app.db, auth.user.id);
		writeAudit(app.db, app.clock.now(), auth.user.id, "logout_all");
		app.hub.revoke(auth.user.id);
		c.noContent();
	});

	router.get("/api/me", (c) => {
		const auth = c.requireUser();
		const row = getUserById(app.db, auth.user.id) ?? auth.user;
		c.json(200, { user: toPublicUser(row), settings: { listed: row.listed === 1 } });
	});

	router.patch("/api/me", async (c) => {
		const auth = c.requireUser();
		const body = await c.readJson();
		const changes: { name?: string; color?: string; listed?: boolean } = {};
		if (hasField(body, "name")) changes.name = reqName(body, "name", 80);
		if (hasField(body, "color")) {
			if (!isHexColor(body.color)) throw badRequest("color must look like #rrggbb");
			changes.color = body.color.toLowerCase();
		}
		const listed = optBool(body, "listed");
		if (listed !== undefined) {
			if (listed && auth.user.kind === "guest") throw forbidden("guests cannot be listed in the catalog");
			changes.listed = listed;
		}
		app.db.transaction(() => {
			if (changes.name !== undefined) app.db.run("UPDATE users SET name = ?, name_custom = 1 WHERE id = ?", changes.name, auth.user.id);
			if (changes.color !== undefined) app.db.run("UPDATE users SET color = ? WHERE id = ?", changes.color, auth.user.id);
			if (changes.listed !== undefined) app.db.run("UPDATE users SET listed = ? WHERE id = ?", changes.listed, auth.user.id);
		});
		app.hub.userChanged(auth.user.id);
		const row = getUserById(app.db, auth.user.id) ?? auth.user;
		c.json(200, { user: toPublicUser(row), settings: { listed: row.listed === 1 } });
	});
}
