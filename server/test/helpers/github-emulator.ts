// A GitHub emulator for tests: the device flow endpoints, GET /user and the follower lists, with scripted poll
// sequences and a record of every request (so tests can check what the server sent, e.g. that no scope was asked for).
import * as http from "node:http";

export interface GithubUserSpec {
	id: number;
	login: string;
	name?: string | null;
	avatarUrl?: string;
	/** Logins this user follows / is followed by (for the mutual-follow suggestions). */
	following?: string[];
	followers?: string[];
}

export type PollStep = "pending" | "slow_down" | "denied" | "expired" | "ok";

export interface RecordedRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	form: URLSearchParams | null;
	authorization: string | undefined;
}

interface Device {
	steps: PollStep[];
	user: GithubUserSpec | null;
	polls: number;
}

export class GithubEmulator {
	readonly requests: RecordedRequest[] = [];
	private readonly server: http.Server;
	private readonly queue: Array<{ steps: PollStep[]; user: GithubUserSpec | null }> = [];
	private readonly devices = new Map<string, Device>();
	private readonly tokens = new Map<string, GithubUserSpec>();
	private counter = 0;
	/** Make GET /user answer with this status (for failure tests). */
	userStatus = 200;
	/** Make every request fail with this status when set. */
	failAll: number | null = null;
	url = "";

	private constructor() {
		this.server = http.createServer((req, res) => void this.handle(req, res));
	}

	static async start(): Promise<GithubEmulator> {
		const emulator = new GithubEmulator();
		await new Promise<void>((resolve) => emulator.server.listen(0, "127.0.0.1", () => resolve()));
		const address = emulator.server.address();
		emulator.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
		return emulator;
	}

	/** The next device/code call hands out a code whose polls follow `steps`; the step "ok" signs `user` in. */
	enqueueDevice(steps: PollStep[], user: GithubUserSpec | null = null): void {
		this.queue.push({ steps, user });
	}

	count(path: string): number {
		return this.requests.filter((r) => r.path === path).length;
	}

	async close(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private json(res: http.ServerResponse, status: number, body: unknown): void {
		const payload = JSON.stringify(body);
		res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
		res.end(payload);
	}

	private async readBody(req: http.IncomingMessage): Promise<string> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks).toString("utf8");
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://emulator");
		const body = req.method === "POST" ? await this.readBody(req) : "";
		const form = req.method === "POST" ? new URLSearchParams(body) : null;
		this.requests.push({ method: req.method ?? "GET", path: url.pathname, query: url.searchParams, form, authorization: req.headers.authorization });
		if (this.failAll !== null) return this.json(res, this.failAll, { message: "emulated failure" });

		if (req.method === "POST" && url.pathname === "/login/device/code") {
			const script = this.queue.shift() ?? { steps: ["pending", "ok"] as PollStep[], user: null };
			const n = ++this.counter;
			const deviceCode = `device-code-${n}-${Math.random().toString(36).slice(2, 10)}`;
			this.devices.set(deviceCode, { steps: [...script.steps], user: script.user, polls: 0 });
			return this.json(res, 200, {
				device_code: deviceCode,
				user_code: `ABCD-${1000 + n}`,
				verification_uri: "https://github.test/login/device",
				expires_in: 900,
				interval: 5,
			});
		}

		if (req.method === "POST" && url.pathname === "/login/oauth/access_token") {
			const device = this.devices.get(form?.get("device_code") ?? "");
			if (!device) return this.json(res, 200, { error: "incorrect_device_code" });
			device.polls++;
			const step = device.steps.length > 1 ? (device.steps.shift() as PollStep) : device.steps[0];
			switch (step) {
				case "pending":
					return this.json(res, 200, { error: "authorization_pending" });
				case "slow_down":
					return this.json(res, 200, { error: "slow_down", interval: 10 });
				case "denied":
					return this.json(res, 200, { error: "access_denied" });
				case "expired":
					return this.json(res, 200, { error: "expired_token" });
				case "ok": {
					const user = device.user;
					if (!user) return this.json(res, 200, { error: "unsupported_grant_type" });
					const accessToken = `gho_emulated_${user.id}_${Math.random().toString(36).slice(2, 12)}`;
					this.tokens.set(accessToken, user);
					return this.json(res, 200, { access_token: accessToken, token_type: "bearer", scope: "" });
				}
			}
		}

		const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
		const user = bearer ? this.tokens.get(bearer) : undefined;
		if (req.method === "GET" && url.pathname === "/user") {
			if (!user || this.userStatus !== 200) return this.json(res, this.userStatus === 200 ? 401 : this.userStatus, { message: "Bad credentials" });
			return this.json(res, 200, {
				id: user.id,
				login: user.login,
				name: user.name === undefined ? user.login : user.name,
				avatar_url: user.avatarUrl ?? `https://avatars.example/u/${user.id}`,
			});
		}
		if (req.method === "GET" && (url.pathname === "/user/following" || url.pathname === "/user/followers")) {
			if (!user) return this.json(res, 401, { message: "Bad credentials" });
			const list = (url.pathname === "/user/following" ? user.following : user.followers) ?? [];
			const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
			const page = Math.max(Number(url.searchParams.get("page") ?? 1), 1);
			return this.json(
				res,
				200,
				list.slice((page - 1) * perPage, page * perPage).map((login) => ({ login })),
			);
		}
		return this.json(res, 404, { message: "Not Found" });
	}
}
