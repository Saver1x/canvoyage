// GitHub device flow client. The server asks for NO scope, uses the access token once (GET /user, plus the optional
// public follower lists) and never stores or logs it.
import { isHttpsUrl, normalizeLogin } from "../util/text.ts";

export interface DeviceStart {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	expiresIn: number;
	interval: number;
}

export type DevicePoll = { status: "pending" | "slow_down" | "expired" | "denied" } | { status: "ok"; accessToken: string };

export interface GithubUser {
	id: number;
	login: string;
	name: string | null;
	avatarUrl: string | null;
}

export class GithubError extends Error {
	/** `network`: unreachable or timed out; `response`: unexpected answer; `config`: GitHub rejected our client settings. */
	readonly kind: "network" | "response" | "config";
	constructor(kind: "network" | "response" | "config", message: string) {
		super(message);
		this.name = "GithubError";
		this.kind = kind;
	}
}

export interface GithubClientOptions {
	clientId: string;
	apiBase: string;
	oauthBase: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const USER_AGENT = "canvoyage-server";

async function readLimitedJson(response: Response): Promise<unknown> {
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (declared > MAX_RESPONSE_BYTES) throw new GithubError("response", "response too large");
	const reader = response.body?.getReader();
	if (!reader) throw new GithubError("response", "empty response");
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_RESPONSE_BYTES) {
			await reader.cancel();
			throw new GithubError("response", "response too large");
		}
		chunks.push(value);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new GithubError("response", "response is not JSON");
	}
}

export class GithubClient {
	private readonly clientId: string;
	private readonly apiBase: string;
	private readonly oauthBase: string;
	private readonly fetchImpl: typeof fetch;
	private readonly timeoutMs: number;

	constructor(options: GithubClientOptions) {
		this.clientId = options.clientId;
		this.apiBase = options.apiBase;
		this.oauthBase = options.oauthBase;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.timeoutMs = options.timeoutMs ?? 10_000;
	}

	get enabled(): boolean {
		return this.clientId !== "";
	}

	private async request(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<{ status: number; json: unknown }> {
		let response: Response;
		try {
			response = await this.fetchImpl(url, {
				method: init.method,
				headers: { "User-Agent": USER_AGENT, ...init.headers },
				body: init.body,
				redirect: "error",
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch {
			throw new GithubError("network", "GitHub is not reachable");
		}
		try {
			return { status: response.status, json: await readLimitedJson(response) };
		} catch (err) {
			if (err instanceof GithubError) throw err;
			throw new GithubError("network", "GitHub is not reachable");
		}
	}

	async deviceStart(): Promise<DeviceStart> {
		const body = new URLSearchParams({ client_id: this.clientId }).toString();
		const { status, json } = await this.request(`${this.oauthBase}/login/device/code`, {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
			body,
		});
		const j = json as Record<string, unknown> | null;
		if (status !== 200 || typeof j !== "object" || j === null || typeof j.error === "string") {
			throw new GithubError(typeof j?.error === "string" ? "config" : "response", "GitHub refused to start the login");
		}
		const deviceCode = j.device_code;
		const userCode = j.user_code;
		const verificationUri = j.verification_uri;
		const expiresIn = j.expires_in;
		const interval = j.interval;
		if (typeof deviceCode !== "string" || deviceCode.length === 0 || deviceCode.length > 200) throw new GithubError("response", "bad device code");
		if (typeof userCode !== "string" || userCode.length === 0 || userCode.length > 40) throw new GithubError("response", "bad user code");
		if (!isHttpsUrl(verificationUri, 300)) throw new GithubError("response", "bad verification address");
		const expires = Number.isFinite(expiresIn) ? Math.min(Math.max(Math.floor(expiresIn as number), 30), 3600) : 900;
		const wait = Number.isFinite(interval) ? Math.min(Math.max(Math.floor(interval as number), 1), 60) : 5;
		return { deviceCode, userCode, verificationUri, expiresIn: expires, interval: wait };
	}

	async devicePoll(deviceCode: string): Promise<DevicePoll> {
		const body = new URLSearchParams({
			client_id: this.clientId,
			device_code: deviceCode,
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		}).toString();
		const { status, json } = await this.request(`${this.oauthBase}/login/oauth/access_token`, {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
			body,
		});
		const j = json as Record<string, unknown> | null;
		if (status !== 200 || typeof j !== "object" || j === null) throw new GithubError("response", "unexpected answer from GitHub");
		if (typeof j.access_token === "string" && j.access_token.length > 0 && j.access_token.length < 1000) {
			return { status: "ok", accessToken: j.access_token };
		}
		switch (j.error) {
			case "authorization_pending":
				return { status: "pending" };
			case "slow_down":
				return { status: "slow_down" };
			case "expired_token":
			case "incorrect_device_code":
				return { status: "expired" };
			case "access_denied":
				return { status: "denied" };
			default:
				throw new GithubError("config", "GitHub login is not configured correctly");
		}
	}

	async fetchUser(accessToken: string): Promise<GithubUser> {
		const { status, json } = await this.request(`${this.apiBase}/user`, {
			method: "GET",
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				Authorization: `Bearer ${accessToken}`,
			},
		});
		const j = json as Record<string, unknown> | null;
		if (status !== 200 || typeof j !== "object" || j === null) throw new GithubError("response", "GitHub did not return the account");
		const id = j.id;
		const login = typeof j.login === "string" ? /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.exec(j.login)?.[0] : undefined;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || !login) throw new GithubError("response", "GitHub returned an unexpected account");
		const name = typeof j.name === "string" && j.name.trim() !== "" ? j.name : null;
		const avatarUrl = isHttpsUrl(j.avatar_url) ? j.avatar_url : null;
		return { id, login, name, avatarUrl };
	}

	/** Logins (lower-case) that the user follows and that follow back. Public data; at most `maxPages` pages of 100 per list. */
	async fetchMutualLogins(accessToken: string, maxPages = 5): Promise<string[]> {
		const following = await this.fetchLoginList(accessToken, "/user/following", maxPages);
		const followers = await this.fetchLoginList(accessToken, "/user/followers", maxPages);
		return [...following].filter((login) => followers.has(login));
	}

	private async fetchLoginList(accessToken: string, route: string, maxPages: number): Promise<Set<string>> {
		const logins = new Set<string>();
		for (let page = 1; page <= maxPages; page++) {
			const { status, json } = await this.request(`${this.apiBase}${route}?per_page=100&page=${page}`, {
				method: "GET",
				headers: {
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
					Authorization: `Bearer ${accessToken}`,
				},
			});
			if (status !== 200 || !Array.isArray(json)) throw new GithubError("response", "GitHub did not return the list");
			for (const item of json) {
				const login = normalizeLogin((item as { login?: unknown } | null)?.login);
				if (login) logins.add(login);
			}
			if (json.length < 100) break;
		}
		return logins;
	}
}
