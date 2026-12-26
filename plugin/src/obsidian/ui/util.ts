import { Notice } from "obsidian";
import type { PublicUser } from "../../../../shared/protocol.ts";
import { tr } from "../lang.ts";

export function errorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

export function reportError(error: unknown, prefix?: string): void {
	const message = errorText(error);
	new Notice(prefix ? `${prefix}: ${message}` : message, 8000);
	console.error("[canvoyage]", prefix ?? "", error);
}

/** Run an async UI action; failures become notices instead of unhandled rejections. */
export function guard(action: () => Promise<unknown> | unknown, prefix?: string): () => void {
	return () => {
		void Promise.resolve()
			.then(action)
			.catch((error) => reportError(error, prefix));
	};
}

export function button(parent: HTMLElement, text: string, onClick: () => void, cls = ""): HTMLButtonElement {
	const el = parent.createEl("button", { text, cls: ["ct-btn", cls].filter(Boolean).join(" ") });
	el.addEventListener("click", (event) => {
		event.preventDefault();
		onClick();
	});
	return el;
}

/** "@login" for people with a GitHub name; nothing for guests (their technical "guest-…" id means nothing to anybody). */
export function handle(user: { login: string; guest?: boolean }): string {
	return user.guest || user.login.startsWith("guest-") ? "" : `@${user.login}`;
}

/** "Name (@login)" with the handle only where it helps. */
export function nameWithHandle(user: { name?: string; login: string; guest?: boolean }): string {
	const h = handle(user);
	const name = user.name || (h ? user.login : "?");
	return h ? `${name} (${h})` : name;
}
export function chip(parent: HTMLElement, text: string, cls = ""): HTMLSpanElement {
	return parent.createSpan({ text, cls: ["ct-chip", cls].filter(Boolean).join(" ") });
}

export async function copyText(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		new Notice(tr("Скопировано.", "Copied."));
	} catch {
		new Notice(tr("Не удалось скопировать: выделите и скопируйте вручную.", "Could not copy: select and copy manually."));
	}
}

export function timeAgo(timestamp: number, now = Date.now()): string {
	const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
	if (seconds < 45) return tr("только что", "just now");
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return tr(`${minutes} мин назад`, `${minutes} min ago`);
	const hours = Math.round(minutes / 60);
	if (hours < 24) return tr(`${hours} ч назад`, `${hours} h ago`);
	const days = Math.round(hours / 24);
	return tr(`${days} дн назад`, `${days} d ago`);
}

/** When something that expires stops working: "действует до 2 янв., 13:20". */
export function validUntil(timestamp: number): string {
	const when = new Date(timestamp).toLocaleString(tr("ru-RU", "en-GB"), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
	return tr(`действует до ${when}`, `valid until ${when}`);
}

export function avatar(parent: HTMLElement, user: Pick<PublicUser, "name" | "login" | "color" | "avatarUrl">, size = 22): HTMLElement {
	const holder = parent.createDiv({ cls: "ct-avatar" });
	holder.style.width = `${size}px`;
	holder.style.height = `${size}px`;
	holder.style.borderColor = user.color;
	if (user.avatarUrl && /^https:\/\//.test(user.avatarUrl)) {
		const img = holder.createEl("img");
		img.src = user.avatarUrl;
		img.alt = user.login;
		img.referrerPolicy = "no-referrer";
	} else {
		holder.setText((user.name || user.login || "?").slice(0, 1).toUpperCase());
		holder.style.background = user.color;
	}
	holder.title = `${user.name || user.login} (@${user.login})`;
	return holder;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export { parseJoinInput, normalizeServerUrl, isInsecureRemote } from "../../core/join-link.ts";
