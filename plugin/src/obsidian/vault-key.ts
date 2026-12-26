import type { App } from "obsidian";

/** A short, stable, non-cryptographic hash (FNV-1a), 8 hex characters. For naming things, not for security. */
export function shortHash(text: string): string {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Names this vault among the others on the same computer.
 *
 * Obsidian keeps IndexedDB databases and secret-storage entries per APP, not per vault, so two vaults on one machine (for example a test
 * vault and a real one, or two accounts being tried out) would otherwise share one local copy of the shared documents and one session token.
 * `app.appId` is Obsidian's own id of the vault; when it is not available the vault's folder on disk, then its name, is used.
 */
export function vaultKey(app: App): string {
	const appId = (app as unknown as { appId?: unknown }).appId;
	if (typeof appId === "string" && appId) return shortHash(`id:${appId}`);
	let base = "";
	try {
		const adapter = app.vault.adapter as unknown as { getBasePath?: () => string };
		base = adapter.getBasePath?.() ?? "";
	} catch {
		base = "";
	}
	return shortHash(`path:${base || app.vault.getName()}`);
}
