import { ItemView, MarkdownView, Notice, TFile, type WorkspaceLeaf } from "obsidian";
import { PLUGIN_NAME, RIBBON_ICON, VIEW_TYPE_PANEL } from "../../brand.ts";
import type { ActivityEntry, Unsub } from "../../core/types.ts";
import { isNewer, sameReleaseLine } from "../../core/update-check.ts";
import type CanvoyagePlugin from "../../main.ts";
import { tr } from "../lang.ts";
import { roleName, type ProjectRuntime } from "../projects.ts";
import { AcceptInvitationModal, DeviceLoginModal, HistoryModal, InviteModal, JoinModal, MembersModal, ShareFolderModal, StatusModal, confirmDialog, promptDialog } from "./modals.ts";
import { avatar, button, chip, errorText, guard, isInsecureRemote, nameWithHandle, normalizeServerUrl, timeAgo } from "./util.ts";

type Social = {
	friends: Awaited<ReturnType<CanvoyagePlugin["session"]["api"]["friends"]>>;
	invitations: Awaited<ReturnType<CanvoyagePlugin["session"]["api"]["myInvitations"]>>;
};

const STATE_LABEL: Record<string, [string, string]> = {
	starting: ["запуск", "starting"],
	syncing: ["синхронизация", "syncing"],
	idle: ["синхронизировано", "in sync"],
	offline: ["нет связи", "offline"],
	readonly: ["только чтение", "read-only"],
	error: ["ошибка", "error"],
	stopped: ["остановлено", "stopped"],
};

export class PanelView extends ItemView {
	private plugin: CanvoyagePlugin;
	private unsubs: Unsub[] = [];
	private renderTimer: number | null = null;
	private social: Social | null = null;
	private socialError: string | null = null;
	private suggestions: Array<{ login: string; name: string }> | null = null;
	private newFriend = "";
	private serverDraft: string | null = null;
	private devName = "";
	/** Display names by user id, as seen online; kept so that the activity list stays readable offline. */
	private readonly knownNames = new Map<string, string>();
	/** When the pointer went down inside the panel (0 = it is up). A rebuild between press and release would swallow the click. */
	private pointerDownAt = 0;

	constructor(leaf: WorkspaceLeaf, plugin: CanvoyagePlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_PANEL;
	}
	getDisplayText(): string {
		return PLUGIN_NAME;
	}
	getIcon(): string {
		return RIBBON_ICON;
	}

	async onOpen(): Promise<void> {
		this.contentEl.addClass("ct-panel");
		this.unsubs.push(
			this.plugin.session.onChange(() => {
				// A different account or server: nothing loaded for the previous one may stay on screen.
				this.social = null;
				this.socialError = null;
				this.suggestions = null;
				void this.loadSocial();
				this.schedule();
			}),
			this.plugin.projects.onChange(() => this.schedule()),
		);
		this.registerInterval(window.setInterval(() => void this.loadSocial(), 60000));
		// Transfer progress is not pushed (it would arrive by the hundred); while something is in flight the panel looks at it now and then.
		this.registerInterval(
			window.setInterval(() => {
				if (this.plugin.projects.runtimes_().some((rt) => rt.sync.state === "syncing" || this.blobsInFlight(rt))) this.schedule();
			}, 1500),
		);
		this.registerDomEvent(this.contentEl, "pointerdown", () => (this.pointerDownAt = Date.now()));
		this.registerDomEvent(document, "pointerup", () => (this.pointerDownAt = 0));
		this.registerDomEvent(document, "pointercancel", () => (this.pointerDownAt = 0));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.schedule()));
		this.render();
		void this.loadSocial();
	}

	async onClose(): Promise<void> {
		for (const off of this.unsubs.splice(0)) off();
		if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
	}

	private blobsInFlight(rt: ProjectRuntime): boolean {
		const progress = rt.sync.blobProgress();
		return progress.uploading + progress.downloading + progress.queued > 0;
	}

	schedule(): void {
		if (this.renderTimer !== null) return;
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			// Do not rebuild the panel under a field somebody is typing in, nor between the press and the release of a click.
			const focused = document.activeElement;
			const editing = (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement || focused instanceof HTMLSelectElement) && this.contentEl.contains(focused);
			const pressing = this.pointerDownAt !== 0 && Date.now() - this.pointerDownAt < 5000;
			if (editing || pressing) {
				this.schedule();
				return;
			}
			this.render();
		}, 120);
	}

	async loadSocial(): Promise<void> {
		const { session } = this.plugin;
		if (!session.loggedIn || session.user?.guest) {
			this.social = null;
			this.socialError = null;
			this.schedule();
			return;
		}
		try {
			const [friends, invitations] = await Promise.all([session.api.friends(), session.api.myInvitations()]);
			this.social = { friends, invitations };
			this.socialError = null;
		} catch (error) {
			this.socialError = errorText(error);
		}
		this.schedule();
	}

	private render(): void {
		const root = this.contentEl;
		root.empty();
		const head = root.createDiv({ cls: "ct-header" });
		head.createEl("h4", { text: PLUGIN_NAME });
		this.renderUpdateNotice(root);
		this.renderAccount(root);
		const { session } = this.plugin;
		if (!session.loggedIn) return;
		this.renderProjects(root);
		this.renderOnline(root);
		if (!session.user?.guest) {
			this.renderInvitations(root);
			this.renderFriends(root);
		}
		this.renderActivity(root);
	}

	private renderUpdateNotice(root: HTMLElement): void {
		const info = this.plugin.updates.info();
		if (!info) return;
		const box = root.createDiv({ cls: "ct-section" });
		box.createDiv({ cls: "ct-warn", text: tr(`Вышла версия ${info.version} (у вас ${this.plugin.manifest.version}).`, `Version ${info.version} is out (you have ${this.plugin.manifest.version}).`) });
		box.createDiv({
			cls: "ct-muted",
			text: tr("Обновить: Настройки → Сторонние плагины → Проверить обновления (или через BRAT, или скачать с GitHub).", "Update: Settings → Community plugins → Check for updates (or through BRAT, or download from GitHub)."),
		});
		if (info.url) box.createEl("a", { text: tr("Страница выпуска", "Release page"), href: info.url });
	}
	private section(root: HTMLElement, title: string): HTMLElement {
		const box = root.createDiv({ cls: "ct-section" });
		box.createDiv({ cls: "ct-section-title", text: title });
		return box;
	}

	// ----------------------------------------------------------------------------------------
	// account and server
	// ----------------------------------------------------------------------------------------

	private renderAccount(root: HTMLElement): void {
		const { session } = this.plugin;
		const box = this.section(root, tr("Аккаунт", "Account"));
		if (!session.serverUrl || this.serverDraft !== null) {
			if (!session.serverUrl) {
				// The first thing most people do is use an invite link somebody sent them: that is the main button.
				box.createDiv({ cls: "ct-muted", text: tr("Прислали ссылку-приглашение? Начните с неё:", "Got an invite link? Start with it:") });
				button(box, tr("Присоединиться по ссылке…", "Join by link…"), () => new JoinModal(this.plugin).open(), "mod-cta");
				box.createDiv({ cls: "ct-muted", text: tr("Или укажите адрес своего сервера (для тех, кто сам его запустил):", "Or set the address of your own server (if you run one):") });
			}
			const row = box.createDiv({ cls: "ct-row" });
			const input = row.createEl("input", { type: "text", cls: "ct-input", placeholder: "https://…" });
			input.value = this.serverDraft ?? session.serverUrl;
			input.addEventListener("input", () => (this.serverDraft = input.value));
			const save = button(
				row,
				tr("Сохранить адрес", "Save address"),
				guard(async () => {
					const url = normalizeServerUrl(input.value);
					if (!url) throw new Error(tr("Введите адрес вида https://сервер или http://127.0.0.1:8787", "Enter an address like https://server or http://127.0.0.1:8787"));
					if (isInsecureRemote(url)) {
						new Notice(
							tr(
								"Адрес без https: токен входа и содержимое заметок пойдут по сети открытым текстом. Это допустимо только для проверки у себя дома.",
								"The address does not use https: the sign-in token and the contents of notes will travel in clear text. Acceptable only for a test at home.",
							),
							12000,
						);
					}
					this.serverDraft = null;
					await this.plugin.changeServer(url);
				}),
				session.serverUrl ? "mod-cta" : "",
			);
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					save.click();
				}
			});
			if (session.serverUrl) {
				button(row, tr("Отмена", "Cancel"), () => {
					this.serverDraft = null;
					this.schedule();
				});
			}
			return;
		}
		box.createDiv({ cls: "ct-muted", text: session.serverUrl });
		// Patch releases work with each other either way (most are plugin-only fixes): only a different minor or major version is worth a word.
		const full = session.config?.serverVersion ?? "";
		const serverVersion = sameReleaseLine(full, this.plugin.manifest.version) ? "" : full;
		if (serverVersion !== "" && isNewer(serverVersion, this.plugin.manifest.version)) {
			box.createDiv({ cls: "ct-warn", text: tr(`Сервер (${serverVersion}) новее плагина (${this.plugin.manifest.version}): обновите плагин.`, `The server (${serverVersion}) is newer than the plugin (${this.plugin.manifest.version}): update the plugin.`) });
		} else if (serverVersion !== "" && isNewer(this.plugin.manifest.version, serverVersion)) {
			box.createDiv({ cls: "ct-muted", text: tr(`Плагин (${this.plugin.manifest.version}) новее сервера (${serverVersion}): если что-то не работает, обновите сервер.`, `The plugin (${this.plugin.manifest.version}) is newer than the server (${serverVersion}): if something does not work, update the server.`) });
		}
		if (!session.loggedIn) {
			if (session.configError) box.createDiv({ cls: "ct-warn", text: tr(`Сервер не отвечает: ${session.configError}`, `The server does not respond: ${session.configError}`) });
			const row = box.createDiv({ cls: "ct-row" });
			if (session.config?.githubEnabled) button(row, tr("Войти через GitHub", "Sign in with GitHub"), () => new DeviceLoginModal(this.plugin).open(), "mod-cta");
			button(row, tr("Присоединиться по ссылке…", "Join by link…"), () => new JoinModal(this.plugin).open());
			button(row, tr("Сменить сервер", "Change server"), () => {
				this.serverDraft = session.serverUrl;
				this.schedule();
			});
			button(row, tr("Проверить связь", "Retry"), guard(async () => {
				await session.init();
			}));
			if (session.config?.devLogin) {
				const dev = box.createDiv({ cls: "ct-row" });
				const input = dev.createEl("input", { type: "text", cls: "ct-input", placeholder: tr("Тестовый вход: имя", "Test sign-in: name") });
				input.value = this.devName;
				input.addEventListener("input", () => (this.devName = input.value));
				button(dev, tr("Войти (тест)", "Sign in (test)"), guard(() => session.devLogin(this.devName.trim() || "tester")));
			}
			if (session.config && !session.config.githubEnabled && !session.config.devLogin) {
				// Not a problem for somebody who joins with a link: a calm explanation, not a red warning.
				box.createDiv({ cls: "ct-muted", text: tr("Вход через GitHub на этом сервере не настроен: войти можно по ссылке-приглашению, гостем.", "GitHub sign-in is not set up on this server: join with an invite link, as a guest.") });
			}
			return;
		}
		const user = session.presenceUser();
		if (user) {
			const row = box.createDiv({ cls: "ct-item" });
			avatar(row, user, 28);
			row.createSpan({ cls: "ct-grow", text: ` ${nameWithHandle(user)}${user.guest ? tr(" · гость", " · guest") : ""}` });
		}
		const row = box.createDiv({ cls: "ct-row" });
		button(row, tr("Выйти", "Sign out"), guard(async () => {
			await this.plugin.projects.stopAll();
			await session.logout();
		}));
		button(row, tr("Сменить сервер", "Change server"), () => {
			this.serverDraft = session.serverUrl;
			this.schedule();
		});
	}

	// ----------------------------------------------------------------------------------------
	// projects
	// ----------------------------------------------------------------------------------------

	private activeFile(): TFile | null {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view?.file) return view.file;
		return this.app.workspace.getActiveFile();
	}

	private renderProjects(root: HTMLElement): void {
		const box = this.section(root, tr("Проекты", "Projects"));
		const runtimes = this.plugin.projects.runtimes_();
		const active = this.activeFile();
		for (const rt of runtimes) this.renderProject(box, rt, active);
		for (const link of this.plugin.projects.links()) {
			if (!link.revoked) continue;
			const row = box.createDiv({ cls: "ct-project" });
			row.createDiv({ cls: "ct-project-name", text: link.name });
			row.createDiv({ cls: "ct-warn", text: link.revoked === "kicked" ? tr("Вас исключили. Файлы остались у вас.", "You were removed. The files stay with you.") : tr("Проект удалён владельцем. Файлы остались у вас.", "The project was deleted. The files stay with you.") });
			button(row, tr("Убрать из списка", "Forget"), guard(() => this.plugin.projects.forget(link.projectId)));
		}
		const links = this.plugin.projects.links().filter((l) => !l.revoked && !this.plugin.projects.runtime(l.projectId));
		for (const link of links) {
			const row = box.createDiv({ cls: "ct-project" });
			row.createDiv({ cls: "ct-project-name", text: link.name });
			row.createDiv({ cls: "ct-muted", text: tr("Не запущен (другой сервер или нет входа).", "Not running (another server or not signed in).") });
		}
		if (runtimes.length === 0 && links.length === 0) box.createDiv({ cls: "ct-muted", text: tr("Пока нет проектов.", "No projects yet.") });
		const row = box.createDiv({ cls: "ct-row" });
		// The main button only while there is no project yet: after that it competes with "Invite".
		const first = runtimes.length === 0 && links.length === 0;
		if (!this.plugin.session.user?.guest) button(row, tr("Поделиться папкой…", "Share a folder…"), () => new ShareFolderModal(this.plugin).open(), first ? "mod-cta" : "");
		button(row, tr("Присоединиться по ссылке…", "Join by link…"), () => new JoinModal(this.plugin).open());
	}

	private renderProject(parent: HTMLElement, rt: ProjectRuntime, active: TFile | null): void {
		const box = parent.createDiv({ cls: "ct-project" });
		const title = box.createDiv({ cls: "ct-project-head" });
		title.createSpan({ cls: "ct-project-name", text: rt.link.name });
		const role = rt.conn.role ?? rt.role ?? rt.link.role;
		if (role) chip(title, roleName(role));
		const state = rt.conn.status === "online" ? rt.sync.state : rt.conn.status === "connecting" ? "starting" : "offline";
		const [ru, en] = STATE_LABEL[state] ?? [state, state];
		// State and folder on one line that never wraps: the state text changes all the time, and buttons below must not jump.
		const info = box.createDiv({ cls: "ct-project-info" });
		chip(info, tr(ru, en), `ct-state-${state}`);
		const folder = rt.link.rootPath === "" ? tr("Папка: весь vault", "Folder: whole vault") : `${tr("Папка", "Folder")}: ${rt.link.rootPath}`;
		const folderEl = info.createSpan({ cls: "ct-muted", text: folder });
		folderEl.title = folder;
		if (this.blobsInFlight(rt)) {
			const progress = rt.sync.blobProgress();
			box.createDiv({ cls: "ct-muted", text: tr(`Вложения: ↑${progress.uploading} ↓${progress.downloading} в очереди ${progress.queued}`, `Attachments: ↑${progress.uploading} ↓${progress.downloading} queued ${progress.queued}`) });
		}
		const problems = rt.sync.issues().filter((i) => i.level === "error");
		if (problems.length > 0) box.createDiv({ cls: "ct-warn", text: problems[problems.length - 1].message });
		const row = box.createDiv({ cls: "ct-row" });
		if (role === "owner") {
			button(row, tr("Пригласить…", "Invite…"), () => new InviteModal(this.plugin, rt).open(), "mod-cta");
		}
		button(row, tr("Участники", "Members"), () => new MembersModal(this.plugin, rt).open());
		if (active && rt.sync.owns(active.path) && (active.extension === "md" || active.extension === "canvas")) {
			button(row, tr("История файла", "File history"), () => new HistoryModal(this.plugin, rt, active).open());
		}
		button(row, tr("Состояние", "Status"), () => new StatusModal(this.app, rt).open());
		const row2 = box.createDiv({ cls: "ct-row" });
		if (role === "owner") {
			button(row2, tr("Переименовать", "Rename"), guard(async () => {
				const name = await promptDialog(this.app, tr("Новое название проекта", "New project name"), rt.link.name);
				if (!name) return;
				await this.plugin.session.api.renameProject(rt.link.projectId, name);
				rt.link.name = name;
				await this.plugin.saveData();
				this.schedule();
			}));
			button(row2, tr("Удалить проект на сервере", "Delete project on server"), guard(async () => {
				if (!(await confirmDialog(this.app, tr(`Удалить «${rt.link.name}» на сервере для всех? Файлы в вашем vault останутся.`, `Delete "${rt.link.name}" on the server for everyone? Files in your vault stay.`)))) return;
				await this.plugin.session.api.deleteProject(rt.link.projectId);
				await this.plugin.projects.forget(rt.link.projectId);
			}), "ct-danger");
		} else {
			button(row2, tr("Покинуть проект", "Leave project"), guard(async () => {
				if (!(await confirmDialog(this.app, tr(`Покинуть «${rt.link.name}»? Файлы в вашем vault останутся, синхронизация прекратится.`, `Leave "${rt.link.name}"? Files in your vault stay, syncing stops.`)))) return;
				try {
					await this.plugin.session.api.leaveProject(rt.link.projectId);
				} catch (error) {
					new Notice(errorText(error));
				}
				await this.plugin.projects.forget(rt.link.projectId);
			}));
		}
	}

	// ----------------------------------------------------------------------------------------
	// online now, follow
	// ----------------------------------------------------------------------------------------

	private renderOnline(root: HTMLElement): void {
		const selfId = this.plugin.session.user?.id;
		const lines: Array<{ rt: ProjectRuntime; users: ProjectRuntime["conn"]["roster"] }> = [];
		for (const rt of this.plugin.projects.runtimes_()) {
			const others = rt.conn.roster.filter((u) => u.id !== selfId);
			if (others.length > 0) lines.push({ rt, users: others });
		}
		if (lines.length === 0) return;
		const box = this.section(root, tr("Сейчас онлайн", "Online now"));
		const binding = this.plugin.canvasBinder.activeBinding();
		for (const { rt, users } of lines) {
			box.createDiv({ cls: "ct-muted", text: rt.link.name });
			for (const user of users) {
				const row = box.createDiv({ cls: "ct-item" });
				avatar(row, user);
				row.createSpan({ cls: "ct-grow", text: ` ${user.name || user.login}${user.connections > 1 ? ` ×${user.connections}` : ""} · ${roleName(user.role)}` });
				if (binding) {
					const following = binding.following === user.id;
					button(row, following ? tr("Не следовать", "Stop following") : tr("Следовать", "Follow"), () => {
						binding.follow(following ? null : user.id);
						this.schedule();
					});
				}
			}
		}
		if (!binding) box.createDiv({ cls: "ct-muted", text: tr("Откройте доску, чтобы следовать за участником (Alt + двойной щелчок на доске — «указка»).", "Open a canvas to follow a participant (Alt + double-click on the canvas pings a spot).") });
	}

	// ----------------------------------------------------------------------------------------
	// invitations and friends
	// ----------------------------------------------------------------------------------------

	private renderInvitations(root: HTMLElement): void {
		const invitations = this.social?.invitations ?? [];
		if (invitations.length === 0) return;
		const box = this.section(root, tr("Приглашения", "Invitations"));
		for (const inv of invitations) {
			const row = box.createDiv({ cls: "ct-item" });
			row.createSpan({ cls: "ct-grow", text: tr(`«${inv.project.name}» от @${inv.from.login} (${roleName(inv.role)})`, `"${inv.project.name}" from @${inv.from.login} (${roleName(inv.role)})`) });
			button(row, tr("Открыть…", "Open…"), () => new AcceptInvitationModal(this.plugin, inv as never).open(), "mod-cta");
		}
	}

	private renderFriends(root: HTMLElement): void {
		const box = this.section(root, tr("Друзья", "Friends"));
		const api = this.plugin.session.api;
		const add = box.createDiv({ cls: "ct-row" });
		const input = add.createEl("input", { type: "text", cls: "ct-input", placeholder: tr("Ник на GitHub", "GitHub login") });
		input.value = this.newFriend;
		input.addEventListener("input", () => (this.newFriend = input.value));
		const send = guard(async () => {
			const login = input.value.trim().replace(/^@/, "");
			if (!login) return;
			const result = await api.requestFriend(login);
			this.newFriend = "";
			new Notice(result.status === "accepted" ? tr("Вы теперь друзья.", "You are friends now.") : tr("Запрос отправлен.", "Request sent."));
			await this.loadSocial();
		}, tr("Не удалось добавить друга", "Could not add the friend"));
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") send();
		});
		button(add, tr("Добавить", "Add"), send);
		if (this.socialError) box.createDiv({ cls: "ct-warn", text: this.socialError });
		const friends = this.social?.friends;
		if (!friends) {
			box.createDiv({ cls: "ct-muted", text: tr("Загружаю…", "Loading…") });
			return;
		}
		for (const request of friends.incoming) {
			const row = box.createDiv({ cls: "ct-item" });
			avatar(row, request.user);
			row.createSpan({ cls: "ct-grow", text: tr(` @${request.user.login} хочет дружить`, ` @${request.user.login} wants to be friends`) });
			button(row, tr("Принять", "Accept"), guard(async () => {
				await api.acceptFriend(request.user.login);
				await this.loadSocial();
			}), "mod-cta");
			button(row, tr("Отклонить", "Decline"), guard(async () => {
				await api.declineFriend(request.user.login);
				await this.loadSocial();
			}));
		}
		for (const request of friends.outgoing) {
			const row = box.createDiv({ cls: "ct-item" });
			avatar(row, request.user);
			row.createSpan({ cls: "ct-grow ct-muted", text: tr(` @${request.user.login}: ждём ответа`, ` @${request.user.login}: waiting`) });
			button(row, tr("Отменить", "Cancel"), guard(async () => {
				await api.removeFriend(request.user.login);
				await this.loadSocial();
			}));
		}
		if (friends.friends.length === 0 && friends.incoming.length === 0 && friends.outgoing.length === 0) {
			box.createDiv({ cls: "ct-muted", text: tr("Друзей пока нет. Введите ник человека на GitHub: он должен хотя бы раз войти в Canvoyage на этом сервере.", "No friends yet. Enter a GitHub login: the person must have signed in to Canvoyage on this server at least once.") });
		}
		for (const item of friends.friends) {
			const row = box.createDiv({ cls: "ct-item" });
			avatar(row, item.user);
			row.createSpan({ cls: "ct-grow", text: ` ${item.user.name || item.user.login} (@${item.user.login})` });
			button(row, tr("Удалить", "Remove"), guard(async () => {
				if (!(await confirmDialog(this.app, tr(`Убрать @${item.user.login} из друзей?`, `Remove @${item.user.login} from friends?`)))) return;
				await api.removeFriend(item.user.login);
				await this.loadSocial();
			}));
		}
		const row = box.createDiv({ cls: "ct-row" });
		button(row, tr("Подсказки из GitHub", "Suggestions from GitHub"), guard(async () => {
			const users = await api.suggestions();
			this.suggestions = users.map((u) => ({ login: u.login, name: u.name }));
			if (this.suggestions.length === 0) new Notice(tr("Подсказок нет: нужны взаимные подписки на GitHub у тех, кто уже вошёл в Canvoyage.", "No suggestions: needs mutual GitHub follows with people who signed in to Canvoyage."));
			this.schedule();
		}));
		for (const s of this.suggestions ?? []) {
			const r = box.createDiv({ cls: "ct-item" });
			r.createSpan({ cls: "ct-grow", text: `${s.name || s.login} (@${s.login})` });
			button(r, tr("Добавить", "Add"), guard(async () => {
				await api.requestFriend(s.login);
				this.suggestions = (this.suggestions ?? []).filter((x) => x.login !== s.login);
				await this.loadSocial();
			}));
		}
	}

	// ----------------------------------------------------------------------------------------
	// activity
	// ----------------------------------------------------------------------------------------

	private renderActivity(root: HTMLElement): void {
		const entries: Array<{ rt: ProjectRuntime; entry: ActivityEntry }> = [];
		for (const rt of this.plugin.projects.runtimes_()) {
			try {
				for (const entry of rt.sync.index.activity().slice(-25)) entries.push({ rt, entry });
			} catch {
				/* the index may not be loaded yet */
			}
		}
		if (entries.length === 0) return;
		entries.sort((a, b) => b.entry.t - a.entry.t);
		const box = this.section(root, tr("Что менялось", "Recent activity"));
		// Names are remembered as they are seen: offline, the roster is empty, and an id is no name.
		const names = this.knownNames;
		for (const rt of this.plugin.projects.runtimes_()) for (const u of rt.conn.roster) names.set(u.id, u.name || u.login);
		const self = this.plugin.session.presenceUser();
		if (this.plugin.session.user && self) names.set(this.plugin.session.user.id, self.name);
		const verbs: Record<string, [string, string]> = {
			create: ["создал(а)", "created"],
			edit: ["изменил(а)", "edited"],
			delete: ["удалил(а)", "deleted"],
			rename: ["переименовал(а)", "renamed"],
			restore: ["восстановил(а)", "restored"],
			import: ["добавил(а)", "added"],
		};
		for (const { entry } of entries.slice(0, 20)) {
			const plain = entry.u.replace(/^(gh|dev|guest):/, "");
			const who = names.get(entry.u) ?? (/^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(plain) ? tr("участник", "someone") : plain);
			const [ru, en] = verbs[entry.a] ?? [entry.a, entry.a];
			box.createDiv({ cls: "ct-activity", text: `${who} ${tr(ru, en)} ${entry.p}${entry.from ? ` ← ${entry.from}` : ""} · ${timeAgo(entry.t)}` });
		}
	}
}
