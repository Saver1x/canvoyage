// A thin HTTP client for the server API, with helpers for the common set-up steps of tests.
export interface ApiResult<T = any> {
	status: number;
	headers: Headers;
	/** Parsed JSON body, or null when the body is empty or not JSON. */
	json: T;
	text: string;
	bytes: Uint8Array;
}

export interface CallOptions {
	token?: string | null;
	body?: unknown;
	headers?: Record<string, string>;
	raw?: Uint8Array | string;
	signal?: AbortSignal;
}

export class Api {
	/** Changes when the test server restarts on another port, so sessions keep working. */
	baseUrl: string;

	constructor(baseUrl: string) {
		this.baseUrl = baseUrl;
	}

	async call<T = any>(method: string, path: string, options: CallOptions = {}): Promise<ApiResult<T>> {
		const headers: Record<string, string> = { ...(options.headers ?? {}) };
		if (options.token) headers.Authorization = `Bearer ${options.token}`;
		let body: BodyInit | undefined;
		if (options.raw !== undefined) {
			body = options.raw as BodyInit;
		} else if (options.body !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(options.body);
		}
		const response = await fetch(this.baseUrl + path, { method, headers, body, signal: options.signal });
		const bytes = new Uint8Array(await response.arrayBuffer());
		const text = new TextDecoder().decode(bytes);
		let json: unknown = null;
		try {
			json = text === "" ? null : JSON.parse(text);
		} catch {
			json = null;
		}
		return { status: response.status, headers: response.headers, json: json as T, text, bytes };
	}

	get<T = any>(path: string, token?: string | null): Promise<ApiResult<T>> {
		return this.call<T>("GET", path, { token });
	}
	post<T = any>(path: string, body?: unknown, token?: string | null): Promise<ApiResult<T>> {
		return this.call<T>("POST", path, { token, body: body ?? {} });
	}
	patch<T = any>(path: string, body: unknown, token?: string | null): Promise<ApiResult<T>> {
		return this.call<T>("PATCH", path, { token, body });
	}
	del<T = any>(path: string, token?: string | null): Promise<ApiResult<T>> {
		return this.call<T>("DELETE", path, { token });
	}

	/** Sign in with the dev login (the test server enables it). */
	async dev(login: string, name?: string): Promise<{ token: string; user: any }> {
		const r = await this.post("/api/auth/dev", name ? { login, name } : { login });
		if (r.status !== 200) throw new Error(`dev login failed: ${r.status} ${r.text}`);
		return r.json;
	}
}

/** A signed-in user of the test server with short-hands for authenticated calls. */
export class Session {
	readonly api: Api;
	readonly token: string;
	readonly user: { id: string; login: string; name: string; color: string };

	constructor(api: Api, token: string, user: Session["user"]) {
		this.api = api;
		this.token = token;
		this.user = user;
	}

	static async login(api: Api, login: string, name?: string): Promise<Session> {
		const { token, user } = await api.dev(login, name);
		return new Session(api, token, user);
	}

	get<T = any>(path: string): Promise<ApiResult<T>> {
		return this.api.get<T>(path, this.token);
	}
	post<T = any>(path: string, body?: unknown): Promise<ApiResult<T>> {
		return this.api.post<T>(path, body, this.token);
	}
	patch<T = any>(path: string, body: unknown): Promise<ApiResult<T>> {
		return this.api.patch<T>(path, body, this.token);
	}
	del<T = any>(path: string): Promise<ApiResult<T>> {
		return this.api.del<T>(path, this.token);
	}
	call<T = any>(method: string, path: string, options: CallOptions = {}): Promise<ApiResult<T>> {
		return this.api.call<T>(method, path, { ...options, token: this.token });
	}

	/** Create a project and return its id. */
	async createProject(name = "Project"): Promise<string> {
		const r = await this.post("/api/projects", { name });
		if (r.status !== 200) throw new Error(`create project failed: ${r.status} ${r.text}`);
		return r.json.project.id;
	}

	/** Befriend another session (request + accept). */
	async befriend(other: Session): Promise<void> {
		const a = await this.post("/api/friends/requests", { login: other.user.login });
		if (a.status !== 200) throw new Error(`friend request failed: ${a.status} ${a.text}`);
		if (a.json.status !== "accepted") {
			const b = await other.post(`/api/friends/requests/${encodeURIComponent(this.user.login)}/accept`);
			if (b.status !== 204) throw new Error(`accept failed: ${b.status} ${b.text}`);
		}
	}

	/** Invite a friend directly and have them accept. Returns the role they got. */
	async addMember(projectId: string, other: Session, role: "editor" | "viewer"): Promise<void> {
		await this.befriend(other).catch(() => undefined);
		const inv = await this.post(`/api/projects/${projectId}/invitations`, { login: other.user.login, role });
		if (inv.status !== 200) throw new Error(`invite failed: ${inv.status} ${inv.text}`);
		const acc = await other.post(`/api/invitations/${inv.json.invitation.id}/accept`);
		if (acc.status !== 200) throw new Error(`accept invitation failed: ${acc.status} ${acc.text}`);
	}
}
