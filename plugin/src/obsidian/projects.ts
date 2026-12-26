import { Notice } from "obsidian";
import type { OnlineUser, Role } from "../../../shared/protocol.ts";
import { normalizeRootFolder, pathCollisionKey } from "../../../shared/files.ts";
import { createProjectConnection, type ManagedProjectConnection } from "../core/net/connection.ts";
import { createProjectSync } from "../core/sync/project-sync.ts";
import { systemClock } from "../core/clock.ts";
import type { ConnStatus, ProjectSync, SyncIssue, Unsub } from "../core/types.ts";
import type CanvoyagePlugin from "../main.ts";
import { tr } from "./lang.ts";
import type { ProjectLink } from "./settings.ts";

export interface ProjectRuntime {
	link: ProjectLink;
	conn: ManagedProjectConnection;
	sync: ProjectSync;
	/** Last role announced by the server. */
	role: Role | null;
	/** Subscribe to any change of connection, roster, role or sync state (for UI refresh). */
	onChange(callback: () => void): Unsub;
	dispose(): void;
}

function hostOf(url: string): string {
	try {
		return new URL(url).host.toLowerCase();
	} catch {
		return url.toLowerCase();
	}
}

/** Owns one connection and one sync engine per linked project and routes vault paths to them. */
export class ProjectManager {
	private plugin: CanvoyagePlugin;
	private runtimes = new Map<string, ProjectRuntime>();
	private listeners = new Set<() => void>();
	private lastIssueToast = 0;

	constructor(plugin: CanvoyagePlugin) {
		this.plugin = plugin;
	}

	onChange(callback: () => void): Unsub {
		this.listeners.add(callback);
		return () => this.listeners.delete(callback);
	}

	private emit(): void {
		for (const cb of [...this.listeners]) {
			try {
				cb();
			} catch (error) {
				console.error("[canvoyage] project listener failed", error);
			}
		}
	}

	links(): ProjectLink[] {
		return this.plugin.data.projects;
	}

	runtimes_(): ProjectRuntime[] {
		return [...this.runtimes.values()];
	}

	runtime(projectId: string): ProjectRuntime | null {
		return this.runtimes.get(projectId) ?? null;
	}

	/** The running project whose root contains the vault path (deepest root wins). */
	runtimeForPath(vaultPath: string): ProjectRuntime | null {
		let best: ProjectRuntime | null = null;
		for (const rt of this.runtimes.values()) {
			if (!rt.sync.owns(vaultPath)) continue;
			if (!best || rt.link.rootPath.length > best.link.rootPath.length) best = rt;
		}
		return best;
	}

	/** Null when `rootPath` can be used for a new link, otherwise a message for the user. */
	validateRoot(rootPath: string, exceptProjectId?: string): string | null {
		const root = normalizeRootFolder(rootPath);
		if (root === null) return tr("Недопустимый путь к папке.", "Invalid folder path.");
		const mine = pathCollisionKey(root);
		for (const link of this.links()) {
			if (link.projectId === exceptProjectId || link.revoked) continue;
			const other = link.rootPath;
			// `Shared/Team` and `Shared/team` are one folder on Windows and macOS: compare the way the file system does.
			const theirs = pathCollisionKey(other);
			const overlap = mine === "" || theirs === "" || mine === theirs || mine.startsWith(theirs + "/") || theirs.startsWith(mine + "/");
			if (overlap) {
				return tr(
					`Папка пересекается с проектом «${link.name}» (${other || "корень vault"}). Выберите другую.`,
					`The folder overlaps the project "${link.name}" (${other || "vault root"}). Choose another one.`,
				);
			}
		}
		return null;
	}

	async startAll(): Promise<void> {
		const { session } = this.plugin;
		if (!session.loggedIn) return;
		for (const link of this.links()) {
			if (link.serverUrl !== session.serverUrl || link.revoked) continue;
			try {
				await this.start(link);
			} catch (error) {
				console.error("[canvoyage] cannot start project", link.projectId, error);
			}
		}
	}

	async start(link: ProjectLink): Promise<void> {
		if (this.runtimes.has(link.projectId)) return;
		const plugin = this.plugin;
		const { session } = plugin;
		const user = session.presenceUser();
		if (!user) throw new Error("not signed in");
		const storeKey = `${hostOf(link.serverUrl)}/${link.projectId}`;
		const conn = createProjectConnection({
			baseUrl: link.serverUrl,
			projectId: link.projectId,
			getToken: () => session.token,
			webSocketCtor: WebSocket as unknown as new (url: string) => never,
			store: plugin.store,
			storeKey,
			clock: systemClock,
			log: plugin.log,
			clientName: `canvoyage/${plugin.manifest.version}`,
		});
		const sync = createProjectSync({
			projectId: link.projectId,
			rootPath: link.rootPath,
			conn,
			host: plugin.host,
			store: plugin.store,
			storeKey,
			api: session.api,
			user,
			clock: systemClock,
			log: plugin.log,
		});
		const changeListeners = new Set<() => void>();
		// Bursts (a connection that flaps, a roster that changes several times in a row) are folded into one notification.
		let fireTimer: ReturnType<typeof setTimeout> | null = null;
		const fire = () => {
			if (fireTimer !== null) return;
			fireTimer = setTimeout(() => {
				fireTimer = null;
				for (const cb of [...changeListeners]) cb();
				this.emit();
			}, 80);
		};
		const runtime: ProjectRuntime = {
			link,
			conn,
			sync,
			role: conn.role,
			onChange: (cb) => {
				changeListeners.add(cb);
				return () => changeListeners.delete(cb);
			},
			dispose: () => {
				for (const off of offs) off();
				changeListeners.clear();
				if (fireTimer !== null) {
					clearTimeout(fireTimer);
					fireTimer = null;
				}
			},
		};
		let previousRoster: Set<string> | null = null;
		const offs: Unsub[] = [
			conn.onStatus((status) => {
				this.handleStatus(runtime, status);
				fire();
			}),
			conn.onRole((role) => {
				// The first announcement after (re)connecting is not news; only a change from the role we already knew is.
				const known = runtime.role ?? link.role ?? null;
				runtime.role = role;
				if (link.role !== role) {
					link.role = role;
					void plugin.saveData();
				}
				if (known !== null && known !== role && plugin.data.settings.toasts) {
					new Notice(tr(`Ваша роль в «${link.name}»: ${roleName(role)}.`, `Your role in "${link.name}": ${roleName(role)}.`));
				}
				fire();
			}),
			conn.onRoster((roster) => {
				previousRoster = this.announceRoster(runtime, roster, previousRoster);
				fire();
			}),
			conn.onDocError((docId, code, message) => plugin.log.warn("doc error", docId, code, message)),
			sync.onState(fire),
			// Per-file status changes are deliberately not forwarded: during a big transfer they arrive by the hundred and would
			// rebuild the panel under the pointer. The panel polls `blobProgress()` itself while something is in flight.
			sync.onIssue((issue) => this.handleIssue(runtime, issue)),
		];
		this.runtimes.set(link.projectId, runtime);
		conn.start();
		void sync.start().catch((error) => {
			plugin.log.error("project sync failed to start", link.projectId, error);
			new Notice(tr(`Не удалось запустить синхронизацию «${link.name}»: ${String(error)}`, `Could not start syncing "${link.name}": ${String(error)}`));
		});
		fire();
	}

	private handleStatus(runtime: ProjectRuntime, status: ConnStatus): void {
		const { link } = runtime;
		if (status === "kicked" || status === "deleted") {
			link.revoked = status;
			void this.plugin.saveData();
			new Notice(
				status === "kicked"
					? tr(`Вас исключили из проекта «${link.name}». Локальные файлы сохранены.`, `You were removed from "${link.name}". Local files are kept.`)
					: tr(`Проект «${link.name}» удалён владельцем. Локальные файлы сохранены.`, `The project "${link.name}" was deleted by its owner. Local files are kept.`),
			);
			void this.stop(link.projectId);
		} else if (status === "unauthorized") {
			// The token may have expired: asking the server makes the session notice and ask for a new sign-in.
			void this.plugin.session.api.me().catch(() => undefined);
		}
	}

	private announceRoster(runtime: ProjectRuntime, roster: readonly OnlineUser[], previous: Set<string> | null): Set<string> {
		const selfId = this.plugin.session.user?.id;
		const ids = new Set(roster.map((u) => u.id));
		if (previous && this.plugin.data.settings.toasts) {
			for (const user of roster) {
				if (user.id !== selfId && !previous.has(user.id)) {
					new Notice(tr(`${user.name || user.login} в проекте «${runtime.link.name}»`, `${user.name || user.login} joined "${runtime.link.name}"`));
				}
			}
		}
		return ids;
	}

	private handleIssue(runtime: ProjectRuntime, issue: SyncIssue): void {
		this.plugin.log.warn(`[${runtime.link.name}]`, issue.message);
		if (issue.level !== "error" || !this.plugin.data.settings.toasts) return;
		const now = Date.now();
		if (now - this.lastIssueToast < 10000) return;
		this.lastIssueToast = now;
		new Notice(`${runtime.link.name}: ${issue.message}`);
	}

	async stop(projectId: string): Promise<void> {
		const runtime = this.runtimes.get(projectId);
		if (!runtime) return;
		this.runtimes.delete(projectId);
		try {
			await runtime.sync.stop();
		} catch (error) {
			console.error("[canvoyage] sync stop failed", error);
		}
		try {
			await runtime.conn.stop();
		} catch (error) {
			console.error("[canvoyage] connection stop failed", error);
		}
		runtime.dispose();
		this.emit();
	}

	async stopAll(): Promise<void> {
		for (const id of [...this.runtimes.keys()]) await this.stop(id);
	}

	/** Create a project on the server from an existing vault folder and start syncing it. */
	async share(rootPath: string, name: string): Promise<ProjectLink> {
		const root = normalizeRootFolder(rootPath);
		if (root === null) throw new Error(tr("Недопустимый путь к папке.", "Invalid folder path."));
		const problem = this.validateRoot(root);
		if (problem) throw new Error(problem);
		const project = await this.plugin.session.api.createProject(name);
		const link: ProjectLink = {
			projectId: project.id,
			name: project.name,
			rootPath: root,
			serverUrl: this.plugin.session.serverUrl,
			joinedAt: Date.now(),
			role: "owner",
		};
		this.plugin.data.projects.push(link);
		await this.plugin.saveData();
		await this.start(link);
		return link;
	}

	/** Link an existing server project (accepted invitation or link) to a vault folder and start syncing it. */
	async join(project: { id: string; name: string; role: Role }, rootPath: string): Promise<ProjectLink> {
		const root = normalizeRootFolder(rootPath);
		if (root === null) throw new Error(tr("Недопустимый путь к папке.", "Invalid folder path."));
		const serverUrl = this.plugin.session.serverUrl;
		const same = (l: ProjectLink) => l.projectId === project.id && l.serverUrl === serverUrl;
		if (this.links().some((l) => same(l) && !l.revoked)) {
			throw new Error(tr("Этот проект уже подключён.", "This project is already linked."));
		}
		// A link that was cut off (kicked, project deleted) and is invited again is replaced; its files in the vault stay.
		for (const stale of this.links().filter(same)) await this.forget(stale.projectId);
		const problem = this.validateRoot(root);
		if (problem) throw new Error(problem);
		const link: ProjectLink = {
			projectId: project.id,
			name: project.name,
			rootPath: root,
			serverUrl: this.plugin.session.serverUrl,
			joinedAt: Date.now(),
			role: project.role,
		};
		this.plugin.data.projects.push(link);
		await this.plugin.saveData();
		await this.start(link);
		return link;
	}

	/** Drop the local link and the local sync state. Vault files are never deleted. */
	async forget(projectId: string): Promise<void> {
		await this.stop(projectId);
		const index = this.plugin.data.projects.findIndex((l) => l.projectId === projectId);
		if (index < 0) return;
		const [link] = this.plugin.data.projects.splice(index, 1);
		await this.plugin.saveData();
		try {
			const prefix = `${hostOf(link.serverUrl)}/${link.projectId}/`;
			for (const key of await this.plugin.store.keys(prefix)) await this.plugin.store.remove(key);
		} catch (error) {
			console.error("[canvoyage] could not clear local state", error);
		}
		this.emit();
	}
}

export function roleName(role: Role): string {
	if (role === "owner") return tr("владелец", "owner");
	if (role === "editor") return tr("редактор", "editor");
	return tr("наблюдатель", "viewer");
}
