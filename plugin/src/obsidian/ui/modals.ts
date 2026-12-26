import { Modal, Notice, Setting, TFile, type App } from "obsidian";
import { applyCanvasData, type CanvasJson } from "../../../../shared/canvas-data.ts";
import { kindForPath, normalizeRootFolder } from "../../../../shared/files.ts";
import { setYTextContent } from "../../../../shared/text-diff.ts";
import { ORIGIN_ENGINE, ORIGIN_VIEW } from "../../core/types.ts";
import type { ApiClient } from "../../core/net/api.ts";
import type CanvoyagePlugin from "../../main.ts";
import { tr } from "../lang.ts";
import { roleName, type ProjectRuntime } from "../projects.ts";
import type { DeviceLoginHandle } from "../session.ts";
import { avatar, button, chip, copyText, errorText, formatBytes, guard, isInsecureRemote, nameWithHandle, normalizeServerUrl, parseJoinInput, reportError, timeAgo, validUntil } from "./util.ts";

type Loose = Record<string, unknown>;

function unwrap<T>(value: unknown, key: string): T {
	const record = value as Loose | null;
	return ((record && typeof record === "object" && key in record ? record[key] : value) as T);
}

function safeFolderName(name: string): string {
	const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "").replace(/[ .]+$/, "").trim();
	return cleaned || "project";
}

/** How many files under a vault folder the sync would pick up (notes, canvases, attachments; dot-paths are skipped). */
function syncableFilesUnder(app: App, root: string): number {
	const prefix = root === "" ? "" : root + "/";
	let count = 0;
	for (const file of app.vault.getFiles()) {
		if (!file.path.startsWith(prefix)) continue;
		const rel = file.path.slice(prefix.length);
		if (rel.split("/").some((segment) => segment.startsWith("."))) continue;
		if (kindForPath(rel) !== null) count++;
	}
	return count;
}

/**
 * Joining a project into a folder that already holds files PUBLISHES those files (that is how a project is made from an existing folder):
 * everyone in the project would see them. A viewer publishes nothing now, but is published too the moment the owner lets them edit, so the
 * question is asked for every role (and the role the server names is not trusted to switch it off).
 */
async function confirmJoinIntoFolder(app: App, root: string, role: string): Promise<boolean> {
	const count = syncableFilesUnder(app, root);
	if (count === 0) return true;
	const place = root === "" ? tr("В корне vault", "In the vault root") : tr(`В папке «${root}»`, `In the folder "${root}"`);
	const consequence =
		role === "viewer"
			? tr(
					"Сейчас вы наблюдатель, и эти файлы остаются только у вас. Но если владелец позже разрешит вам редактировать, они будут отправлены в проект и станут видны всем.",
					"You join as a viewer, so these files stay with you for now. But if the owner later lets you edit, they will be sent to the project and become visible to everyone.",
				)
			: tr("Они будут отправлены в общий проект и станут видны всем его участникам.", "They will be sent to the shared project and become visible to everyone in it.");
	return confirmDialog(
		app,
		tr(
			`${place} уже есть файлы (${count}). ${consequence}\n\nЕсли среди них есть личное, нажмите «Нет» и выберите другую, пустую папку. Продолжить?`,
			`${place} there are already files (${count}). ${consequence}\n\nIf some of them are private, press No and pick another, empty folder. Continue?`,
		),
	);
}

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

export class DeviceLoginModal extends Modal {
	private plugin: CanvoyagePlugin;
	private handle: DeviceLoginHandle | null = null;
	private closed = false;

	constructor(plugin: CanvoyagePlugin) {
		super(plugin.app);
		this.plugin = plugin;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal");
		contentEl.createEl("h3", { text: tr("Вход через GitHub", "Sign in with GitHub") });
		const status = contentEl.createDiv({ cls: "ct-muted", text: tr("Запрашиваю код…", "Requesting a code…") });
		void (async () => {
			try {
				const handle = await this.plugin.session.startDeviceLogin();
				if (this.closed) {
					// The window was closed while the code was being requested: nobody is waiting for this sign-in any more.
					handle.cancel();
					handle.done.catch(() => undefined);
					return;
				}
				this.handle = handle;
				status.setText(
					tr(
						"1) Откройте страницу GitHub и введите код. 2) Подтвердите вход. Это окно закроется само.",
						"1) Open the GitHub page and enter the code. 2) Approve the sign-in. This window closes by itself.",
					),
				);
				contentEl.createDiv({ cls: "ct-code", text: handle.userCode });
				contentEl.createDiv({ cls: "ct-muted", text: handle.verificationUri });
				const row = contentEl.createDiv({ cls: "ct-row" });
				button(row, tr("Скопировать код", "Copy code"), () => void copyText(handle.userCode));
				// Only open github.com pages: a hostile server must not be able to send people to a look-alike site.
				if (/^https:\/\/github\.com\//.test(handle.verificationUri)) {
					button(row, tr("Открыть GitHub", "Open GitHub"), () => window.open(handle.verificationUri), "mod-cta");
				}
				handle.done
					.then(() => {
						new Notice(tr("Вход выполнен.", "Signed in."));
						this.close();
					})
					.catch((error: unknown) => {
						if (errorText(error) !== "cancelled") status.setText(errorText(error));
					});
			} catch (error) {
				status.setText(errorText(error));
			}
		})();
	}

	onClose(): void {
		this.closed = true;
		this.handle?.cancel();
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// Share a folder
// ---------------------------------------------------------------------------------------------

/** Dropdown value for "nothing chosen yet": "?" cannot be part of a folder name. */
const NO_FOLDER = "?";

export class ShareFolderModal extends Modal {
	private plugin: CanvoyagePlugin;
	private folder = "";
	private projectName = "";
	private summary: HTMLElement | null = null;
	private go: HTMLButtonElement | null = null;

	constructor(plugin: CanvoyagePlugin, initialFolder?: string) {
		super(plugin.app);
		this.plugin = plugin;
		// Never offer the whole vault by default: the folder of the open file, else the first folder. The whole vault must be chosen on purpose.
		this.folder = initialFolder ?? this.suggestedFolder();
		this.projectName = this.folder && this.folder !== NO_FOLDER ? this.folder.split("/").pop() || "" : "";
	}

	private suggestedFolder(): string {
		const folders = this.folders().filter((p) => p !== "" && p.toLowerCase() !== "attachments" && this.plugin.projects.validateRoot(p) === null);
		const active = this.app.workspace.getActiveFile()?.path ?? "";
		const top = active.includes("/") ? active.slice(0, active.indexOf("/")) : "";
		return folders.includes(top) ? top : (folders[0] ?? NO_FOLDER);
	}

	private folders(): string[] {
		return this.app.vault
			.getAllFolders(true)
			.map((f) => f.path)
			.filter((p) => p === "/" || !p.split("/").some((s) => s.startsWith(".")))
			.map((p) => (p === "/" ? "" : p))
			.sort((a, b) => a.localeCompare(b));
	}

	private updateSummary(): void {
		if (!this.summary) return;
		// A folder that overlaps a shared one cannot be shared again: say it right away instead of after the click.
		const chosen = this.folder !== NO_FOLDER;
		const problem = chosen ? this.plugin.projects.validateRoot(this.folder) : null;
		this.summary.toggleClass("ct-warn", problem !== null);
		this.summary.toggleClass("ct-muted", problem === null);
		if (this.go) this.go.disabled = !chosen || problem !== null;
		if (!chosen) {
			this.summary.setText(tr("Выберите папку. Нужна новая — создайте её в списке файлов слева.", "Choose a folder. Need a new one? Create it in the file list on the left."));
			return;
		}
		if (problem) {
			this.summary.setText(problem);
			return;
		}
		const prefix = this.folder === "" ? "" : this.folder + "/";
		let docs = 0;
		let blobs = 0;
		let bytes = 0;
		for (const file of this.app.vault.getFiles()) {
			if (!file.path.startsWith(prefix)) continue;
			const rel = file.path.slice(prefix.length);
			if (rel.split("/").some((s) => s.startsWith("."))) continue;
			const kind = kindForPath(rel);
			if (kind === "md" || kind === "canvas") docs++;
			else if (kind === "blob") {
				blobs++;
				bytes += file.stat.size;
			}
		}
		this.summary.setText(
			tr(
				`Будет опубликовано: заметок и досок — ${docs}, вложений — ${blobs} (${formatBytes(bytes)}).`,
				`Will be published: notes and canvases: ${docs}, attachments: ${blobs} (${formatBytes(bytes)}).`,
			),
		);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal");
		contentEl.createEl("h3", { text: tr("Поделиться папкой", "Share a folder") });
		contentEl.createDiv({
			cls: "ct-muted",
			text: tr(
				"Папка станет общим проектом: заметки, доски и вложения (картинки, pdf, аудио, видео) будут синхронизироваться. Друзей вы пригласите после этого.",
				"The folder becomes a shared project: notes, canvases and attachments (images, pdf, audio, video) are synced. You invite friends afterwards.",
			),
		});
		new Setting(contentEl).setName(tr("Папка", "Folder")).addDropdown((dd) => {
			if (this.folder === NO_FOLDER) dd.addOption(NO_FOLDER, tr("— выберите папку —", "— choose a folder —"));
			for (const path of this.folders()) dd.addOption(path, path === "" ? tr("(весь vault)", "(whole vault)") : path);
			dd.setValue(this.folder);
			dd.onChange((value) => {
				this.folder = value;
				if (!this.projectName || this.projectName === lastAuto) {
					lastAuto = value ? value.split("/").pop() || "" : this.app.vault.getName();
					this.projectName = lastAuto;
					nameInput?.setValue(lastAuto);
				}
				this.updateSummary();
			});
		});
		let lastAuto = this.projectName;
		let nameInput: { setValue(value: string): unknown } | null = null;
		new Setting(contentEl).setName(tr("Название проекта", "Project name")).addText((text) => {
			nameInput = text;
			text.setValue(this.projectName).onChange((value) => (this.projectName = value));
		});
		this.summary = contentEl.createDiv({ cls: "ct-muted" });
		const warn = contentEl.createDiv({ cls: "ct-muted" });
		warn.setText(
			tr(
				"Совет: личные заметки лучше не публиковать. Картинки и вложения вне этой папки друзья не увидят.",
				"Tip: do not publish private notes. Images and attachments outside this folder will not be visible to friends.",
			),
		);
		const row = contentEl.createDiv({ cls: "ct-row" });
		const go = button(
			row,
			tr("Поделиться", "Share"),
			guard(async () => {
				if (this.folder === NO_FOLDER) return;
				const name = this.projectName.trim() || this.app.vault.getName();
				const problem = this.plugin.projects.validateRoot(this.folder);
				if (problem) {
					new Notice(problem);
					return;
				}
				if (this.folder === "") {
					const ok = await confirmDialog(
						this.app,
						tr(
							"Вы делитесь ВСЕМ vault: каждая заметка, доска и вложение станут видны всем, кого вы пригласите. Личное лучше держать в отдельной папке и делиться только рабочей. Поделиться всем vault?",
							"You are sharing the WHOLE vault: every note, canvas and attachment becomes visible to everyone you invite. It is better to keep private things in their own folder and share only the working one. Share the whole vault?",
						),
					);
					if (!ok) return;
				}
				go.disabled = true;
				try {
					const link = await this.plugin.projects.share(this.folder, name);
					new Notice(tr(`Проект «${link.name}» создан. Теперь пригласите друзей.`, `Project "${link.name}" created. Now invite friends.`));
					this.close();
					this.plugin.openPanel();
				} finally {
					go.disabled = false;
				}
			}, tr("Не удалось поделиться папкой", "Could not share the folder")),
			"mod-cta",
		);
		button(row, tr("Отмена", "Cancel"), () => this.close());
		this.go = go;
		this.updateSummary();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// Join by link or code
// ---------------------------------------------------------------------------------------------

export class JoinModal extends Modal {
	private plugin: CanvoyagePlugin;
	private input = "";
	private folder = "";
	private guestName = "";
	private info: { projectName: string; ownerLogin: string; role: string; guestAllowed: boolean } | null = null;
	private code = "";
	private body: HTMLElement | null = null;
	private offSession: (() => void) | null = null;
	private checkButton: HTMLButtonElement | null = null;

	constructor(plugin: CanvoyagePlugin, initial?: string) {
		super(plugin.app);
		this.plugin = plugin;
		this.input = initial ?? "";
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal");
		// Signing in (from the button below) changes what this window offers: show the "Join" button as soon as it happened.
		this.offSession?.();
		this.offSession = this.plugin.session.onChange(() => {
			if (this.info) this.renderInfo();
		});
		contentEl.createEl("h3", { text: tr("Присоединиться к проекту", "Join a project") });
		const check = guard(() => this.check(), tr("Ссылка не подошла", "The link did not work"));
		new Setting(contentEl)
			.setName(tr("Ссылка или код приглашения", "Invite link or code"))
			.addText((text) => {
				text.setPlaceholder("obsidian://canvoyage?… / https://…/join/…").setValue(this.input).onChange((v) => (this.input = v));
				onEnter(text.inputEl, check);
			});
		this.body = contentEl.createDiv();
		const row = contentEl.createDiv({ cls: "ct-row" });
		this.checkButton = button(row, tr("Проверить ссылку", "Check link"), check, "mod-cta");
		button(row, tr("Отмена", "Cancel"), () => this.close());
		if (this.input) void this.check().catch((error) => reportError(error));
	}

	private async check(): Promise<void> {
		const parsed = parseJoinInput(this.input);
		if (!parsed) throw new Error(tr("Не похоже на ссылку или код приглашения.", "That does not look like an invite link or code."));
		const { session } = this.plugin;
		const linkServer = parsed.server ? normalizeServerUrl(parsed.server) : null;
		if (parsed.server && !linkServer) throw new Error(tr("В ссылке неверный адрес сервера.", "The link has an invalid server address."));
		if (linkServer && linkServer !== session.serverUrl) {
			const server = linkServer;
			const warning = isInsecureRemote(server)
				? tr("\n\nВнимание: адрес без https. Допустимо только для проверки в локальной сети.", "\n\nWarning: the address does not use https. Only acceptable for local tests.")
				: "";
			// Somebody new has no server and no projects: there is nothing to warn about (only an insecure address is worth a question).
			const nothingToLeave = !session.serverUrl && this.plugin.data.projects.length === 0 && warning === "";
			const proceed =
				nothingToLeave ||
				(await confirmDialog(
					this.app,
					tr(
						`Ссылка ведёт на сервер:\n${server}\nПереключить Canvoyage на него?${session.serverUrl ? " Проекты с текущего сервера на время остановятся." : ""}${warning}`,
						`The link points to the server:\n${server}\nSwitch Canvoyage to it?${session.serverUrl ? " Projects of the current server pause meanwhile." : ""}${warning}`,
					),
					warning === "" ? "mod-cta" : "mod-warning",
				));
			if (!proceed) return;
			await this.plugin.changeServer(server);
			new Notice(tr(`Сервер переключён на ${server}`, `Server switched to ${server}`));
		}
		if (!session.serverUrl) throw new Error(tr("Не задан адрес сервера. Укажите его в настройках.", "No server address. Set it in the settings."));
		this.code = parsed.code;
		const info = await session.api.linkInfo(parsed.code);
		if (!info) throw new Error(tr("Ссылка недействительна или истекла.", "The link is invalid or expired."));
		const loaded = info as unknown as { projectName: string; ownerLogin: string; role: string; guestAllowed: boolean };
		this.info = loaded;
		this.folder = `${this.plugin.data.settings.defaultJoinFolder ? this.plugin.data.settings.defaultJoinFolder + "/" : ""}${safeFolderName(loaded.projectName)}`;
		// The link is fine: the next step (join) is now the main button.
		this.checkButton?.removeClass?.("mod-cta");
		this.renderInfo();
	}

	private renderInfo(): void {
		const body = this.body;
		const info = this.info;
		if (!body || !info) return;
		body.empty();
		body.createDiv({
			cls: "ct-info",
			text: tr(
				`Проект «${info.projectName}», владелец @${info.ownerLogin}, ваша роль: ${roleName(info.role as never)}.`,
				`Project "${info.projectName}", owner @${info.ownerLogin}, your role: ${roleName(info.role as never)}.`,
			),
		});
		const { session } = this.plugin;
		new Setting(body)
			.setName(tr("Папка в вашем vault", "Folder in your vault"))
			.setDesc(tr("Сюда лягут файлы проекта. Её можно переименовать позже, но не внутри другого проекта.", "Project files will be placed here. Must not overlap another project."))
			.addText((text) => text.setValue(this.folder).onChange((v) => (this.folder = v)));
		if (!session.loggedIn) {
			if (info.guestAllowed) {
				new Setting(body).setName(tr("Ваше имя (гостевой вход)", "Your name (guest sign-in)")).addText((t) => {
					t.setPlaceholder(tr("Как вас назвать", "What to call you")).setValue(this.guestName).onChange((v) => (this.guestName = v));
					onEnter(t.inputEl, guard(() => this.joinAsGuest(), tr("Не удалось присоединиться", "Could not join")));
				});
			}
			const row = body.createDiv({ cls: "ct-row" });
			if (session.config?.githubEnabled) {
				button(row, tr("Войти через GitHub", "Sign in with GitHub"), () => new DeviceLoginModal(this.plugin).open());
			}
			if (info.guestAllowed) {
				button(row, tr("Войти гостем и присоединиться", "Join as a guest"), guard(() => this.joinAsGuest(), tr("Не удалось присоединиться", "Could not join")), "mod-cta");
			}
			if (!session.config?.githubEnabled && !info.guestAllowed) {
				body.createDiv({ cls: "ct-warn", text: tr("На сервере не включён вход. Обратитесь к владельцу.", "Sign-in is not enabled on the server. Ask the owner.") });
			}
			return;
		}
		const row = body.createDiv({ cls: "ct-row" });
		button(row, tr("Присоединиться", "Join"), guard(() => this.join(), tr("Не удалось присоединиться", "Could not join")), "mod-cta");
	}

	private async join(): Promise<void> {
		const root = normalizeRootFolder(this.folder);
		if (root === null) throw new Error(tr("Недопустимый путь к папке.", "Invalid folder path."));
		const problem = this.plugin.projects.validateRoot(root);
		if (problem) throw new Error(problem);
		if (!(await confirmJoinIntoFolder(this.app, root, this.info?.role ?? "editor"))) return;
		const accepted = await this.plugin.session.api.acceptLink(this.code);
		const project = unwrap<{ id: string; name: string }>(accepted, "project");
		const role = (unwrap<string>(accepted, "role") || this.info?.role || "editor") as "owner" | "editor" | "viewer";
		await this.plugin.projects.join({ id: project.id, name: project.name, role }, root);
		new Notice(tr(`Вы в проекте «${project.name}». Файлы появятся в «${root || "корне vault"}».`, `You joined "${project.name}". Files appear in "${root || "the vault root"}".`));
		this.close();
		this.plugin.openPanel();
	}

	private async joinAsGuest(): Promise<void> {
		const name = this.guestName.trim();
		if (!name) throw new Error(tr("Введите имя.", "Enter a name."));
		const root = normalizeRootFolder(this.folder);
		if (root === null) throw new Error(tr("Недопустимый путь к папке.", "Invalid folder path."));
		const problem = this.plugin.projects.validateRoot(root);
		if (problem) throw new Error(problem);
		if (!(await confirmJoinIntoFolder(this.app, root, this.info?.role ?? "editor"))) return;
		await this.plugin.session.guestLogin(this.code, name);
		const guestInfo = await this.plugin.session.api.listProjects();
		const project = guestInfo[0];
		if (!project) throw new Error(tr("Проект не найден для гостя.", "No project found for the guest."));
		await this.plugin.projects.join({ id: project.id, name: project.name, role: project.role as never }, root);
		this.close();
		this.plugin.openPanel();
	}

	onClose(): void {
		this.offSession?.();
		this.offSession = null;
		this.contentEl.empty();
	}
}

/** Choose a folder for a project that was offered through a direct invitation. */
export class AcceptInvitationModal extends Modal {
	private plugin: CanvoyagePlugin;
	private invitation: { id: string; project: { id: string; name: string }; from: { login: string; name: string }; role: string };
	private folder: string;

	constructor(plugin: CanvoyagePlugin, invitation: AcceptInvitationModal["invitation"]) {
		super(plugin.app);
		this.plugin = plugin;
		this.invitation = invitation;
		const base = plugin.data.settings.defaultJoinFolder;
		this.folder = `${base ? base + "/" : ""}${safeFolderName(invitation.project.name)}`;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal");
		const inv = this.invitation;
		contentEl.createEl("h3", { text: tr(`Приглашение в «${inv.project.name}»`, `Invitation to "${inv.project.name}"`) });
		contentEl.createDiv({
			cls: "ct-info",
			text: tr(`От @${inv.from.login}. Ваша роль: ${roleName(inv.role as never)}.`, `From @${inv.from.login}. Your role: ${roleName(inv.role as never)}.`),
		});
		new Setting(contentEl).setName(tr("Папка в вашем vault", "Folder in your vault")).addText((t) => t.setValue(this.folder).onChange((v) => (this.folder = v)));
		const row = contentEl.createDiv({ cls: "ct-row" });
		button(
			row,
			tr("Принять", "Accept"),
			guard(async () => {
				const root = normalizeRootFolder(this.folder);
				if (root === null) throw new Error(tr("Недопустимый путь к папке.", "Invalid folder path."));
				const problem = this.plugin.projects.validateRoot(root);
				if (problem) throw new Error(problem);
				if (!(await confirmJoinIntoFolder(this.app, root, inv.role))) return;
				const accepted = await this.plugin.session.api.acceptInvitation(inv.id);
				const project = unwrap<{ id: string; name: string }>(accepted, "project");
				const role = (unwrap<string>(accepted, "role") || inv.role) as "owner" | "editor" | "viewer";
				await this.plugin.projects.join({ id: project.id, name: project.name, role }, root);
				this.close();
				this.plugin.openPanel();
			}, tr("Не удалось принять приглашение", "Could not accept the invitation")),
			"mod-cta",
		);
		button(
			row,
			tr("Отклонить", "Decline"),
			guard(async () => {
				await this.plugin.session.api.declineInvitation(inv.id);
				this.close();
				this.plugin.refreshPanel();
			}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// Invite people
// ---------------------------------------------------------------------------------------------

export class InviteModal extends Modal {
	private plugin: CanvoyagePlugin;
	private runtime: ProjectRuntime;
	private role: "editor" | "viewer" = "editor";
	private guestAllowed = false;
	private ttlHours = 168;
	private maxUses = 10;
	private linkBox: HTMLElement | null = null;

	constructor(plugin: CanvoyagePlugin, runtime: ProjectRuntime) {
		super(plugin.app);
		this.plugin = plugin;
		this.runtime = runtime;
		// Without GitHub sign-in on the server a link only works for guests: allow them unless the owner switches it off.
		this.guestAllowed = plugin.session.config?.githubEnabled === false;
	}

	onOpen(): void {
		void this.render();
	}

	private get api(): ApiClient {
		return this.plugin.session.api;
	}

	private async render(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal");
		contentEl.createEl("h3", { text: tr(`Пригласить в «${this.runtime.link.name}»`, `Invite to "${this.runtime.link.name}"`) });
		new Setting(contentEl).setName(tr("Роль", "Role")).addDropdown((dd) => {
			dd.addOption("editor", roleName("editor"));
			dd.addOption("viewer", roleName("viewer"));
			dd.setValue(this.role);
			dd.onChange((v) => (this.role = v as "editor" | "viewer"));
		});

		contentEl.createEl("h4", { text: tr("Друзья", "Friends") });
		const friendsBox = contentEl.createDiv({ cls: "ct-list" });
		friendsBox.createDiv({ cls: "ct-muted", text: tr("Загружаю…", "Loading…") });
		try {
			const friends = await this.api.friends();
			friendsBox.empty();
			if (friends.friends.length === 0) {
				friendsBox.createDiv({ cls: "ct-muted", text: tr("Пока нет друзей. Добавьте их в панели Canvoyage или отправьте ссылку ниже.", "No friends yet. Add them in the Canvoyage panel or send the link below.") });
			}
			for (const item of friends.friends) {
				const row = friendsBox.createDiv({ cls: "ct-item" });
				avatar(row, item.user);
				row.createSpan({ text: ` ${item.user.name || item.user.login} (@${item.user.login})`, cls: "ct-grow" });
				button(
					row,
					tr("Пригласить", "Invite"),
					guard(async () => {
						await this.api.inviteFriend(this.runtime.link.projectId, item.user.login, this.role);
						new Notice(tr(`Приглашение отправлено: @${item.user.login}`, `Invitation sent to @${item.user.login}`));
					}, tr("Не удалось пригласить", "Could not invite")),
				);
			}
		} catch (error) {
			friendsBox.empty();
			friendsBox.createDiv({ cls: "ct-warn", text: errorText(error) });
		}

		contentEl.createEl("h4", { text: tr("Ссылка-приглашение", "Invite link") });
		new Setting(contentEl)
			.setName(tr("Срок действия", "Valid for"))
			.addDropdown((dd) => {
				dd.addOption("24", tr("1 день", "1 day"));
				dd.addOption("72", tr("3 дня", "3 days"));
				dd.addOption("168", tr("7 дней", "7 days"));
				dd.setValue(String(this.ttlHours));
				dd.onChange((v) => (this.ttlHours = Number(v)));
			})
			.addDropdown((dd) => {
				dd.addOption("1", tr("1 человек", "1 person"));
				dd.addOption("5", tr("до 5 человек", "up to 5 people"));
				dd.addOption("10", tr("до 10 человек", "up to 10 people"));
				dd.setValue(String(this.maxUses));
				dd.onChange((v) => (this.maxUses = Number(v)));
			});
		new Setting(contentEl)
			.setName(tr("Разрешить вход гостем (без GitHub)", "Allow guest sign-in (no GitHub)"))
			.setDesc(tr("Гость получит доступ только к этому проекту и только на время действия ссылки.", "A guest can only access this project and only while the link is valid."))
			.addToggle((t) => t.setValue(this.guestAllowed).onChange((v) => (this.guestAllowed = v)));
		const row = contentEl.createDiv({ cls: "ct-row" });
		button(row, tr("Создать ссылку", "Create link"), guard(() => this.createLink(), tr("Не удалось создать ссылку", "Could not create the link")), "mod-cta");
		this.linkBox = contentEl.createDiv({ cls: "ct-list" });
		await this.renderLinks().catch(() => undefined);
	}

	private async createLink(): Promise<void> {
		const created = await this.api.createLink(this.runtime.link.projectId, {
			role: this.role,
			ttlHours: this.ttlHours,
			maxUses: this.maxUses,
			guestAllowed: this.guestAllowed,
		});
		const link = unwrap<{ code: string; url: string; deepLink: string }>(created, "link");
		await copyText(link.deepLink || link.url);
		await this.renderLinks();
	}

	private async renderLinks(): Promise<void> {
		const box = this.linkBox;
		if (!box) return;
		const detail = await this.api.getProject(this.runtime.link.projectId);
		const links = (unwrap<Loose[]>(detail, "links") ?? []) as Loose[];
		box.empty();
		for (const l of links) {
			const row = box.createDiv({ cls: "ct-item" });
			const expires = typeof l.expiresAt === "number" ? validUntil(l.expiresAt) : "";
			row.createSpan({ cls: "ct-grow", text: `${roleName(l.role as never)} · ${String(l.uses ?? 0)}/${String(l.maxUses ?? "?")} · ${l.guestAllowed ? tr("гости", "guests") : "GitHub"} · ${expires}` });
			button(row, tr("Копировать", "Copy"), () => void copyText(String(l.deepLink || l.url)));
			button(
				row,
				tr("Отозвать", "Revoke"),
				guard(async () => {
					await this.api.deleteLink(this.runtime.link.projectId, String(l.code));
					await this.renderLinks();
				}),
			);
			// The link itself, to see it, select it or send it by hand.
			const field = box.createEl("input", { type: "text", cls: "ct-input ct-link-field" });
			field.value = String(l.deepLink || l.url);
			field.readOnly = true;
			field.addEventListener("focus", () => field.select?.());
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------------------------

export class MembersModal extends Modal {
	private plugin: CanvoyagePlugin;
	private runtime: ProjectRuntime;

	constructor(plugin: CanvoyagePlugin, runtime: ProjectRuntime) {
		super(plugin.app);
		this.plugin = plugin;
		this.runtime = runtime;
	}

	onOpen(): void {
		void this.render();
	}

	private async render(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal");
		contentEl.createEl("h3", { text: tr(`Участники «${this.runtime.link.name}»`, `Members of "${this.runtime.link.name}"`) });
		const box = contentEl.createDiv({ cls: "ct-list" });
		box.createDiv({ cls: "ct-muted", text: tr("Загружаю…", "Loading…") });
		const api = this.plugin.session.api;
		const projectId = this.runtime.link.projectId;
		try {
			const detail = await api.getProject(projectId);
			const iAmOwner = unwrap<string>(detail, "role") === "owner" || this.runtime.conn.role === "owner";
			const members = (unwrap<Loose[]>(detail, "members") ?? []) as Loose[];
			box.empty();
			for (const m of members) {
				const user = m.user as { login: string; name: string; color: string; avatarUrl?: string; id: string };
				const row = box.createDiv({ cls: "ct-item" });
				avatar(row, user);
				row.createSpan({ cls: "ct-grow", text: ` ${nameWithHandle(user)}${m.online ? " ●" : ""}` });
				if (m.role === "owner" || !iAmOwner) {
					chip(row, roleName(m.role as never));
					continue;
				}
				const select = row.createEl("select", { cls: "dropdown" });
				for (const r of ["editor", "viewer"] as const) {
					const option = select.createEl("option", { text: roleName(r), value: r });
					if (m.role === r) option.selected = true;
				}
				select.addEventListener(
					"change",
					guard(async () => {
						await api.setMemberRole(projectId, user.login, select.value as "editor" | "viewer");
						new Notice(tr("Роль изменена.", "Role changed."));
					}),
				);
				button(
					row,
					tr("Исключить", "Remove"),
					guard(async () => {
						if (!(await confirmDialog(this.app, tr(`Исключить @${user.login} из проекта?`, `Remove @${user.login} from the project?`)))) return;
						await api.kickMember(projectId, user.login);
						await this.render();
					}),
				);
			}
			const invitations = (unwrap<Loose[]>(detail, "invitations") ?? []) as Loose[];
			if (iAmOwner && invitations.length > 0) {
				contentEl.createEl("h4", { text: tr("Ожидают ответа", "Pending invitations") });
				for (const inv of invitations) {
					const row = contentEl.createDiv({ cls: "ct-item" });
					const invitee = (inv.user ?? inv.to) as { login?: string } | undefined;
					row.createSpan({ cls: "ct-grow", text: `@${invitee?.login ?? "?"} · ${roleName(inv.role as never)}` });
					button(
						row,
						tr("Отменить", "Cancel"),
						guard(async () => {
							await api.cancelInvitation(projectId, String(inv.id));
							await this.render();
						}),
					);
				}
			}
		} catch (error) {
			box.empty();
			box.createDiv({ cls: "ct-warn", text: errorText(error) });
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// History of the active file
// ---------------------------------------------------------------------------------------------

export class HistoryModal extends Modal {
	private plugin: CanvoyagePlugin;
	private runtime: ProjectRuntime;
	private file: TFile;
	private preview: HTMLElement | null = null;

	constructor(plugin: CanvoyagePlugin, runtime: ProjectRuntime, file: TFile) {
		super(plugin.app);
		this.plugin = plugin;
		this.runtime = runtime;
		this.file = file;
	}

	onOpen(): void {
		void this.render();
	}

	private docId(): string | null {
		const rel = this.runtime.sync.toProjectPath(this.file.path);
		if (!rel) return null;
		const entry = this.runtime.sync.index.findByPath(rel);
		return entry && (entry.kind === "md" || entry.kind === "canvas") ? entry.id : null;
	}

	private async render(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal", "ct-wide");
		contentEl.createEl("h3", { text: tr(`История: ${this.file.name}`, `History: ${this.file.name}`) });
		const docId = this.docId();
		if (!docId) {
			contentEl.createDiv({ cls: "ct-warn", text: tr("Для этого файла история недоступна.", "No history for this file.") });
			return;
		}
		const api = this.plugin.session.api;
		const projectId = this.runtime.link.projectId;
		const row = contentEl.createDiv({ cls: "ct-row" });
		button(
			row,
			tr("Сохранить снимок сейчас", "Save a snapshot now"),
			guard(async () => {
				const label = await promptDialog(this.app, tr("Название снимка (необязательно)", "Snapshot label (optional)"), "");
				if (label === null) return;
				await api.snapshot(projectId, docId, label || undefined);
				new Notice(tr("Снимок сохранён.", "Snapshot saved."));
				await this.render();
			}),
		);
		const list = contentEl.createDiv({ cls: "ct-list" });
		this.preview = contentEl.createDiv({ cls: "ct-preview" });
		list.createDiv({ cls: "ct-muted", text: tr("Загружаю…", "Loading…") });
		try {
			const versions = (await api.history(projectId, docId)) as unknown as Loose[];
			list.empty();
			if (versions.length === 0) list.createDiv({ cls: "ct-muted", text: tr("Снимков пока нет: они появляются после правок.", "No snapshots yet: they appear after edits.") });
			for (const v of versions) {
				const item = list.createDiv({ cls: "ct-item" });
				const by = v.by as { name?: string; login?: string } | undefined;
				item.createSpan({
					cls: "ct-grow",
					text: `${new Date(Number(v.createdAt)).toLocaleString()} · ${timeAgo(Number(v.createdAt))}${by ? ` · ${by.name || by.login}` : ""}${v.label ? ` · «${String(v.label)}»` : ""}`,
				});
				button(item, tr("Посмотреть", "Preview"), guard(() => this.show(docId, String(v.id))));
			}
		} catch (error) {
			list.empty();
			list.createDiv({ cls: "ct-warn", text: errorText(error) });
		}
	}

	private async show(docId: string, versionId: string): Promise<void> {
		const preview = this.preview;
		if (!preview) return;
		preview.empty();
		const content = (await this.plugin.session.api.historyVersion(this.runtime.link.projectId, docId, versionId)) as unknown as Loose;
		const head = preview.createDiv({ cls: "ct-row" });
		if (content.kind === "md") {
			const text = String(content.text ?? "");
			preview.createEl("pre", { text: text.length > 20000 ? text.slice(0, 20000) + "\n…" : text });
			button(head, tr("Восстановить эту версию", "Restore this version"), guard(() => this.restoreMarkdown(text)), "mod-warning");
		} else {
			const data = content.data as CanvasJson;
			const texts = data.nodes.filter((n) => n.type === "text").map((n) => `• ${String(n.text ?? "").split("\n")[0].slice(0, 80)}`);
			preview.createEl("pre", { text: `${tr("Карточек", "Nodes")}: ${data.nodes.length}, ${tr("связей", "edges")}: ${data.edges.length}\n${texts.slice(0, 60).join("\n")}` });
			button(head, tr("Восстановить эту версию", "Restore this version"), guard(() => this.restoreCanvas(data)), "mod-warning");
		}
	}

	private async restoreMarkdown(text: string): Promise<void> {
		if (!(await confirmDialog(this.app, tr("Заменить текущий текст выбранной версией? Текущая версия останется в истории.", "Replace the current text with this version? The current version stays in the history.")))) return;
		const sync = this.runtime.sync.markdown(this.file.path);
		if (!sync || !sync.canWrite) throw new Error(tr("Нет прав на изменение этого файла.", "You cannot change this file."));
		await this.plugin.session.api.snapshot(this.runtime.link.projectId, this.docId() as string, tr("до восстановления", "before restore")).catch(() => undefined);
		setYTextContent(sync.ytext, text, ORIGIN_VIEW);
		new Notice(tr("Версия восстановлена.", "Version restored."));
		this.close();
	}

	private async restoreCanvas(data: CanvasJson): Promise<void> {
		if (!(await confirmDialog(this.app, tr("Заменить доску выбранной версией? Текущая версия останется в истории.", "Replace the canvas with this version? The current version stays in the history.")))) return;
		const sync = this.runtime.sync.canvas(this.file.path);
		if (!sync || !sync.canWrite) throw new Error(tr("Нет прав на изменение этого файла.", "You cannot change this file."));
		await this.plugin.session.api.snapshot(this.runtime.link.projectId, this.docId() as string, tr("до восстановления", "before restore")).catch(() => undefined);
		// Not ORIGIN_VIEW: changes with that origin are the open view's own saves and are not echoed back to it,
		// but a restored version has to reach the open canvas.
		applyCanvasData(sync.ydoc, data, ORIGIN_ENGINE, { by: this.plugin.session.user?.id });
		new Notice(tr("Версия восстановлена.", "Version restored."));
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// Sync status of a project
// ---------------------------------------------------------------------------------------------

export class StatusModal extends Modal {
	private runtime: ProjectRuntime;

	constructor(app: App, runtime: ProjectRuntime) {
		super(app);
		this.runtime = runtime;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("ct-modal", "ct-wide");
		const sync = this.runtime.sync;
		contentEl.createEl("h3", { text: tr(`Состояние «${this.runtime.link.name}»`, `Status of "${this.runtime.link.name}"`) });
		const progress = sync.blobProgress();
		contentEl.createDiv({
			cls: "ct-muted",
			text: tr(
				`Вложения: загружается ${progress.uploading}, скачивается ${progress.downloading}, в очереди ${progress.queued}, с ошибкой ${progress.failed}.`,
				`Attachments: uploading ${progress.uploading}, downloading ${progress.downloading}, queued ${progress.queued}, failed ${progress.failed}.`,
			),
		});
		const issues = sync.issues();
		if (issues.length > 0) {
			contentEl.createEl("h4", { text: tr("Проблемы", "Issues") });
			for (const issue of issues.slice(-30).reverse()) {
				contentEl.createDiv({ cls: issue.level === "error" ? "ct-warn" : "ct-muted", text: `${issue.path ? issue.path + ": " : ""}${issue.message}` });
			}
		}
		const odd = sync.statuses().filter((s) => s.state !== "synced");
		contentEl.createEl("h4", { text: tr("Файлы, которые ещё не синхронизированы", "Files that are not in sync") });
		if (odd.length === 0) contentEl.createDiv({ cls: "ct-muted", text: tr("Всё синхронизировано.", "Everything is in sync.") });
		for (const s of odd.slice(0, 100)) contentEl.createDiv({ text: `${s.state} · ${s.path}${s.detail ? " · " + s.detail : ""}` });
		const row = contentEl.createDiv({ cls: "ct-row" });
		button(row, tr("Синхронизировать сейчас", "Sync now"), guard(() => sync.syncNow()), "mod-cta");
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

// ---------------------------------------------------------------------------------------------
// Small dialogs
// ---------------------------------------------------------------------------------------------

/** Presses `run` when Enter is pressed in a one-line field. */
function onEnter(input: HTMLInputElement, run: () => void): void {
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			run();
		}
	});
}

export function confirmDialog(app: App, message: string, yesClass = "mod-warning"): Promise<boolean> {
	return new Promise((resolve) => {
		const modal = new Modal(app);
		let answered = false;
		modal.contentEl.addClass("ct-modal");
		modal.contentEl.createDiv({ text: message, cls: "ct-confirm-text" });
		const row = modal.contentEl.createDiv({ cls: "ct-row" });
		button(
			row,
			tr("Да", "Yes"),
			() => {
				answered = true;
				resolve(true);
				modal.close();
			},
			yesClass,
		);
		button(row, tr("Нет", "No"), () => modal.close());
		modal.onClose = () => {
			if (!answered) resolve(false);
		};
		modal.open();
	});
}

export function promptDialog(app: App, message: string, initial: string): Promise<string | null> {
	return new Promise((resolve) => {
		const modal = new Modal(app);
		let value = initial;
		let answered = false;
		modal.contentEl.addClass("ct-modal");
		modal.contentEl.createDiv({ text: message });
		const ok = () => {
			answered = true;
			resolve(value.trim());
			modal.close();
		};
		new Setting(modal.contentEl).addText((t) => {
			t.setValue(initial).onChange((v) => (value = v));
			onEnter(t.inputEl, ok);
		});
		const row = modal.contentEl.createDiv({ cls: "ct-row" });
		button(row, "OK", ok, "mod-cta");
		button(row, tr("Отмена", "Cancel"), () => modal.close());
		modal.onClose = () => {
			if (!answered) resolve(null);
		};
		modal.open();
	});
}
