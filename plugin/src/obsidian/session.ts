import { Notice } from "obsidian";
import { colorForId, type PublicUser } from "../../../shared/protocol.ts";
import { ApiClient } from "../core/net/api.ts";
import { ApiError } from "../core/net/api-types.ts";
import { systemClock } from "../core/clock.ts";
import type { Unsub } from "../core/types.ts";
import type CanvoyagePlugin from "../main.ts";
import { obsidianTransport } from "./http.ts";
import { tr } from "./lang.ts";
import { shortHash, vaultKey } from "./vault-key.ts";

export type ServerConfig = Awaited<ReturnType<ApiClient["config"]>>;

export interface DeviceLoginHandle {
	userCode: string;
	verificationUri: string;
	/** Resolves after the user approved on GitHub and the session is stored; rejects on denial, expiry or cancel. */
	done: Promise<void>;
	cancel(): void;
}

/** Account state for the configured server: session token (kept in Obsidian's secret storage), user, server config. */
export class Session {
	token: string | null = null;
	user: PublicUser | null = null;
	config: ServerConfig | null = null;
	configError: string | null = null;
	api: ApiClient;
	private plugin: CanvoyagePlugin;
	private listeners = new Set<() => void>();
	/**
	 * Bumped whenever the account context is rebuilt (startup, another server). Answers that arrive for an older generation
	 * (a slow `me()`, a 401 for the previous server, a sign-in approved after the server was switched) are ignored.
	 */
	private generation = 0;

	constructor(plugin: CanvoyagePlugin) {
		this.plugin = plugin;
		this.api = this.makeApi(this.generation);
	}

	get serverUrl(): string {
		return this.plugin.data.settings.serverUrl;
	}

	get loggedIn(): boolean {
		return !!this.token && !!this.user;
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
				console.error("[canvoyage] session listener failed", error);
			}
		}
	}

	private makeApi(generation: number): ApiClient {
		return new ApiClient({
			baseUrl: this.serverUrl || "http://127.0.0.1:1",
			transport: obsidianTransport,
			getToken: () => (generation === this.generation ? this.token : null),
			onUnauthorized: () => {
				if (generation === this.generation) this.handleUnauthorized();
			},
			clock: systemClock,
			clientName: `canvoyage/${this.plugin.manifest.version}`,
		});
	}

	/**
	 * Obsidian's secret storage is shared by every vault of this Obsidian, so the id carries the vault and the server:
	 * two vaults (or two servers) never read or clear each other's token.
	 */
	private secretId(): string {
		return `ct-token-${vaultKey(this.plugin.app)}-${shortHash(this.serverUrl.toLowerCase())}`;
	}

	private loadToken(): string | null {
		const app = this.plugin.app;
		const id = this.secretId();
		try {
			const value = app.secretStorage.getSecret(id);
			if (value) return value;
		} catch {
			/* secret storage unavailable: fall through to local storage */
		}
		const fallback: unknown = app.loadLocalStorage(id);
		return typeof fallback === "string" && fallback ? fallback : null;
	}

	private storeToken(token: string | null): void {
		const app = this.plugin.app;
		const id = this.secretId();
		let secretOk = false;
		try {
			app.secretStorage.setSecret(id, token ?? "");
			secretOk = true;
		} catch {
			/* fall back to the per-vault local storage (not synced by Obsidian Sync) */
		}
		try {
			// The local-storage copy is a fallback only: it exists exactly when the secret storage could not be used.
			app.saveLocalStorage(id, secretOk ? null : token);
		} catch {
			/* nothing more can be done */
		}
	}

	private handleUnauthorized(): void {
		if (!this.token) return;
		this.token = null;
		this.storeToken(null);
		this.emit();
		if (this.plugin.data.settings.toasts) new Notice(tr("Сессия Canvoyage истекла: войдите снова.", "Canvoyage session expired: please sign in again."));
	}

	/** Called on startup and whenever the server URL changes. Never throws. */
	async init(): Promise<void> {
		const generation = ++this.generation;
		const api = this.makeApi(generation);
		this.api = api;
		this.token = this.serverUrl ? this.loadToken() : null;
		this.user = null;
		this.config = null;
		this.configError = null;
		if (!this.serverUrl) {
			this.emit();
			return;
		}
		await this.refreshConfig();
		if (generation !== this.generation) return;
		if (this.token) {
			try {
				const me = await api.me();
				if (generation !== this.generation) return;
				this.user = me.user;
				this.plugin.data.lastUser = me.user;
				this.plugin.data.lastUserServer = this.serverUrl;
				await this.plugin.saveData();
			} catch (error) {
				if (generation !== this.generation) return;
				if (!(error instanceof ApiError) || error.code !== "unauthorized") {
					// Offline or the server is down: keep the last known account of THIS server, sync works from the local store.
					const last = this.plugin.data.lastUser;
					this.user = last && this.plugin.data.lastUserServer === this.serverUrl ? last : null;
				}
			}
		}
		if (generation !== this.generation) return;
		this.emit();
	}

	async refreshConfig(): Promise<void> {
		const generation = this.generation;
		try {
			const config = await this.api.config();
			if (generation !== this.generation) return;
			this.config = config;
			this.configError = null;
		} catch (error) {
			if (generation !== this.generation) return;
			this.config = null;
			this.configError = error instanceof Error ? error.message : String(error);
		}
	}

	async setServerUrl(url: string): Promise<void> {
		// From this moment nothing the previous server answers (a late 401, a sign-in being approved) may touch the account state or the stored
		// token of the new one: the token id is derived from the server address, which is about to change.
		this.generation++;
		this.plugin.data.settings.serverUrl = url.trim().replace(/\/+$/, "");
		await this.plugin.saveData();
		await this.init();
	}

	/** The user as other people should see them: settings override name and color. */
	presenceUser(): PublicUser | null {
		if (!this.user) return null;
		const settings = this.plugin.data.settings;
		const color = settings.color || this.user.color || colorForId(this.user.id).color;
		return { ...this.user, name: settings.displayName || this.user.name || this.user.login, color };
	}

	private async finishLogin(generation: number, token: string, user: PublicUser): Promise<void> {
		// The server was switched while the sign-in was in flight: this token belongs to another server, never store it here.
		if (generation !== this.generation) throw new Error("cancelled");
		this.token = token;
		this.user = user;
		this.storeToken(token);
		this.plugin.data.lastUser = user;
		this.plugin.data.lastUserServer = this.serverUrl;
		await this.plugin.saveData();
		this.emit();
	}

	async startDeviceLogin(): Promise<DeviceLoginHandle> {
		const generation = this.generation;
		const api = this.api;
		const start = await api.deviceStart();
		let cancelled = false;
		const done = (async () => {
			let intervalMs = Math.max(2, start.interval) * 1000;
			const deadline = Date.now() + start.expiresIn * 1000;
			while (!cancelled && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, intervalMs));
				if (cancelled || generation !== this.generation) throw new Error("cancelled");
				const result = await api.devicePoll(start.deviceCode);
				if (result.status === "ok") {
					if (cancelled) throw new Error("cancelled");
					await this.finishLogin(generation, result.token, result.user);
					return;
				}
				if (result.status === "slow_down") intervalMs += 5000;
				else if (result.status === "denied") throw new Error(tr("Вход отклонён на GitHub.", "Sign-in was denied on GitHub."));
				else if (result.status === "expired") throw new Error(tr("Код входа истёк.", "The sign-in code expired."));
			}
			throw new Error(cancelled ? "cancelled" : tr("Код входа истёк.", "The sign-in code expired."));
		})();
		return { userCode: start.userCode, verificationUri: start.verificationUri, done, cancel: () => (cancelled = true) };
	}

	async devLogin(login: string, name?: string): Promise<void> {
		const generation = this.generation;
		const result = await this.api.devLogin(login, name);
		await this.finishLogin(generation, result.token, result.user);
	}

	async guestLogin(code: string, name: string): Promise<void> {
		const generation = this.generation;
		const result = await this.api.guestLogin(code, name);
		await this.finishLogin(generation, result.token, result.user);
	}

	async logout(everywhere = false): Promise<void> {
		if (everywhere && this.token) {
			try {
				await this.api.logoutAll();
			} catch {
				/* ignore: local logout still happens */
			}
		}
		this.token = null;
		this.user = null;
		this.storeToken(null);
		this.emit();
	}
}
