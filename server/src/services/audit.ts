// Audit log: who did what and when. Never content, tokens or invite codes.
import type { Db } from "../db/db.ts";

export interface AuditEntry {
	id: number;
	at: number;
	actor: string | null;
	action: string;
	target: string | null;
	projectId: string | null;
	detail: Record<string, unknown> | null;
}

interface AuditRow {
	id: number;
	at: number;
	actor: string | null;
	action: string;
	target: string | null;
	project_id: string | null;
	detail: string | null;
}

export function writeAudit(
	db: Db,
	now: number,
	actor: string | null,
	action: string,
	options: { target?: string; projectId?: string; detail?: Record<string, unknown> } = {},
): void {
	let detail: string | null = null;
	if (options.detail) {
		const text = JSON.stringify(options.detail);
		detail = text.length > 500 ? text.slice(0, 500) : text;
	}
	db.run(
		"INSERT INTO audit_log (at, actor, action, target, project_id, detail) VALUES (?, ?, ?, ?, ?, ?)",
		now,
		actor,
		action,
		options.target ?? null,
		options.projectId ?? null,
		detail,
	);
}

export function listAudit(db: Db, limit: number): AuditEntry[] {
	const rows = db.all<AuditRow>("SELECT id, at, actor, action, target, project_id, detail FROM audit_log ORDER BY id DESC LIMIT ?", limit);
	return rows.map((row) => {
		let detail: Record<string, unknown> | null = null;
		if (row.detail) {
			try {
				detail = JSON.parse(row.detail) as Record<string, unknown>;
			} catch {
				detail = null;
			}
		}
		return { id: row.id, at: row.at, actor: row.actor, action: row.action, target: row.target, projectId: row.project_id, detail };
	});
}

export function pruneAudit(db: Db, olderThan: number): number {
	return db.run("DELETE FROM audit_log WHERE at < ?", olderThan).changes;
}
