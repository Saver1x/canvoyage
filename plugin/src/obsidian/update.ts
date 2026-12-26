import { Notice } from "obsidian";
import { RELEASES_REPO } from "../brand.ts";
import { dueForCheck, fetchLatestRelease, isNewer } from "../core/update-check.ts";
import type { UpdateInfo } from "../core/update-check.ts";
import type { HttpTransport } from "../core/types.ts";
import type CanvoyagePlugin from "../main.ts";
import { obsidianTransport } from "./http.ts";
import { tr } from "./lang.ts";

/**
 * Reminds the person that a newer version of the plugin exists: at most one look at GitHub's latest release per day, one notice per
 * version, and a line in the panel. It never downloads or installs anything: Obsidian updates plugins itself (Settings -> Community
 * plugins -> Check for updates), BRAT updates the ones installed from GitHub, anything else is a manual download.
 */
export class UpdateReminder {
	constructor(
		private readonly plugin: CanvoyagePlugin,
		private readonly transport: HttpTransport = obsidianTransport,
	) {}

	/** The newer version that is known, or null. */
	info(): UpdateInfo | null {
		const state = this.plugin.data.updates;
		if (!state || state.latest === "" || !isNewer(state.latest, this.plugin.manifest.version)) return null;
		return { version: state.latest, url: state.url };
	}

	/** Looks at GitHub when it is due (or when `force` is set) and the setting is on. Returns the newer version, if any. */
	async maybeCheck(force = false): Promise<UpdateInfo | null> {
		const { data } = this.plugin;
		if (!data.settings.checkUpdates && !force) return this.info();
		const state = (data.updates ??= { checkedAt: 0, latest: "", url: "", notified: "" });
		if (!force && !dueForCheck(state.checkedAt, Date.now())) return this.info();
		const found = await fetchLatestRelease(this.transport, RELEASES_REPO);
		state.checkedAt = Date.now();
		if (found) {
			state.latest = found.version;
			state.url = found.url;
		}
		const available = this.info();
		if (available && state.notified !== available.version) {
			state.notified = available.version;
			if (data.settings.toasts || force) {
				new Notice(
					tr(
						`Canvoyage: вышла версия ${available.version} (у вас ${this.plugin.manifest.version}). Обновить: Настройки → Сторонние плагины → Проверить обновления.`,
						`Canvoyage: version ${available.version} is out (you have ${this.plugin.manifest.version}). Update: Settings → Community plugins → Check for updates.`,
					),
					12000,
				);
			}
		}
		await this.plugin.saveData().catch(() => undefined);
		this.plugin.refreshPanel();
		return available;
	}
}
