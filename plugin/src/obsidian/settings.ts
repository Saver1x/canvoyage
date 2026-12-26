import type { PublicUser, Role } from "../../../shared/protocol.ts";
import { DEFAULT_JOIN_FOLDER } from "../brand.ts";
import type { LanguageSetting } from "./lang.ts";

/** A vault folder that is linked to a shared project on a server. */
export interface ProjectLink {
	projectId: string;
	name: string;
	/** Vault folder ('' = vault root). */
	rootPath: string;
	serverUrl: string;
	joinedAt: number;
	/** Last role seen from the server (informational). */
	role?: Role;
	/** Set when the server said we were kicked or the project was deleted: sync is stopped, local files are kept. */
	revoked?: "kicked" | "deleted";
}

export interface PluginSettings {
	serverUrl: string;
	language: LanguageSetting;
	/** Empty = the account name. */
	displayName: string;
	/** Empty = automatic color from the account id. */
	color: string;
	showCursors: boolean;
	toasts: boolean;
	/** "live" patches open canvas views; "file" only syncs files (fallback if Obsidian internals change). */
	canvasMode: "live" | "file";
	defaultJoinFolder: string;
	debug: boolean;
	/** Look at GitHub once a day for a newer version and remind (never installs anything). */
	checkUpdates: boolean;
}

/** What the update reminder remembers between runs. */
export interface UpdateState {
	/** Time of the last look (ms), 0 = never. */
	checkedAt: number;
	/** Newest release version seen ("" = none). */
	latest: string;
	url: string;
	/** The version the person was already told about. */
	notified: string;
}

export interface PluginData {
	version: 1;
	settings: PluginSettings;
	projects: ProjectLink[];
	/** Last known account, shown while offline. The token itself is not stored here. */
	lastUser?: PublicUser;
	/** The server `lastUser` belongs to: another server's account is never shown for this one. */
	lastUserServer?: string;
	updates?: UpdateState;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	serverUrl: "",
	language: "auto",
	displayName: "",
	color: "",
	showCursors: true,
	toasts: true,
	canvasMode: "live",
	defaultJoinFolder: DEFAULT_JOIN_FOLDER,
	debug: false,
	checkUpdates: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Tolerant loader: unknown or damaged data falls back to defaults field by field. */
export function normalizeData(raw: unknown): PluginData {
	const data: PluginData = { version: 1, settings: { ...DEFAULT_SETTINGS }, projects: [] };
	if (!isRecord(raw)) return data;
	if (isRecord(raw.settings)) {
		const s = raw.settings;
		const out = data.settings;
		if (typeof s.serverUrl === "string") out.serverUrl = s.serverUrl.trim().replace(/\/+$/, "");
		if (s.language === "auto" || s.language === "ru" || s.language === "en") out.language = s.language;
		if (typeof s.displayName === "string") out.displayName = s.displayName.slice(0, 60);
		if (typeof s.color === "string" && /^#[0-9a-fA-F]{6}$/.test(s.color)) out.color = s.color;
		if (typeof s.showCursors === "boolean") out.showCursors = s.showCursors;
		if (typeof s.toasts === "boolean") out.toasts = s.toasts;
		if (s.canvasMode === "live" || s.canvasMode === "file") out.canvasMode = s.canvasMode;
		if (typeof s.defaultJoinFolder === "string") out.defaultJoinFolder = s.defaultJoinFolder.replace(/^\/+|\/+$/g, "");
		if (typeof s.debug === "boolean") out.debug = s.debug;
			if (typeof s.checkUpdates === "boolean") out.checkUpdates = s.checkUpdates;
	}
	if (Array.isArray(raw.projects)) {
		for (const item of raw.projects) {
			if (!isRecord(item)) continue;
			if (typeof item.projectId !== "string" || typeof item.rootPath !== "string" || typeof item.serverUrl !== "string") continue;
			data.projects.push({
				projectId: item.projectId,
				name: typeof item.name === "string" ? item.name : item.projectId,
				rootPath: item.rootPath,
				serverUrl: item.serverUrl,
				joinedAt: typeof item.joinedAt === "number" ? item.joinedAt : Date.now(),
				role: item.role === "owner" || item.role === "editor" || item.role === "viewer" ? item.role : undefined,
				revoked: item.revoked === "kicked" || item.revoked === "deleted" ? item.revoked : undefined,
			});
		}
	}
	if (isRecord(raw.lastUser) && typeof raw.lastUser.id === "string" && typeof raw.lastUser.login === "string") {
		data.lastUser = raw.lastUser as unknown as PublicUser;
		if (typeof raw.lastUserServer === "string") data.lastUserServer = raw.lastUserServer;
	}
	if (isRecord(raw.updates)) {
		const u = raw.updates;
		data.updates = {
			checkedAt: typeof u.checkedAt === "number" && Number.isFinite(u.checkedAt) ? u.checkedAt : 0,
			latest: typeof u.latest === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(u.latest) ? u.latest : "",
			url: typeof u.url === "string" && u.url.startsWith("https://github.com/") ? u.url : "",
			notified: typeof u.notified === "string" ? u.notified.slice(0, 20) : "",
		};
	}
	return data;
}
