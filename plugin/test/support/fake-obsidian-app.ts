// A small in-memory Obsidian for tests that run the whole plugin (main.ts) without Obsidian: a vault with events and
// the adapter behind it, the file manager, the workspace, secret storage. It behaves the way Obsidian's own does where
// the plugin depends on it: events fire after the change, `create` refuses an existing path, a renamed TFile is the same object.
import { TFile, TFolder } from "./obsidian-runtime-stub.ts";

type Handler = (...args: unknown[]) => void;

interface EventRef {
	off(): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parentOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

/** Obsidian's vault index does not contain dot-folders. */
function isHidden(path: string): boolean {
	return path.split("/").some((segment) => segment.startsWith("."));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

interface Stored {
	bytes: Uint8Array;
	ctime: number;
	mtime: number;
}

class Emitter {
	private handlers = new Map<string, Set<Handler>>();

	on(name: string, handler: Handler): EventRef {
		let set = this.handlers.get(name);
		if (!set) {
			set = new Set<Handler>();
			this.handlers.set(name, set);
		}
		const target = set;
		target.add(handler);
		return { off: () => void target.delete(handler) };
	}

	offref(ref: EventRef): void {
		ref.off();
	}

	trigger(name: string, ...args: unknown[]): void {
		for (const handler of [...(this.handlers.get(name) ?? [])]) handler(...args);
	}
}

export class FakeVault extends Emitter {
	readonly name: string;
	readonly stored = new Map<string, Stored>();
	readonly folders = new Set<string>([""]);
	readonly index = new Map<string, TFile>();
	readonly adapter: FakeAdapter;
	private clock = 1_700_000_000_000;

	constructor(name: string) {
		super();
		this.name = name;
		this.adapter = new FakeAdapter(this);
	}

	tick(): number {
		return ++this.clock;
	}

	getName(): string {
		return this.name;
	}

	getAbstractFileByPath(path: string): TFile | TFolder | null {
		const file = this.index.get(path);
		if (file) return file;
		if (path !== "" && this.folders.has(path)) return new TFolder(path);
		return null;
	}

	getFiles(): TFile[] {
		return [...this.index.values()];
	}

	/** Obsidian lists the root as "/" when asked to include it. */
	getAllFolders(includeRoot = false): TFolder[] {
		const out: TFolder[] = [];
		if (includeRoot) out.push(new TFolder("/"));
		for (const path of [...this.folders].filter((p) => p !== "" && !isHidden(p)).sort()) out.push(new TFolder(path));
		return out;
	}

	async read(file: TFile): Promise<string> {
		return decoder.decode(this.mustGet(file.path).bytes);
	}

	async readBinary(file: TFile): Promise<ArrayBuffer> {
		return toArrayBuffer(this.mustGet(file.path).bytes);
	}

	async create(path: string, text: string): Promise<TFile> {
		return this.createBytes(path, encoder.encode(text));
	}

	async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
		return this.createBytes(path, new Uint8Array(data.slice(0)));
	}

	private createBytes(path: string, bytes: Uint8Array): TFile {
		if (this.stored.has(path) || this.folders.has(path)) throw new Error("File already exists.");
		if (!this.folders.has(parentOf(path))) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
		return this.store(path, bytes, true);
	}

	async modify(file: TFile, text: string): Promise<void> {
		this.overwrite(file.path, encoder.encode(text));
	}

	async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
		this.overwrite(file.path, new Uint8Array(data.slice(0)));
	}

	async process(file: TFile, change: (data: string) => string): Promise<string> {
		const current = decoder.decode(this.mustGet(file.path).bytes);
		const next = change(current);
		if (next !== current) this.overwrite(file.path, encoder.encode(next));
		return next;
	}

	async createFolder(path: string): Promise<void> {
		if (this.folders.has(path) || this.stored.has(path)) throw new Error("Folder already exists.");
		if (!this.folders.has(parentOf(path))) throw new Error(`ENOENT: no such file or directory, mkdir '${path}'`);
		this.folders.add(path);
	}

	async rename(file: TFile, newPath: string): Promise<void> {
		const oldPath = file.path;
		const record = this.mustGet(oldPath);
		if (this.stored.has(newPath)) throw new Error("Destination file already exists!");
		if (!this.folders.has(parentOf(newPath))) throw new Error(`ENOENT: no such file or directory, rename '${oldPath}'`);
		this.stored.delete(oldPath);
		this.stored.set(newPath, record);
		this.index.delete(oldPath);
		file.rename(newPath);
		this.index.set(newPath, file);
		this.trigger("rename", file, oldPath);
	}

	/** What FileManager.trashFile does to the vault. */
	trash(file: TFile): void {
		this.stored.delete(file.path);
		this.index.delete(file.path);
		this.trigger("delete", file);
	}

	// ---- shared by the adapter and the vault ----

	mustGet(path: string): Stored {
		const record = this.stored.get(path);
		if (!record) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
		return record;
	}

	/** Adds a new file; `emit` fires `create` the way Obsidian does for a new file in its index. */
	store(path: string, bytes: Uint8Array, emit: boolean): TFile {
		const now = this.tick();
		this.stored.set(path, { bytes, ctime: now, mtime: now });
		const file = new TFile(path, now, bytes.length);
		if (!isHidden(path)) {
			this.index.set(path, file);
			if (emit) this.trigger("create", file);
		}
		return file;
	}

	overwrite(path: string, bytes: Uint8Array): void {
		const record = this.mustGet(path);
		record.bytes = bytes;
		record.mtime = this.tick();
		const file = this.index.get(path);
		if (file) {
			file.stat.mtime = record.mtime;
			file.stat.size = bytes.length;
			this.trigger("modify", file);
		}
	}

	ensureFolders(folder: string): void {
		let current = "";
		for (const part of folder === "" ? [] : folder.split("/")) {
			current = current ? `${current}/${part}` : part;
			this.folders.add(current);
		}
	}
}

/** Obsidian's DataAdapter: straight to "disk". Writes to indexed (non-hidden) paths reach the vault's events, as Obsidian's file watcher does. */
export class FakeAdapter {
	private vault: FakeVault;

	constructor(vault: FakeVault) {
		this.vault = vault;
	}

	async exists(path: string): Promise<boolean> {
		return this.vault.stored.has(path) || this.vault.folders.has(path);
	}

	async read(path: string): Promise<string> {
		return decoder.decode(this.vault.mustGet(path).bytes);
	}

	async readBinary(path: string): Promise<ArrayBuffer> {
		return toArrayBuffer(this.vault.mustGet(path).bytes);
	}

	async write(path: string, text: string): Promise<void> {
		this.put(path, encoder.encode(text));
	}

	async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
		this.put(path, new Uint8Array(data.slice(0)));
	}

	private put(path: string, bytes: Uint8Array): void {
		if (!this.vault.folders.has(parentOf(path))) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
		if (this.vault.stored.has(path)) this.vault.overwrite(path, bytes);
		else this.vault.store(path, bytes, true);
	}

	async mkdir(path: string): Promise<void> {
		this.vault.ensureFolders(path);
	}

	async process(path: string, change: (data: string) => string): Promise<string> {
		const current = decoder.decode(this.vault.mustGet(path).bytes);
		const next = change(current);
		if (next !== current) this.put(path, encoder.encode(next));
		return next;
	}

	async stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number; ctime: number } | null> {
		const record = this.vault.stored.get(path);
		if (record) return { type: "file", size: record.bytes.length, mtime: record.mtime, ctime: record.ctime };
		if (this.vault.folders.has(path)) return { type: "folder", size: 0, mtime: 0, ctime: 0 };
		return null;
	}
}

export class FakeWorkspace extends Emitter {
	onLayoutReady(callback: () => void): void {
		callback();
	}
	getLeavesOfType(): unknown[] {
		return [];
	}
	getActiveFile(): TFile | null {
		return null;
	}
	getActiveViewOfType(): unknown {
		return null;
	}
	iterateAllLeaves(): void {}
	getMostRecentLeaf(): unknown {
		return null;
	}
	getRightLeaf(): unknown {
		return null;
	}
	async revealLeaf(): Promise<void> {}
}

export class FakeApp {
	readonly appId: string;
	readonly vault: FakeVault;
	readonly workspace = new FakeWorkspace();
	readonly metadataCache = { resolvedLinks: {} as Record<string, Record<string, number>> };
	readonly fileManager: { trashFile(file: TFile): Promise<void> };
	readonly secretStorage = {
		secrets: new Map<string, string>(),
		getSecret(id: string): string | null {
			return this.secrets.get(id) ?? null;
		},
		setSecret(id: string, value: string): void {
			this.secrets.set(id, value);
		},
	};
	private local = new Map<string, unknown>();

	constructor(name: string, appId: string) {
		this.appId = appId;
		this.vault = new FakeVault(name);
		this.fileManager = { trashFile: async (file) => this.vault.trash(file) };
	}

	loadLocalStorage(key: string): unknown {
		return this.local.get(key) ?? null;
	}
	saveLocalStorage(key: string, value: unknown): void {
		if (value === null) this.local.delete(key);
		else this.local.set(key, value);
	}

	// ---- what a test does to the vault, standing in for the person at the keyboard ----

	/** A file that was in the vault before anything started (no events). */
	seed(path: string, content: string | Uint8Array): void {
		this.vault.ensureFolders(parentOf(path));
		this.vault.store(path, typeof content === "string" ? encoder.encode(content) : content, false);
	}

	/** The person saves a note or drops in a picture: Obsidian creates or modifies the file and announces it. */
	async userSave(path: string, content: string | Uint8Array): Promise<void> {
		const bytes = typeof content === "string" ? encoder.encode(content) : content;
		const existing = this.vault.index.get(path);
		if (existing) {
			await this.vault.modifyBinary(existing, toArrayBuffer(bytes));
			return;
		}
		this.vault.ensureFolders(parentOf(path));
		await this.vault.createBinary(path, toArrayBuffer(bytes));
	}

	async userRename(from: string, to: string): Promise<void> {
		const file = this.vault.index.get(from);
		if (!file) throw new Error(`no such file: ${from}`);
		this.vault.ensureFolders(parentOf(to));
		await this.vault.rename(file, to);
	}

	async userDelete(path: string): Promise<void> {
		const file = this.vault.index.get(path);
		if (!file) throw new Error(`no such file: ${path}`);
		await this.fileManager.trashFile(file);
	}

	text(path: string): string | null {
		const record = this.vault.stored.get(path);
		return record ? decoder.decode(record.bytes) : null;
	}

	bytes(path: string): Uint8Array | null {
		return this.vault.stored.get(path)?.bytes ?? null;
	}

	file(path: string): TFile | null {
		return this.vault.index.get(path) ?? null;
	}

	has(path: string): boolean {
		return this.vault.stored.has(path);
	}

	/** Paths under a folder, hidden ones (the backup folder) excluded. */
	files(folder: string): string[] {
		const prefix = folder === "" ? "" : folder + "/";
		return [...this.vault.stored.keys()].filter((p) => p.startsWith(prefix) && !isHidden(p)).sort();
	}
}

export function createFakeApp(options: { name: string; appId: string }): FakeApp {
	return new FakeApp(options.name, options.appId);
}
