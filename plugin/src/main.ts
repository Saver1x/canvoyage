import { MarkdownView, Modal, Notice, Plugin, TFile, apiVersion, type WorkspaceLeaf } from "obsidian";
import { PLUGIN_NAME, PROTOCOL_ACTION, RIBBON_ICON, VIEW_TYPE_PANEL, DB_NAME } from "./brand.ts";
import { systemClock } from "./core/clock.ts";
import { consoleLogger } from "./core/log.ts";
import { createIdbDocStore } from "./core/store/idb-store.ts";
import type { DocStore, Logger } from "./core/types.ts";
import { CanvasBinder, inspectCanvasInternals, type CanvasViewBinding } from "./obsidian/canvas-binder.ts";
import { ObsidianHost } from "./obsidian/host.ts";
import { setLanguage, tr } from "./obsidian/lang.ts";
import { probeEmbeddedHosting } from "./obsidian/host/probe.ts";
import { MarkdownBinder } from "./obsidian/markdown-binder.ts";
import { ProjectManager } from "./obsidian/projects.ts";
import { Session } from "./obsidian/session.ts";
import { UpdateReminder } from "./obsidian/update.ts";
import { normalizeData, type PluginData } from "./obsidian/settings.ts";
import { PanelView } from "./obsidian/ui/panel.ts";
import { HistoryModal, JoinModal, ShareFolderModal, confirmDialog } from "./obsidian/ui/modals.ts";
import { CanvoyageSettingTab } from "./obsidian/ui/settings-tab.ts";
import { reportError } from "./obsidian/ui/util.ts";
import { vaultKey } from "./obsidian/vault-key.ts";
import { Patcher, checkCanvasInternals, iterateCanvasViews } from "./vendor/relay/index.ts";

export default class CanvoyagePlugin extends Plugin {
	data: PluginData = normalizeData(null);
	host!: ObsidianHost;
	store!: DocStore;
	log!: Logger;
	session!: Session;
	projects!: ProjectManager;
	updates!: UpdateReminder;
	canvasBinder!: CanvasBinder;
	markdownBinder!: MarkdownBinder;
	private statusEl: HTMLElement | null = null;
	private refreshTimer: number | null = null;
	private boundForPanel: CanvasViewBinding | null = null;
	private unloaded = false;

	async onload(): Promise<void> {
		const stored = await this.loadData();
		const firstRun = stored === null || stored === undefined;
		this.data = normalizeData(stored);
		setLanguage(this.data.settings.language);
		const verbose = () => this.data.settings.debug;
		const base = consoleLogger("[canvoyage]");
		this.log = {
			debug: (...args) => verbose() && base.debug(...args),
			info: (...args) => base.info(...args),
			warn: (...args) => base.warn(...args),
			error: (...args) => base.error(...args),
		};
		// IndexedDB is shared by every vault of this Obsidian: each vault gets its own database so shared documents never mix.
		this.store = createIdbDocStore(`${DB_NAME}-${vaultKey(this.app)}`);
		this.host = new ObsidianHost(this.app);
		this.session = new Session(this);
		this.projects = new ProjectManager(this);
		this.updates = new UpdateReminder(this);
		this.canvasBinder = new CanvasBinder({
			app: this.app,
			host: this.host,
			log: this.log,
			requestRefresh: () => this.scheduleRefresh(),
			settings: () => this.data.settings,
			presenceUser: () => this.session.presenceUser(),
			runtimeForPath: (path) => this.projects.runtimeForPath(path),
		});
		this.markdownBinder = new MarkdownBinder({
			app: this.app,
			log: this.log,
			presenceUser: () => this.session.presenceUser(),
			runtimeForPath: (path) => this.projects.runtimeForPath(path),
			requestRefresh: () => this.scheduleRefresh(),
		});

		this.registerEditorExtension(this.markdownBinder.extension);
		this.registerView(VIEW_TYPE_PANEL, (leaf) => new PanelView(leaf, this));
		this.addSettingTab(new CanvoyageSettingTab(this));
		this.addRibbonIcon(RIBBON_ICON, PLUGIN_NAME, () => this.openPanel());
		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("ct-status");
		this.statusEl.addEventListener("click", () => this.openPanel());
		this.registerCommands();
		this.registerProtocol();

		// When the network comes back, reconnect at once instead of waiting for the backoff timer.
		this.registerDomEvent(window, "online", () => {
			for (const rt of this.projects.runtimes_()) rt.conn.reconnectNow();
		});
		const rebind = () => this.scheduleRefresh();
		this.registerEvent(this.app.workspace.on("layout-change", rebind));
		this.registerEvent(this.app.workspace.on("file-open", rebind));
		this.registerEvent(this.app.workspace.on("active-leaf-change", rebind));
		this.registerInterval(window.setInterval(rebind, 3000));
		this.register(this.projects.onChange(() => { this.updateStatus(); this.scheduleRefresh(); }));
		this.register(
			this.session.onChange(() => {
				this.updateStatus();
				// Sign-in starts the linked projects of this server; sign-out or an expired session stops them.
				if (this.session.loggedIn) void this.projects.startAll().catch((error) => this.log.error("startAll failed", error));
				else void this.projects.stopAll().catch((error) => this.log.error("stopAll failed", error));
			}),
		);
		this.applySettings();
		this.updateStatus();

		// Vault events registered before the layout is ready would replay every file as "create".
		this.app.workspace.onLayoutReady(() => {
			// A look at the latest release on GitHub: not at once at start-up, then every few hours (it only goes out once a day).
			// (If Obsidian turned the plugin off before the layout was ready, no timer is started: nothing would stop it.)
			// The very first time, show the panel: the ribbon (with our icon) is hidden by default in new Obsidian versions.
			if (firstRun && !this.unloaded) void this.welcome().catch((error) => this.log.warn("could not open the panel", error));
			if (!this.unloaded) {
				const first = window.setTimeout(() => void this.updates.maybeCheck().catch(() => undefined), 20000);
				this.register(() => window.clearTimeout(first));
				this.registerInterval(window.setInterval(() => void this.updates.maybeCheck().catch(() => undefined), 6 * 60 * 60 * 1000));
			}
			void (async () => {
				try {
					await this.session.init();
					await this.projects.startAll();
				} catch (error) {
					this.log.error("startup failed", error);
				}
				this.scheduleRefresh();
				this.updateStatus();
			})();
		});
	}

	async onunload(): Promise<void> {
		this.unloaded = true;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.canvasBinder?.destroyAll();
		this.markdownBinder?.destroyAll();
		Patcher.destroy();
		await this.projects?.stopAll();
		await this.store?.close().catch(() => undefined);
		// The panel leaf is left alone on purpose: Obsidian restores views of an updated plugin by itself.
	}

	async saveData(): Promise<void> {
		await super.saveData(this.data);
	}

	/** Re-read settings that affect running parts. */
	applySettings(): void {
		setLanguage(this.data.settings.language);
		document.body.classList.toggle("ct-hide-cursors", !this.data.settings.showCursors);
		this.canvasBinder?.setEnabled(this.data.settings.canvasMode === "live");
		this.canvasBinder?.publishUser();
		this.markdownBinder?.publishUsers();
		this.refreshPanel();
		this.updateStatus();
	}

	async changeServer(url: string): Promise<void> {
		await this.projects.stopAll();
		await this.session.setServerUrl(url);
		await this.projects.startAll();
		this.refreshPanel();
	}

	private scheduleRefresh(): void {
		if (this.unloaded || this.refreshTimer !== null) return;
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			if (this.unloaded) return;
			try {
				this.canvasBinder.refresh();
				this.markdownBinder.refresh();
				// The panel offers "Follow" only while a shared canvas is bound: tell it when that changes (binding happens after the panel drew).
				const binding = this.canvasBinder.activeBinding();
				if (binding !== this.boundForPanel) {
					this.boundForPanel = binding;
					this.refreshPanel();
				}
			} catch (error) {
				this.log.error("refresh failed", error);
			}
		}, 250);
	}

	// ---------------------------------------------------------------------------------------------
	// panel and status
	// ---------------------------------------------------------------------------------------------

	/** First start: the panel opens by itself and says where it is. Saving once makes sure this happens only one time. */
	private async welcome(): Promise<void> {
		await this.openPanel();
		new Notice(tr("Canvoyage: панель открыта справа. Прислали приглашение — нажмите «Присоединиться по ссылке».", "Canvoyage: the panel is on the right. Got an invite? Press \"Join by link\"."), 10000);
		await this.saveData();
	}

	async openPanel(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_PANEL)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: VIEW_TYPE_PANEL, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	refreshPanel(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PANEL)) {
			if (leaf.view instanceof PanelView) leaf.view.schedule();
		}
	}

	private updateStatus(): void {
		const el = this.statusEl;
		if (!el) return;
		const runtimes = this.projects.runtimes_();
		if (!this.session.serverUrl || !this.session.loggedIn || runtimes.length === 0) {
			el.setText("");
			el.style.display = "none";
			return;
		}
		el.style.display = "";
		const online = runtimes.filter((r) => r.conn.status === "online");
		const others = new Set<string>();
		for (const rt of online) for (const u of rt.conn.roster) if (u.id !== this.session.user?.id) others.add(u.id);
		const dot = online.length === runtimes.length ? "●" : online.length > 0 ? "◐" : "○";
		el.setText(`${dot} ${PLUGIN_NAME}${others.size > 0 ? ` · ${others.size}` : ""}`);
		el.title =
			online.length === 0
				? tr("Canvoyage: нет связи с сервером", "Canvoyage: not connected")
				: tr(`Canvoyage: на связи, участников онлайн: ${others.size}`, `Canvoyage: connected, ${others.size} other(s) online`);
		el.toggleClass("ct-offline", online.length === 0);
	}

	// ---------------------------------------------------------------------------------------------
	// commands and links
	// ---------------------------------------------------------------------------------------------

	private registerCommands(): void {
		this.addCommand({ id: "open-panel", name: tr("Открыть панель", "Open panel"), callback: () => void this.openPanel() });
		this.addCommand({
			id: "share-folder",
			name: tr("Поделиться папкой…", "Share a folder…"),
			callback: () => {
				if (!this.session.loggedIn) return void new Notice(tr("Сначала войдите в Canvoyage (панель → Войти).", "Sign in first (panel → Sign in)."));
				new ShareFolderModal(this, this.app.workspace.getActiveFile()?.parent?.path === "/" ? "" : this.app.workspace.getActiveFile()?.parent?.path).open();
			},
		});
		this.addCommand({ id: "join", name: tr("Присоединиться по ссылке…", "Join by link…"), callback: () => new JoinModal(this).open() });
		this.addCommand({
			id: "file-history",
			name: tr("История текущего файла", "History of the current file"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const runtime = file ? this.projects.runtimeForPath(file.path) : null;
				if (!file || !runtime || (file.extension !== "md" && file.extension !== "canvas")) return false;
				if (!checking) new HistoryModal(this, runtime, file).open();
				return true;
			},
		});
		this.addCommand({
			id: "sync-now",
			name: tr("Синхронизировать сейчас", "Sync now"),
			callback: () => {
				for (const rt of this.projects.runtimes_()) void rt.sync.syncNow().catch((e) => reportError(e));
				new Notice(tr("Проверяю все проекты…", "Checking all projects…"));
			},
		});
		this.addCommand({
			id: "ping",
			name: tr("Указка: показать всем это место на доске", "Ping: show everyone this spot on the canvas"),
			checkCallback: (checking) => {
				const binding = this.canvasBinder.activeBinding();
				if (!binding) return false;
				if (!checking && !binding.ping()) new Notice(tr("Наведите курсор на доску и повторите.", "Move the pointer over the canvas and try again."));
				return true;
			},
		});
		this.addCommand({
			id: "stop-following",
			name: tr("Перестать следовать за участником", "Stop following"),
			callback: () => {
				for (const b of this.canvasBinder.all()) b.follow(null);
				this.refreshPanel();
			},
		});
		this.addCommand({
			id: "gather-outside-files",
			name: tr("Собрать файлы доски из других папок в общую папку", "Gather the board's files from other folders into the shared folder"),
			checkCallback: (checking) => {
				const binding = this.canvasBinder.activeBinding();
				if (!binding) return false;
				if (!checking) void this.gatherOutsideFiles(binding);
				return true;
			},
		});
		this.addCommand({ id: "diagnostics", name: tr("Диагностика", "Diagnostics"), callback: () => this.runDiagnostics() });
	}

	/**
	 * Cards of the open board that point at files outside the shared folder are invisible to the others. Pasted pictures are copied
	 * automatically; anything older is copied only here, on request, and only for cards this person made. Originals are never moved.
	 */
	private async gatherOutsideFiles(binding: NonNullable<ReturnType<CanvasBinder["activeBinding"]>>): Promise<void> {
		try {
			const files = binding.listOutsideFiles();
			if (files.length === 0) {
				new Notice(tr("На этой доске нет ваших карточек с файлами из других папок.", "There are no cards of yours on this board that point at files in other folders."));
				return;
			}
			// Name the files: once copied into the project they are visible to everyone in it.
			const shown = files.slice(0, 8).map((path) => `• ${path}`).join("\n");
			const more = files.length > 8 ? `\n… +${files.length - 8}` : "";
			const ok = await confirmDialog(
				this.app,
				tr(
					`Скопировать эти файлы (${files.length}) из других папок в общую папку проекта?\n\n${shown}${more}\n\nОригиналы останутся на месте, карточки будут указывать на копии, и все участники проекта увидят эти файлы.`,
					`Copy these ${files.length} file(s) from other folders into the project folder?\n\n${shown}${more}\n\nThe originals stay where they are, the cards will point at the copies, and everyone in the project will see these files.`,
				),
			);
			if (!ok) return;
			await binding.adoptAllOutsideFiles();
		} catch (error) {
			reportError(error);
		}
	}

	private registerProtocol(): void {
		this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => {
			if (params.op !== "join" || !params.code) {
				new Notice(tr("Неизвестная ссылка Canvoyage.", "Unknown Canvoyage link."));
				return;
			}
			const server = params.server ? `&server=${encodeURIComponent(params.server)}` : "";
			new JoinModal(this, `obsidian://${PROTOCOL_ACTION}?op=join&code=${encodeURIComponent(params.code)}${server}`).open();
		});
	}

	// ---------------------------------------------------------------------------------------------
	// diagnostics
	// ---------------------------------------------------------------------------------------------

	runDiagnostics(): void {
		const lines: string[] = [];
		lines.push(`${PLUGIN_NAME} ${this.manifest.version}`);
		lines.push(`Obsidian API: ${apiVersion}`);
		lines.push(`${tr("Сервер", "Server")}: ${this.session.serverUrl || tr("не задан", "not set")} (${this.session.config ? "ok" : this.session.configError ?? "?"})`);
		lines.push(`${tr("Вход", "Signed in")}: ${this.session.loggedIn ? "✔ " + this.session.user?.login : "✘"}`);
		for (const rt of this.projects.runtimes_()) {
			lines.push(`${tr("Проект", "Project")} «${rt.link.name}»: ${rt.conn.status}, ${rt.sync.state}, ${tr("роль", "role")} ${rt.conn.role ?? "?"}`);
		}
		let canvasChecked = false;
		iterateCanvasViews(this.app.workspace, (view) => {
			canvasChecked = true;
			lines.push(`${tr("Доска", "Canvas")} ${view.file?.path ?? "?"}:`);
			for (const check of inspectCanvasInternals(view.canvas)) lines.push(`  ${check.ok ? "✔" : "✘"} ${check.name}`);
			const report = checkCanvasInternals(view.canvas);
			for (const problem of report.fatal) lines.push(`  ✘ ${tr("курсоры отключены", "cursors off")}: ${problem}`);
			for (const problem of report.degraded) lines.push(`  ! ${problem}`);
			if (report.fatal.length === 0 && report.degraded.length === 0) lines.push(`  ✔ ${tr("всё для курсоров на месте", "everything cursors need is present")}`);
		});
		if (!canvasChecked) lines.push(tr("Откройте любую доску (.canvas) и запустите диагностику ещё раз: проверю её внутренности.", "Open any canvas (.canvas) and run the diagnostics again: I will check its internals."));
		// The panel (which runs this) is often the active leaf: look at the note last used in the main area.
		const recent = this.app.workspace.getMostRecentLeaf()?.view;
		const active = recent instanceof MarkdownView ? recent : this.app.workspace.getActiveViewOfType(MarkdownView);
		lines.push(`${tr("Редактор заметок", "Note editor")}: ${active && (active.editor as unknown as { cm?: unknown }).cm ? "✔" : tr("(откройте заметку)", "(open a note)")}`);
		console.log("[canvoyage] diagnostics\n" + lines.join("\n"));
		const modal = new Modal(this.app);
		modal.contentEl.addClass("ct-modal", "ct-wide");
		modal.contentEl.createEl("h3", { text: tr("Диагностика", "Diagnostics") });
		modal.contentEl.createEl("pre", { text: lines.join("\n") });
		const hosting = modal.contentEl.createEl("pre", { text: tr("Хостинг внутри Obsidian: проверяю…", "Hosting inside Obsidian: checking…") });
		modal.open();
		void probeEmbeddedHosting(tr).then(
			(probe) => {
				hosting.setText(probe.join("\n"));
				console.log("[canvoyage] hosting probe\n" + probe.join("\n"));
			},
			(error: unknown) => hosting.setText(`${tr("Проверка хостинга не удалась", "The hosting probe failed")}: ${error instanceof Error ? error.message : String(error)}`),
		);
	}

	/** Used by tests and by the history dialog to find a vault file. */
	fileAt(path: string): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}
}
