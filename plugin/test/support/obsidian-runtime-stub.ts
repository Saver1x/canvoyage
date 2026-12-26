// Stand-in for the "obsidian" module in tests that bundle the Obsidian layer with esbuild (alias obsidian -> this file).
// Only what the bundled modules touch at run time. Not a test itself.

export const apiVersion = "1.15.1";

export const notices: string[] = [];

export class Notice {
	constructor(message: string) {
		notices.push(String(message));
	}
}

export class TFile {
	path: string;
	name: string;
	basename: string;
	extension: string;
	stat: { ctime: number; mtime: number; size: number };
	constructor(path: string, ctime = Date.now(), size = 0) {
		this.path = path;
		this.name = "";
		this.basename = "";
		this.extension = "";
		this.stat = { ctime, mtime: ctime, size };
		this.rename(path);
	}
	/** Obsidian mutates the same TFile object when a file is renamed. */
	rename(path: string): void {
		this.path = path;
		this.name = path.slice(path.lastIndexOf("/") + 1);
		const dot = this.name.lastIndexOf(".");
		this.extension = dot >= 0 ? this.name.slice(dot + 1) : "";
		this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
	}
}

export class TFolder {
	path: string;
	name: string;
	children: unknown[] = [];
	constructor(path: string) {
		this.path = path;
		this.name = path.slice(path.lastIndexOf("/") + 1);
	}
}

export class MarkdownView {
	file: TFile | null;
	editor: { cm?: unknown };
	constructor(file: TFile | null, cm: unknown) {
		this.file = file;
		this.editor = { cm };
	}
}

// Windows, settings and their controls: a small working DOM (see fake-ui.ts).
export { Modal, ItemView, PluginSettingTab, Setting, setIcon } from "./fake-ui.ts";

/** A bare element: just what the plugin calls on the status bar item and the ribbon icon. */
export interface StubElement {
	style: Record<string, string>;
	title: string;
	text: string;
	classes: Set<string>;
	addClass(...names: string[]): void;
	removeClass(...names: string[]): void;
	toggleClass(name: string, on: boolean): void;
	setText(text: string): void;
	addEventListener(type: string, listener: (event: unknown) => void): void;
	emit(type: string): void;
}

export function stubElement(): StubElement {
	const listeners = new Map<string, Array<(event: unknown) => void>>();
	const element: StubElement = {
		style: {},
		title: "",
		text: "",
		classes: new Set<string>(),
		addClass(...names) {
			for (const name of names) element.classes.add(name);
		},
		removeClass(...names) {
			for (const name of names) element.classes.delete(name);
		},
		toggleClass(name, on) {
			if (on) element.classes.add(name);
			else element.classes.delete(name);
		},
		setText(text) {
			element.text = text;
		},
		addEventListener(type, listener) {
			const list = listeners.get(type) ?? [];
			list.push(listener);
			listeners.set(type, list);
		},
		emit(type) {
			for (const listener of listeners.get(type) ?? []) listener({});
		},
	};
	return element;
}

export interface StubCommand {
	id: string;
	name: string;
	callback?: () => void;
	checkCallback?: (checking: boolean) => boolean | void;
}

/** Obsidian's Plugin base class, reduced to a recorder: everything the plugin registers can be inspected, and unload() runs the cleanups. */
export class Plugin {
	app: unknown;
	manifest: unknown;
	readonly commands = new Map<string, StubCommand>();
	readonly views = new Map<string, (leaf: unknown) => unknown>();
	readonly protocolHandlers = new Map<string, (params: Record<string, string>) => void>();
	readonly editorExtensions: unknown[] = [];
	readonly settingTabs: unknown[] = [];
	readonly ribbonIcons: Array<{ icon: string; title: string; element: StubElement }> = [];
	readonly statusBarItems: StubElement[] = [];
	private cleanups: Array<() => void | Promise<void>> = [];
	private stored: string | null = null;

	constructor(app: unknown, manifest: unknown) {
		this.app = app;
		this.manifest = manifest;
	}

	async loadData(): Promise<unknown> {
		return this.stored === null ? null : JSON.parse(this.stored);
	}
	async saveData(data: unknown): Promise<void> {
		this.stored = JSON.stringify(data);
	}
	/** Test helper: what data.json held before this instance started (a restart of Obsidian). */
	seedData(data: unknown): void {
		this.stored = JSON.stringify(data);
	}
	addCommand(command: StubCommand): StubCommand {
		this.commands.set(command.id, command);
		return command;
	}
	addRibbonIcon(icon: string, title: string, callback: () => void): StubElement {
		const element = stubElement();
		element.addEventListener("click", callback);
		this.ribbonIcons.push({ icon, title, element });
		return element;
	}
	addStatusBarItem(): StubElement {
		const element = stubElement();
		this.statusBarItems.push(element);
		return element;
	}
	addSettingTab(tab: unknown): void {
		this.settingTabs.push(tab);
	}
	registerView(type: string, factory: (leaf: unknown) => unknown): void {
		this.views.set(type, factory);
	}
	registerEditorExtension(extension: unknown): void {
		this.editorExtensions.push(extension);
	}
	registerObsidianProtocolHandler(action: string, handler: (params: Record<string, string>) => void): void {
		this.protocolHandlers.set(action, handler);
	}
	registerDomEvent(target: { addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void }, type: string, listener: () => void): void {
		target.addEventListener?.(type, listener);
		this.cleanups.push(() => target.removeEventListener?.(type, listener));
	}
	registerEvent(ref: { off?: () => void }): void {
		this.cleanups.push(() => ref.off?.());
	}
	registerInterval(id: ReturnType<typeof setInterval>): number {
		this.cleanups.push(() => clearInterval(id));
		return id as unknown as number;
	}
	register(cleanup: () => void | Promise<void>): void {
		this.cleanups.push(cleanup);
	}
	/** What Obsidian does when a plugin is turned off. */
	async unload(): Promise<void> {
		await (this as unknown as { onunload?: () => Promise<void> | void }).onunload?.();
		for (const cleanup of this.cleanups.splice(0).reverse()) await cleanup();
	}
}

export function getLanguage(): string {
	return "en";
}

export function getIcon(id: string): { children: Array<{ tagName: string; getAttribute(name: string): string | null }> } | null {
	if (id === "ban") return null;
	return { children: [{ tagName: "path", getAttribute: (name) => (name === "d" ? "M0 0 L10 10" : null) }] };
}

interface RequestUrlParam {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
	throw?: boolean;
}

/** Answers for addresses that are NOT on this machine: the tests never reach the internet. A test sets `remote.handler`; without one the answer is 404. */
export const remote: { handler: ((url: string) => { status: number; body: string } | null) | null; calls: string[] } = { handler: null, calls: [] };

/** Obsidian's requestUrl on top of fetch (the tests talk to a real server on this machine). */
export async function requestUrl(request: RequestUrlParam): Promise<{ status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }> {
	const host = new URL(request.url).hostname;
	if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
		remote.calls.push(request.url);
		const answer = remote.handler?.(request.url) ?? { status: 404, body: "{}" };
		return { status: answer.status, headers: { "content-type": "application/json" }, arrayBuffer: new TextEncoder().encode(answer.body).buffer as ArrayBuffer };
	}
	const init: RequestInit = { method: request.method ?? "GET" };
	if (request.headers) init.headers = request.headers;
	if (request.body !== undefined) init.body = request.body;
	const response = await fetch(request.url, init);
	const headers: Record<string, string> = {};
	response.headers.forEach((value, name) => {
		headers[name] = value;
	});
	return { status: response.status, headers, arrayBuffer: await response.arrayBuffer() };
}
