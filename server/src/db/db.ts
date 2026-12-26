// Thin wrapper over node:sqlite: WAL, foreign keys, a statement cache and nestable transactions.
// SQL is always a string literal at the call site and values are always bound parameters.
import { DatabaseSync, type StatementSync } from "node:sqlite";

export type SqlParam = string | number | bigint | boolean | null | undefined | Uint8Array;
type BoundParam = string | number | bigint | null | Uint8Array;

export interface RunResult {
	changes: number;
	lastInsertRowid: number | bigint;
}

function bind(params: readonly SqlParam[]): BoundParam[] {
	return params.map((value) => {
		if (value === undefined || value === null) return null;
		if (typeof value === "boolean") return value ? 1 : 0;
		return value;
	});
}

const SAVEPOINTS = ["sp_1", "sp_2", "sp_3", "sp_4", "sp_5", "sp_6", "sp_7", "sp_8"];

export class Db {
	readonly raw: DatabaseSync;
	readonly file: string;
	private readonly statements = new Map<string, StatementSync>();
	private depth = 0;
	private closed = false;

	constructor(file: string, options: { readOnly?: boolean } = {}) {
		this.file = file;
		this.raw = new DatabaseSync(file, { readOnly: options.readOnly === true });
		this.raw.exec("PRAGMA busy_timeout = 5000");
		this.raw.exec("PRAGMA foreign_keys = ON");
		this.raw.exec("PRAGMA trusted_schema = OFF");
		if (!options.readOnly) {
			this.raw.exec("PRAGMA journal_mode = WAL");
			this.raw.exec("PRAGMA synchronous = NORMAL");
			this.raw.exec("PRAGMA journal_size_limit = 8388608");
			this.raw.exec("PRAGMA cache_size = -4000");
		}
	}

	private statement(sql: string): StatementSync {
		let stmt = this.statements.get(sql);
		if (!stmt) {
			stmt = this.raw.prepare(sql);
			this.statements.set(sql, stmt);
		}
		return stmt;
	}

	/** Run DDL or other parameter-less statements (several allowed). */
	exec(sql: string): void {
		this.raw.exec(sql);
	}

	run(sql: string, ...params: SqlParam[]): RunResult {
		const result = this.statement(sql).run(...bind(params));
		return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
	}

	get<T>(sql: string, ...params: SqlParam[]): T | undefined {
		return this.statement(sql).get(...bind(params)) as T | undefined;
	}

	all<T>(sql: string, ...params: SqlParam[]): T[] {
		return this.statement(sql).all(...bind(params)) as T[];
	}

	/** First column of the first row, or null. */
	value<T extends string | number | null>(sql: string, ...params: SqlParam[]): T | null {
		const row = this.statement(sql).get(...bind(params)) as Record<string, unknown> | undefined;
		if (!row) return null;
		const first = Object.values(row)[0];
		return (first === undefined ? null : first) as T | null;
	}

	/** Run `fn` atomically. `fn` must be synchronous; nested calls become savepoints. */
	transaction<T>(fn: () => T): T {
		if (this.depth === 0) {
			this.raw.exec("BEGIN IMMEDIATE");
			this.depth = 1;
			try {
				const result = fn();
				if (isPromiseLike(result)) throw new Error("transaction callbacks must be synchronous");
				this.raw.exec("COMMIT");
				return result;
			} catch (err) {
				try {
					this.raw.exec("ROLLBACK");
				} catch {
					/* already rolled back by SQLite */
				}
				throw err;
			} finally {
				this.depth = 0;
			}
		}
		const name = SAVEPOINTS[this.depth - 1];
		if (!name) throw new Error("transactions are nested too deeply");
		this.raw.exec(`SAVEPOINT ${name}`);
		this.depth++;
		try {
			const result = fn();
			if (isPromiseLike(result)) throw new Error("transaction callbacks must be synchronous");
			this.raw.exec(`RELEASE ${name}`);
			return result;
		} catch (err) {
			this.raw.exec(`ROLLBACK TO ${name}`);
			this.raw.exec(`RELEASE ${name}`);
			throw err;
		} finally {
			this.depth--;
		}
	}

	get isOpen(): boolean {
		return !this.closed;
	}

	/** Fold the write-ahead log back into the main file and close. Safe to call twice. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		} catch {
			/* read-only databases and busy checkpoints are fine */
		}
		this.statements.clear();
		this.raw.close();
	}
}

function isPromiseLike(value: unknown): boolean {
	return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}
