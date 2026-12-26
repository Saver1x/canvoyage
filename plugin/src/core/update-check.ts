// Update reminder logic without Obsidian: compare versions, read GitHub's "latest release" answer, decide when to look again.
// The plugin never downloads or installs anything by itself (Obsidian's rules forbid plugins that update themselves): it only
// tells the person that a newer version exists. Erasable TypeScript only.
import type { HttpTransport } from "./types.ts";

export interface UpdateInfo {
	/** Version without a leading "v", for example "0.2.0". */
	version: string;
	/** Page of the release on GitHub. */
	url: string;
}

/** How often the release page is looked at (at most once in this time). */
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function parseVersion(text: string): [number, number, number] | null {
	const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Both are plain versions of one minor release (0.1.x): a plugin and a server of the same line work together. */
export function sameReleaseLine(a: string, b: string): boolean {
	const x = parseVersion(a);
	const y = parseVersion(b);
	return x !== null && y !== null && x[0] === y[0] && x[1] === y[1];
}

/** True only when both are plain x.y.z versions and `candidate` is strictly newer than `current`. */
export function isNewer(candidate: string, current: string): boolean {
	const a = parseVersion(candidate);
	const b = parseVersion(current);
	if (!a || !b) return false;
	for (let i = 0; i < 3; i++) {
		if (a[i]! !== b[i]!) return a[i]! > b[i]!;
	}
	return false;
}

/** Reads GitHub's `releases/latest` answer. Drafts, pre-releases, odd tags and foreign links are ignored. */
export function parseLatestRelease(body: unknown): UpdateInfo | null {
	if (typeof body !== "object" || body === null) return null;
	const release = body as Record<string, unknown>;
	if (release.draft === true || release.prerelease === true) return null;
	const tag = release.tag_name;
	const url = release.html_url;
	if (typeof tag !== "string" || typeof url !== "string") return null;
	const parsed = parseVersion(tag);
	if (!parsed || !url.startsWith("https://github.com/")) return null;
	return { version: parsed.join("."), url };
}

/** False while the last look is younger than `intervalMs`; a clock that went backwards counts as due. */
export function dueForCheck(checkedAt: number, now: number, intervalMs = UPDATE_INTERVAL_MS): boolean {
	if (!(checkedAt > 0)) return true;
	if (now < checkedAt) return true;
	return now - checkedAt >= intervalMs;
}

/**
 * Asks GitHub for the latest release of `repo` ("owner/name"). Nothing about the person is sent: a plain GET.
 * Any problem (no network, a private or missing repository, an odd answer) gives null: a reminder must never be noisy.
 */
export async function fetchLatestRelease(transport: HttpTransport, repo: string): Promise<UpdateInfo | null> {
	if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) return null;
	try {
		const response = await transport({
			url: `https://api.github.com/repos/${repo}/releases/latest`,
			method: "GET",
			headers: { accept: "application/vnd.github+json" },
		});
		if (response.status !== 200) return null;
		return parseLatestRelease(JSON.parse(new TextDecoder().decode(response.body)));
	} catch {
		return null;
	}
}
