// Version history of notes and canvases (docs/PROTOCOL.md §2.4). Restore is done by the client.
import { DOC_ID_RE } from "../../../shared/protocol.ts";
import type { App } from "../app.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import type { Router } from "../http/router.ts";
import { hasField, reqName } from "../http/validate.ts";
import { getVersionRow, listVersions, readVersionText, type VersionRow } from "../services/history.ts";
import { getUserById, toPublicUser } from "../services/users.ts";

export function versionJson(app: App, row: VersionRow): Record<string, unknown> {
	const out: Record<string, unknown> = { id: row.id, createdAt: row.created_at, size: row.size };
	if (row.by_user) {
		const user = getUserById(app.db, row.by_user);
		if (user) out.by = toPublicUser(user);
	}
	if (row.label !== null) out.label = row.label;
	return out;
}

function docIdOf(value: string): string {
	if (!DOC_ID_RE.test(value)) throw badRequest("invalid doc id");
	return value;
}

export function registerHistoryRoutes(router: Router, app: App): void {
	router.get("/api/projects/:id/history/:docId", (c) => {
		const { project } = c.requireProject(c.params.id, "viewer");
		const docId = docIdOf(c.params.docId);
		c.json(200, { versions: listVersions(app.db, project.id, docId, 500).map((row) => versionJson(app, row)) });
	});

	router.get("/api/projects/:id/history/:docId/:versionId", async (c) => {
		const { project } = c.requireProject(c.params.id, "viewer");
		const docId = docIdOf(c.params.docId);
		const row = getVersionRow(app.db, project.id, docId, c.params.versionId);
		if (!row) throw notFound("no such version");
		const text = await readVersionText(app.db, project.id, docId, row.id);
		if (text === null) throw new ApiError("server_error", "this version could not be read");
		if (row.kind === "md") {
			c.json(200, { id: row.id, createdAt: row.created_at, kind: "md", text });
			return;
		}
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			throw new ApiError("server_error", "this version could not be read");
		}
		c.json(200, { id: row.id, createdAt: row.created_at, kind: "canvas", data });
	});

	router.post("/api/projects/:id/history/:docId", async (c) => {
		const { project, auth } = c.requireProject(c.params.id, "editor");
		const docId = docIdOf(c.params.docId);
		const body = await c.readJson({ optional: true });
		const label = hasField(body, "label") ? reqName(body, "label", 80) : null;
		const doc = app.docs.get(project.id, docId);
		const version = await app.docs.snapshot(doc, { label, by: auth.user.id });
		if (!version) throw badRequest("this document has nothing to save yet");
		c.json(200, { version: versionJson(app, version) });
	});
}
