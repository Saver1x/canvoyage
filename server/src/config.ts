// Server configuration: CT_* environment variables with the defaults of docs/PROTOCOL.md §6, validated strictly.
import * as path from "node:path";
import { parseLogLevel, type LogLevel } from "./log.ts";

export interface ServerConfig {
	port: number;
	host: string;
	dataDir: string;
	/** Externally visible base URL ("" = derive from host and port once listening). */
	publicUrl: string;
	githubClientId: string;
	/**
	 * GitHub logins (lower case) that may sign in. Empty = anybody with a GitHub account may (the default). A private server for friends should
	 * list them: every account can create projects and store data, and on a small machine that is a way to fill its disk.
	 */
	allowedLogins: string[];
	devLogin: boolean;
	/** "" = read or generate `data/jwt-secret`. */
	jwtSecret: string;
	/** "" = read or generate `data/admin-token.txt`. */
	adminToken: string;
	maxBlobBytes: number;
	maxProjectBytes: number;
	minFreeDiskBytes: number;
	maxMembers: number;
	maxMessageBytes: number;
	maxDocBytes: number;
	snapshotIntervalMin: number;
	trashDays: number;
	backupKeep: number;
	trustProxy: boolean;
	githubApiBase: string;
	githubOauthBase: string;
	logLevel: LogLevel;
}

export const DEFAULT_CONFIG: Readonly<ServerConfig> = {
	port: 8787,
	host: "127.0.0.1",
	dataDir: "./data",
	publicUrl: "",
	githubClientId: "",
	allowedLogins: [],
	devLogin: false,
	jwtSecret: "",
	adminToken: "",
	maxBlobBytes: 52428800,
	maxProjectBytes: 1073741824,
	minFreeDiskBytes: 314572800,
	maxMembers: 100,
	maxMessageBytes: 8388608,
	maxDocBytes: 33554432,
	snapshotIntervalMin: 10,
	trashDays: 30,
	backupKeep: 7,
	trustProxy: false,
	githubApiBase: "https://api.github.com",
	githubOauthBase: "https://github.com",
	logLevel: "info",
};

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

const GIB = 1024 ** 3;

interface IntRule {
	min: number;
	max: number;
}
const INT_RULES: Record<string, IntRule> = {
	port: { min: 0, max: 65535 },
	maxBlobBytes: { min: 1, max: 8 * GIB },
	maxProjectBytes: { min: 1, max: 1024 * GIB },
	minFreeDiskBytes: { min: 0, max: 1024 * GIB },
	maxMembers: { min: 1, max: 10000 },
	maxMessageBytes: { min: 64, max: 256 * 1024 * 1024 },
	maxDocBytes: { min: 64, max: GIB },
	snapshotIntervalMin: { min: 1, max: 1440 },
	trashDays: { min: 0, max: 3650 },
	backupKeep: { min: 1, max: 365 },
};

function checkInt(name: string, value: unknown): number {
	const rule = INT_RULES[name];
	if (typeof value !== "number" || !Number.isInteger(value) || value < rule.min || value > rule.max) {
		throw new ConfigError(`${name} must be an integer between ${rule.min} and ${rule.max}`);
	}
	return value;
}

function checkBaseUrl(name: string, value: unknown, allowEmpty: boolean): string {
	if (typeof value !== "string") throw new ConfigError(`${name} must be a string`);
	const trimmed = value.trim();
	if (trimmed === "") {
		if (allowEmpty) return "";
		throw new ConfigError(`${name} must not be empty`);
	}
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new ConfigError(`${name} is not a valid URL`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new ConfigError(`${name} must start with http:// or https://`);
	if (url.username || url.password || url.search || url.hash) throw new ConfigError(`${name} must not contain credentials, a query or a fragment`);
	return trimmed.replace(/\/+$/, "");
}

const MAX_ALLOWED_LOGINS = 1000;

/** Lower-case, de-duplicated GitHub logins; anything that cannot be a GitHub login is a configuration mistake worth stopping for. */
function checkLogins(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new ConfigError("allowedLogins must be a list of GitHub logins");
	const out = new Set<string>();
	for (const item of value) {
		const login = typeof item === "string" ? item.trim().replace(/^@/, "").toLowerCase() : "";
		if (!/^[a-z0-9][a-z0-9_-]{0,38}$/.test(login)) throw new ConfigError(`CT_ALLOWED_LOGINS: "${String(item).slice(0, 60)}" is not a GitHub login`);
		out.add(login);
	}
	if (out.size > MAX_ALLOWED_LOGINS) throw new ConfigError(`CT_ALLOWED_LOGINS lists more than ${MAX_ALLOWED_LOGINS} logins`);
	return [...out];
}

/** May this GitHub login use the server? True for everybody when no list is configured. */
export function isLoginAllowed(cfg: Pick<ServerConfig, "allowedLogins">, login: string): boolean {
	return cfg.allowedLogins.length === 0 || cfg.allowedLogins.includes(login.toLowerCase());
}

/** Validate a (partial) configuration and fill in the defaults. Throws ConfigError on the first problem. */
export function resolveConfig(partial: Partial<ServerConfig> = {}): ServerConfig {
	const merged: ServerConfig = { ...DEFAULT_CONFIG };
	for (const [key, value] of Object.entries(partial)) {
		if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value;
	}
	for (const name of Object.keys(INT_RULES)) checkInt(name, (merged as unknown as Record<string, unknown>)[name]);
	if (typeof merged.host !== "string" || merged.host.trim() === "") throw new ConfigError("host must not be empty");
	merged.host = merged.host.trim();
	if (typeof merged.dataDir !== "string" || merged.dataDir.trim() === "") throw new ConfigError("dataDir must not be empty");
	merged.dataDir = path.resolve(merged.dataDir);
	merged.publicUrl = checkBaseUrl("publicUrl", merged.publicUrl, true);
	merged.githubApiBase = checkBaseUrl("githubApiBase", merged.githubApiBase, false);
	merged.githubOauthBase = checkBaseUrl("githubOauthBase", merged.githubOauthBase, false);
	merged.githubClientId = String(merged.githubClientId ?? "").trim();
	if (!/^[A-Za-z0-9._-]{0,100}$/.test(merged.githubClientId)) throw new ConfigError("githubClientId has an unexpected format");
	merged.allowedLogins = checkLogins(merged.allowedLogins);
	merged.devLogin = merged.devLogin === true;
	merged.trustProxy = merged.trustProxy === true;
	for (const name of ["jwtSecret", "adminToken"] as const) {
		const value = merged[name];
		if (typeof value !== "string") throw new ConfigError(`${name} must be a string`);
		if (value !== "" && value.length < 32) throw new ConfigError(`${name} is too short (use at least 32 characters, e.g. 48 random hex digits)`);
		if (/[\r\n]/.test(value)) throw new ConfigError(`${name} must be a single line`);
	}
	merged.logLevel = parseLogLevel(merged.logLevel, "info");
	return merged;
}

function parseIntStrict(name: string, text: string): number {
	if (!/^[0-9]+$/.test(text.trim())) throw new ConfigError(`${name} must be a non-negative integer`);
	return Number(text.trim());
}

function parseFlag(name: string, text: string): boolean {
	const v = text.trim().toLowerCase();
	if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
	if (v === "0" || v === "false" || v === "no" || v === "off" || v === "") return false;
	throw new ConfigError(`${name} must be 0 or 1`);
}

const ENV_INT: Record<string, keyof ServerConfig> = {
	CT_PORT: "port",
	CT_MAX_BLOB_BYTES: "maxBlobBytes",
	CT_MAX_PROJECT_BYTES: "maxProjectBytes",
	CT_MIN_FREE_DISK_BYTES: "minFreeDiskBytes",
	CT_MAX_MEMBERS: "maxMembers",
	CT_MAX_MESSAGE_BYTES: "maxMessageBytes",
	CT_MAX_DOC_BYTES: "maxDocBytes",
	CT_SNAPSHOT_INTERVAL_MIN: "snapshotIntervalMin",
	CT_TRASH_DAYS: "trashDays",
	CT_BACKUP_KEEP: "backupKeep",
};
const ENV_STRING: Record<string, keyof ServerConfig> = {
	CT_HOST: "host",
	CT_DATA_DIR: "dataDir",
	CT_PUBLIC_URL: "publicUrl",
	CT_GITHUB_CLIENT_ID: "githubClientId",
	CT_JWT_SECRET: "jwtSecret",
	CT_ADMIN_TOKEN: "adminToken",
	CT_GITHUB_API_BASE: "githubApiBase",
	CT_GITHUB_OAUTH_BASE: "githubOauthBase",
};
const ENV_FLAG: Record<string, keyof ServerConfig> = {
	CT_DEV_LOGIN: "devLogin",
	CT_TRUST_PROXY: "trustProxy",
};

/** Read the CT_* variables. Unset or empty variables keep the default. */
export function configFromEnv(env: Record<string, string | undefined>): Partial<ServerConfig> {
	const out: Record<string, unknown> = {};
	for (const [envName, key] of Object.entries(ENV_INT)) {
		const raw = env[envName];
		if (raw !== undefined && raw.trim() !== "") out[key] = parseIntStrict(envName, raw);
	}
	for (const [envName, key] of Object.entries(ENV_STRING)) {
		const raw = env[envName];
		if (raw !== undefined && raw.trim() !== "") out[key] = raw.trim();
	}
	for (const [envName, key] of Object.entries(ENV_FLAG)) {
		const raw = env[envName];
		if (raw !== undefined && raw.trim() !== "") out[key] = parseFlag(envName, raw);
	}
	const allowed = env.CT_ALLOWED_LOGINS;
	if (allowed !== undefined && allowed.trim() !== "") out.allowedLogins = allowed.split(/[\s,;]+/).filter((item) => item !== "");
	const level = env.CT_LOG_LEVEL;
	if (level !== undefined && level.trim() !== "") out.logLevel = parseLogLevel(level);
	return out as Partial<ServerConfig>;
}

/** Operational limits that are not part of the public contract; tests override them to run fast. */
export interface Tuning {
	authTimeoutMs: number;
	wsPingIntervalMs: number;
	wsDeadAfterMs: number;
	wsMessagesPerSecond: number;
	/** What an awareness frame costs against the message budget (a sync frame costs 1). */
	awarenessMessageCost: number;
	wsMaxBufferedBytes: number;
	maxSubscriptionsPerConn: number;
	maxConnectionsPerIp: number;
	maxSockets: number;
	maxDocsPerProject: number;
	maxProjectsPerUser: number;
	maxLinksPerProject: number;
	maxInvitationsPerProject: number;
	maxPendingRequestsPerUser: number;
	docEvictAfterMs: number;
	compactAfterUpdates: number;
	onlineDebounceMs: number;
	maxAwarenessStateBytes: number;
	maxAwarenessClientsPerConnDoc: number;
	jsonBodyLimit: number;
	headersTimeoutMs: number;
	requestTimeoutMs: number;
	keepAliveTimeoutMs: number;
	/** How often Node checks connections against the header and request timeouts. */
	connectionsCheckIntervalMs: number;
	/** Time allowed to receive a JSON request body (Node's own timeouts stop applying once the headers are in). */
	jsonBodyTimeoutMs: number;
	/** An upload is cut off when no data arrives for this long. */
	blobIdleTimeoutMs: number;
	rateAuthPerMin: number;
	rateAuthPollPerMin: number;
	rateApiPerMin: number;
	rateBlobPutPerMin: number;
	rateWsConnectPerMin: number;
	maxConcurrentExports: number;
	historyMaxVersionsPerDoc: number;
	sweepIntervalMs: number;
	/** How often the free space of the data volume is looked at (it sets `app.diskLow`). */
	diskCheckIntervalMs: number;
	gcIntervalMs: number;
	backupIntervalMs: number;
	shutdownGraceMs: number;
}

export const DEFAULT_TUNING: Readonly<Tuning> = {
	authTimeoutMs: 10_000,
	wsPingIntervalMs: 30_000,
	wsDeadAfterMs: 75_000,
	wsMessagesPerSecond: 200,
	awarenessMessageCost: 0.5,
	wsMaxBufferedBytes: 32 * 1024 * 1024,
	maxSubscriptionsPerConn: 2000,
	maxConnectionsPerIp: 40,
	maxSockets: 1000,
	maxDocsPerProject: 10_000,
	maxProjectsPerUser: 100,
	maxLinksPerProject: 20,
	maxInvitationsPerProject: 200,
	maxPendingRequestsPerUser: 100,
	docEvictAfterMs: 60_000,
	compactAfterUpdates: 200,
	onlineDebounceMs: 200,
	maxAwarenessStateBytes: 64 * 1024,
	maxAwarenessClientsPerConnDoc: 8,
	jsonBodyLimit: 64 * 1024,
	headersTimeoutMs: 20_000,
	requestTimeoutMs: 300_000,
	keepAliveTimeoutMs: 5_000,
	connectionsCheckIntervalMs: 5_000,
	jsonBodyTimeoutMs: 15_000,
	blobIdleTimeoutMs: 60_000,
	rateAuthPerMin: 10,
	rateAuthPollPerMin: 30,
	rateApiPerMin: 300,
	rateBlobPutPerMin: 60,
	rateWsConnectPerMin: 120,
	maxConcurrentExports: 2,
	historyMaxVersionsPerDoc: 1000,
	sweepIntervalMs: 30_000,
	diskCheckIntervalMs: 15_000,
	gcIntervalMs: 3_600_000,
	backupIntervalMs: 86_400_000,
	shutdownGraceMs: 3_000,
};
