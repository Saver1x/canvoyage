import { Notice, PluginSettingTab, Setting } from "obsidian";
import { PLUGIN_NAME } from "../../brand.ts";
import type CanvoyagePlugin from "../../main.ts";
import { setLanguage, tr } from "../lang.ts";
import { button, guard, isInsecureRemote, normalizeServerUrl } from "./util.ts";

export class CanvoyageSettingTab extends PluginSettingTab {
	private plugin: CanvoyagePlugin;

	constructor(plugin: CanvoyagePlugin) {
		super(plugin.app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const settings = this.plugin.data.settings;
		const save = async () => {
			await this.plugin.saveData();
			this.plugin.applySettings();
		};

		new Setting(containerEl).setName(PLUGIN_NAME).setHeading();

		const insecure = (url: string) => isInsecureRemote(url);
		let serverWarning: HTMLElement | null = null;
		const showServerWarning = (url: string) => {
			if (!serverWarning) return;
			serverWarning.style.display = url && insecure(url) ? "" : "none";
		};
		new Setting(containerEl)
			.setName(tr("Адрес сервера", "Server address"))
			.setDesc(tr("Например https://canvas.example.org. Если вам прислали ссылку-приглашение, адрес подставится сам.", "For example https://canvas.example.org. If you got an invite link, the address is filled in for you."))
			.addText((text) => {
				text.setPlaceholder("https://…").setValue(settings.serverUrl);
				text.inputEl.addEventListener("change", guard(async () => {
					const raw = text.getValue().trim();
					if (raw === "") {
						showServerWarning("");
						await this.plugin.changeServer("");
						return;
					}
					const url = normalizeServerUrl(raw);
					if (!url) throw new Error(tr("Неверный адрес сервера.", "Invalid server address."));
					showServerWarning(url);
					await this.plugin.changeServer(url);
				}));
			});
		serverWarning = containerEl.createDiv({
			cls: "ct-warn",
			text: tr(
				"Адрес без https: токен входа и содержимое заметок идут по сети открытым текстом, их видно всем, кто в этой сети. Это допустимо только для проверки у себя дома. Для друзей через интернет нужен https.",
				"The address does not use https: the sign-in token and the contents of notes travel in clear text, visible to anyone on the network. Acceptable only for a test at home. Friends over the internet need https.",
			),
		});
		showServerWarning(settings.serverUrl);

		new Setting(containerEl)
			.setName(tr("Язык интерфейса", "Interface language"))
			.addDropdown((dd) => {
				dd.addOption("auto", tr("Как в Obsidian", "Same as Obsidian"));
				dd.addOption("ru", "Русский");
				dd.addOption("en", "English");
				dd.setValue(settings.language);
				dd.onChange(async (value) => {
					settings.language = value as "auto" | "ru" | "en";
					setLanguage(settings.language);
					await save();
					this.display();
				});
			});

		new Setting(containerEl)
			.setName(tr("Имя для других участников", "Name shown to others"))
			.setDesc(tr("Пусто — имя вашего аккаунта.", "Empty: your account name."))
			.addText((text) =>
				text.setValue(settings.displayName).onChange(async (value) => {
					settings.displayName = value.slice(0, 60);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName(tr("Цвет курсора", "Cursor color"))
			.setDesc(tr("По умолчанию цвет подбирается по вашему аккаунту.", "By default the color is derived from your account."))
			.addColorPicker((picker) =>
				picker.setValue(settings.color || this.plugin.session.presenceUser()?.color || "#4c6ef5").onChange(async (value) => {
					settings.color = value;
					await save();
				}),
			)
			.addExtraButton((btn) =>
				btn.setIcon("reset").setTooltip(tr("Сбросить", "Reset")).onClick(async () => {
					settings.color = "";
					await save();
					this.display();
				}),
			);

		new Setting(containerEl)
			.setName(tr("Показывать курсоры других участников", "Show other people's cursors"))
			.addToggle((t) =>
				t.setValue(settings.showCursors).onChange(async (value) => {
					settings.showCursors = value;
					await save();
				}),
			);

		new Setting(containerEl)
			.setName(tr("Уведомления", "Notifications"))
			.setDesc(tr("Кто вошёл в проект, смена роли, проблемы синхронизации.", "Who joined, role changes, sync problems."))
			.addToggle((t) =>
				t.setValue(settings.toasts).onChange(async (value) => {
					settings.toasts = value;
					await save();
				}),
			);

		new Setting(containerEl)
			.setName(tr("Папка для чужих проектов по умолчанию", "Default folder for joined projects"))
			.addText((text) =>
				text.setValue(settings.defaultJoinFolder).onChange(async (value) => {
					settings.defaultJoinFolder = value.replace(/^\/+|\/+$/g, "");
					await save();
				}),
			);

		new Setting(containerEl)
			.setName(tr("Режим досок", "Canvas mode"))
			.setDesc(
				tr(
					"«Живой» подключается к открытой доске (курсоры, правка карточек). «Только файлы» — запасной режим, если после обновления Obsidian живой режим ведёт себя странно: доски синхронизируются как файлы.",
					"\"Live\" attaches to the open canvas (cursors, card editing). \"Files only\" is a fallback if live mode misbehaves after an Obsidian update: canvases sync as files.",
				),
			)
			.addDropdown((dd) => {
				dd.addOption("live", tr("Живой", "Live"));
				dd.addOption("file", tr("Только файлы", "Files only"));
				dd.setValue(settings.canvasMode);
				dd.onChange(async (value) => {
					settings.canvasMode = value as "live" | "file";
					await save();
				});
			});

		new Setting(containerEl)
			.setName(tr("Напоминать об обновлениях", "Remind me about updates"))
			.setDesc(
				tr(
					"Раз в сутки плагин смотрит на GitHub, вышла ли новая версия, и только напоминает: ничего не скачивает и не ставит. Обновляется плагин через Obsidian (Настройки → Сторонние плагины → Проверить обновления) или BRAT.",
					"Once a day the plugin looks on GitHub for a newer version and only reminds you: it downloads and installs nothing. Update the plugin through Obsidian (Settings → Community plugins → Check for updates) or BRAT.",
				),
			)
			.addToggle((t) =>
				t.setValue(settings.checkUpdates).onChange(async (value) => {
					settings.checkUpdates = value;
					await save();
				}),
			)
			.addButton((b) =>
				b.setButtonText(tr("Проверить сейчас", "Check now")).onClick(
					guard(async () => {
						const found = await this.plugin.updates.maybeCheck(true);
						new Notice(found ? tr(`Есть версия ${found.version}.`, `Version ${found.version} is available.`) : tr("Новее версии нет (или GitHub недоступен).", "No newer version (or GitHub is not reachable)."));
					}),
				),
			);
		new Setting(containerEl)
			.setName(tr("Подробный журнал в консоли", "Verbose console log"))
			.setDesc(tr("Включайте только при поиске проблем (Ctrl+Shift+I → Console).", "Only when troubleshooting (Ctrl+Shift+I → Console)."))
			.addToggle((t) =>
				t.setValue(settings.debug).onChange(async (value) => {
					settings.debug = value;
					await save();
				}),
			);

		new Setting(containerEl)
			.setName(tr("Диагностика", "Diagnostics"))
			.setDesc(tr("Проверяет, что внутренности Obsidian, с которыми работает плагин, на месте.", "Checks that the Obsidian internals the plugin relies on are present."))
			.addButton((b) => b.setButtonText(tr("Проверить", "Run")).onClick(() => this.plugin.runDiagnostics()));

		const about = containerEl.createDiv({ cls: "ct-muted" });
		about.setText(tr(`Версия ${this.plugin.manifest.version}. Код доски и курсоров основан на открытом плагине Relay (MIT).`, `Version ${this.plugin.manifest.version}. Canvas and cursor code is based on the open-source Relay plugin (MIT).`));
		const row = containerEl.createDiv({ cls: "ct-row" });
		button(row, tr("Открыть панель", "Open panel"), () => this.plugin.openPanel());
	}
}
