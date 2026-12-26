import { TFile, type App, type EventRef } from "obsidian";
import { normalizeNoteText } from "../../../shared/text-diff.ts";
import type { Host, HostStat, Unsub, VaultChange } from "../core/types.ts";

function parentOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Obsidian's vault index does not contain dot-folders (like our `.canvoyage-backup`): those go straight to the disk adapter. */
function isHiddenPath(path: string): boolean {
	return path.split("/").some((segment) => segment.startsWith("."));
}

/** The vault as the core sees it. Remote renames use Vault.rename (not FileManager) on purpose: link rewrites travel as ordinary text edits. */
export class ObsidianHost implements Host {
	private app: App;

	constructor(app: App) {
		this.app = app;
	}

	private file(path: string): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}

	private async ensureFolder(folder: string): Promise<void> {
		if (!folder) return;
		const parts = folder.split("/");
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (this.app.vault.getAbstractFileByPath(current)) continue;
			if (part.startsWith(".")) {
				// Not part of the vault index: make the folder on disk.
				if (!(await this.app.vault.adapter.exists(current))) await this.app.vault.adapter.mkdir(current);
				continue;
			}
			try {
				await this.app.vault.createFolder(current);
			} catch (error) {
				// Created concurrently or exists on disk but is not indexed yet.
				if (!(await this.app.vault.adapter.exists(current))) throw error;
			}
		}
	}

	async readText(path: string): Promise<string> {
		const f = this.file(path);
		return f ? this.app.vault.read(f) : this.app.vault.adapter.read(path);
	}

	async writeText(path: string, text: string): Promise<void> {
		const f = this.file(path);
		if (f) {
			await this.app.vault.modify(f, text);
			return;
		}
		await this.ensureFolder(parentOf(path));
		if (isHiddenPath(path)) {
			await this.app.vault.adapter.write(path, text);
			return;
		}
		try {
			await this.app.vault.create(path, text);
		} catch {
			// The file exists on disk but the vault has not indexed it yet.
			await this.app.vault.adapter.write(path, text);
		}
	}

	/**
	 * Compare-and-swap for the sync engine: the text is written only if the file still holds what the engine last read, so a save the
	 * user made a moment ago is never overwritten. `vault.process` reads, decides and writes as one step inside Obsidian.
	 */
	async writeTextIfUnchanged(path: string, expected: string | null, text: string): Promise<boolean> {
		const f = this.file(path);
		if (expected === null) {
			if (f || (await this.app.vault.adapter.exists(path))) return false;
			await this.ensureFolder(parentOf(path));
			try {
				if (isHiddenPath(path)) await this.app.vault.adapter.write(path, text);
				else await this.app.vault.create(path, text);
			} catch (error) {
				// Somebody created the file between the check and the write: that is "changed", not a failure.
				if (await this.app.vault.adapter.exists(path)) return false;
				throw error;
			}
			return true;
		}
		let swapped = false;
		const swap = (current: string): string => {
			if (normalizeNoteText(current) !== expected) return current;
			swapped = true;
			return text;
		};
		if (f) await this.app.vault.process(f, swap);
		else if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.process(path, swap);
		else return false;
		return swapped;
	}

	async readBinary(path: string): Promise<Uint8Array> {
		const f = this.file(path);
		return new Uint8Array(f ? await this.app.vault.readBinary(f) : await this.app.vault.adapter.readBinary(path));
	}

	async writeBinary(path: string, data: Uint8Array): Promise<void> {
		const buffer = toArrayBuffer(data);
		const f = this.file(path);
		if (f) {
			await this.app.vault.modifyBinary(f, buffer);
			return;
		}
		await this.ensureFolder(parentOf(path));
		if (isHiddenPath(path)) {
			await this.app.vault.adapter.writeBinary(path, buffer);
			return;
		}
		try {
			await this.app.vault.createBinary(path, buffer);
		} catch {
			await this.app.vault.adapter.writeBinary(path, buffer);
		}
	}

	exists(path: string): Promise<boolean> {
		return this.app.vault.adapter.exists(path);
	}

	async stat(path: string): Promise<HostStat | null> {
		const stat = await this.app.vault.adapter.stat(path);
		if (!stat || stat.type !== "file") return null;
		return { size: stat.size, mtime: stat.mtime };
	}

	async remove(path: string): Promise<void> {
		const f = this.file(path);
		if (f) await this.app.fileManager.trashFile(f);
	}

	async rename(from: string, to: string): Promise<void> {
		const f = this.file(from);
		if (!f) throw new Error(`rename: ${from} does not exist`);
		await this.ensureFolder(parentOf(to));
		await this.app.vault.rename(f, to);
	}

	async listFiles(folder: string): Promise<string[]> {
		const prefix = folder === "" ? "" : folder + "/";
		return this.app.vault
			.getFiles()
			.map((f) => f.path)
			.filter((p) => p.startsWith(prefix));
	}

	onChange(callback: (change: VaultChange) => void): Unsub {
		const vault = this.app.vault;
		const refs: EventRef[] = [
			vault.on("create", (f) => {
				if (f instanceof TFile) callback({ type: "create", path: f.path });
			}),
			vault.on("modify", (f) => {
				if (f instanceof TFile) callback({ type: "modify", path: f.path });
			}),
			vault.on("delete", (f) => {
				if (f instanceof TFile) callback({ type: "delete", path: f.path });
			}),
			vault.on("rename", (f, oldPath) => {
				if (f instanceof TFile) callback({ type: "rename", path: f.path, oldPath });
			}),
		];
		return () => {
			for (const ref of refs) vault.offref(ref);
		};
	}
}
