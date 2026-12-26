import { getLanguage } from "obsidian";

export type LanguageSetting = "auto" | "ru" | "en";

let current: "ru" | "en" = "en";

export function setLanguage(setting: LanguageSetting): void {
	if (setting === "ru" || setting === "en") {
		current = setting;
		return;
	}
	let lang = "en";
	try {
		lang = getLanguage();
	} catch {
		lang = "en";
	}
	current = lang.toLowerCase().startsWith("ru") ? "ru" : "en";
}

export function currentLanguage(): "ru" | "en" {
	return current;
}

/** Pick the Russian or English text. Both are written next to each other at the call site. */
export function tr(ru: string, en: string): string {
	return current === "ru" ? ru : en;
}
