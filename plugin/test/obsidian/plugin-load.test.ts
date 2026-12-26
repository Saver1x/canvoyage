// The whole plugin as Obsidian runs it: main.ts is bundled with a stub in place of the obsidian module and started on an in-memory
// Obsidian (vault with events, adapter, file manager, secret storage). Two such "Obsidians" talk through a REAL server. This is the
// part of the plugin no other test starts: onload, registrations, sign-in, share, join, the vault event wiring, restart, unload.
import "fake-indexeddb/auto";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootServer, pngBytes, sameBytes, sleep, waitUntil } from "../integration/harness.ts";
import type { ServerFixture } from "../integration/harness.ts";

// ---- what the bundled plugin expects to find in a desktop Obsidian ----
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = globalThis;
// The clipboard (the invite link is copied when it is created).
const copied: string[] = [];
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "test", clipboard: { writeText: async (text: string) => void copied.push(text) } }, configurable: true, writable: true });
// The windows ask `instanceof HTMLInputElement` about the focused element.
for (const name of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement"]) if (!(name in globals)) globals[name] = class {};
if (typeof globals.addEventListener !== "function") {
	globals.addEventListener = () => {};
	globals.removeEventListener = () => {};
}

interface FakeAppLike {
	seed(path: string, content: string | Uint8Array): void;
	userSave(path: string, content: string | Uint8Array): Promise<void>;
	userRename(from: string, to: string): Promise<void>;
	userDelete(path: string): Promise<void>;
	text(path: string): string | null;
	bytes(path: string): Uint8Array | null;
	has(path: string): boolean;
	files(folder: string): string[];
	secretStorage: { secrets: Map<string, string> };
	file(path: string): unknown;
}

/** An element of the fake DOM the plugin's windows are built from. */
interface UiLike {
	tagName: string;
	value: string;
	disabled: boolean;
	textContent: string;
	children: UiLike[];
	component: { fire(value: unknown): void } | null;
	click(): void;
	dispatch(type: string, extra?: object): void;
	hasClass(name: string): boolean;
}

interface PanelLike {
	contentEl: UiLike;
	onOpen(): Promise<void>;
	closeView(): Promise<void>;
}

interface ModalLike {
	contentEl: UiLike;
	open(): void;
	close(): void;
}

interface RuntimeLike {
	conn: { status: string; role: string | null };
	sync: { state: string; issues(): Array<{ level: string; message: string }> };
	link: { projectId: string; rootPath: string; name: string; role: string };
}

interface PluginLike {
	updates: { maybeCheck(force?: boolean): Promise<unknown>; info(): { version: string } | null };
	data: { settings: { serverUrl: string; showCursors: boolean; language: string; checkUpdates: boolean }; projects: Array<{ projectId: string; rootPath: string; revoked?: string }> };
	session: {
		loggedIn: boolean;
		token: string | null;
		user: { id: string; login: string } | null;
		setServerUrl(url: string): Promise<void>;
		init(): Promise<void>;
		devLogin(login: string, name?: string): Promise<void>;
		logout(everywhere?: boolean): Promise<void>;
		api: {
			createLink(projectId: string, options: { role: string; ttlHours: number; maxUses: number; guestAllowed: boolean }): Promise<{ code: string }>;
			acceptLink(code: string): Promise<{ project: { id: string; name: string }; role: string }>;
			setMemberRole(projectId: string, login: string, role: "editor" | "viewer"): Promise<void>;
			kickMember(projectId: string, login: string): Promise<void>;
			deleteProject(projectId: string): Promise<void>;
			getProject(projectId: string): Promise<{ links?: Array<{ code: string; url: string; deepLink: string }> }>;
		};
	};
	projects: {
		share(root: string, name: string): Promise<{ projectId: string; name: string }>;
		join(project: { id: string; name: string; role: string }, root: string): Promise<unknown>;
		runtimes_(): RuntimeLike[];
	};
	commands: Map<string, { id: string; name: string; callback?: () => void; checkCallback?: (checking: boolean) => boolean | void }>;
	views: Map<string, unknown>;
	protocolHandlers: Map<string, (params: Record<string, string>) => void>;
	editorExtensions: unknown[];
	settingTabs: Array<{ containerEl: UiLike; display(): void }>;
	ribbonIcons: unknown[];
	statusBarItems: Array<{ text: string; style: Record<string, string> }>;
	onload(): Promise<void>;
	unload(): Promise<void>;
	loadData(): Promise<unknown>;
	seedData(data: unknown): void;
}

interface PluginModule {
	CanvoyagePlugin: new (app: unknown, manifest: unknown) => PluginLike;
	createFakeApp(options: { name: string; appId: string }): FakeAppLike;
	notices: string[];
	remote: { handler: ((url: string) => { status: number; body: string } | null) | null; calls: string[] };
	// the plugin's own windows and the helpers to read and press them (only in the source build)
	PanelView: new (leaf: { app: unknown }, plugin: PluginLike) => PanelLike;
	HistoryModal: new (plugin: PluginLike, runtime: RuntimeLike, file: unknown) => ModalLike;
	InviteModal: new (plugin: PluginLike, runtime: RuntimeLike) => ModalLike;
	MembersModal: new (plugin: PluginLike, runtime: RuntimeLike) => ModalLike;
	StatusModal: new (app: unknown, runtime: RuntimeLike) => ModalLike;
	openModals: ModalLike[];
	findButton(root: UiLike, label: string | RegExp): UiLike | null;
	findInput(root: UiLike, placeholder: string | RegExp): UiLike | null;
	hasText(root: UiLike, text: string | RegExp): boolean;
	typeInto(el: UiLike, value: string): void;
	controlOf(root: UiLike, settingName: string): UiLike | null;
	allElements(root: UiLike): UiLike[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
// The bundle lives inside the project so that yjs and CodeMirror resolve to the same node_modules copies the server uses (one instance each).
fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
const outDir = fs.mkdtempSync(path.join(root, "tmp", "plugin-load-"));
const outFile = path.join(outDir, "plugin.mjs");

const stubAlias = path.join(root, "plugin", "test", "support", "obsidian-runtime-stub.ts");
// CT_PLUGIN_BUNDLE=dist/plugin/main.js runs the same scenarios against the FINISHED plugin file (the one installed into a vault) instead of the sources.
const finished = process.env.CT_PLUGIN_BUNDLE ? path.resolve(root, process.env.CT_PLUGIN_BUNDLE) : null;
let mod: PluginModule;

if (finished) {
	const stubFile = path.join(outDir, "stub.cjs");
	await build({
		entryPoints: [path.join(here, "plugin-stub-entry.ts")],
		outfile: stubFile,
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node24",
		logLevel: "error",
		tsconfig: path.join(root, "tsconfig.json"),
	});
	const nodeRequire = createRequire(import.meta.url);
	const stub = nodeRequire(stubFile) as Record<string, unknown>;
	const moduleApi = nodeRequire("node:module") as unknown as { _load(request: string, ...rest: unknown[]): unknown };
	const originalLoad = moduleApi._load;
	moduleApi._load = function (this: unknown, request: string, ...rest: unknown[]): unknown {
		return request === "obsidian" ? stub : originalLoad.call(this, request, ...rest);
	};
	// The project folder says "type": "module"; a plugin folder inside a vault does not, so the file is loaded as the CommonJS file it is.
	const asCommonJs = path.join(outDir, "main.cjs");
	fs.copyFileSync(finished, asCommonJs);
	const exported = nodeRequire(asCommonJs) as { default: PluginModule["CanvoyagePlugin"] };
	mod = { CanvoyagePlugin: exported.default, createFakeApp: stub.createFakeApp as PluginModule["createFakeApp"], notices: stub.notices as string[] } as PluginModule;
	console.log(`running against the finished plugin file ${finished}`);
} else {
	await build({
		entryPoints: [path.join(here, "plugin-entry.ts")],
		outfile: outFile,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node24",
		logLevel: "error",
		tsconfig: path.join(root, "tsconfig.json"),
		alias: { obsidian: stubAlias },
		external: ["yjs", "y-protocols", "lib0", "@codemirror/state", "@codemirror/view"],
		banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
	});
	mod = (await import(pathToFileURL(outFile).href)) as PluginModule;
}
// CodeMirror looks at `document` while it is imported and copes without one; the plugin itself only needs `document.body.classList`, so it appears afterwards.
globals.document = { activeElement: null, addEventListener() {}, removeEventListener() {}, body: { classList: { toggle() {}, add() {}, remove() {}, contains: () => false } } };

const manifest = { id: "canvoyage", name: "Canvoyage", version: "0.1.0", minAppVersion: "1.11.4", author: "test", description: "test", isDesktopOnly: true };

after(() => {
	fs.rmSync(outDir, { recursive: true, force: true });
});

let fixture: ServerFixture | null = null;
const running: PluginLike[] = [];

async function closeAll(): Promise<void> {
	for (const plugin of running.splice(0)) await plugin.unload().catch(() => undefined);
	if (fixture) await fixture.close();
	fixture = null;
}

/** A person's Obsidian: a vault, the plugin switched on, pointed at the server. */
async function openObsidian(name: string, options: { signIn?: boolean; server?: boolean; carry?: { app: FakeAppLike; data: unknown } } = {}): Promise<{ app: FakeAppLike; plugin: PluginLike }> {
	const app = options.carry?.app ?? mod.createFakeApp({ name: `${name}-vault`, appId: `app-${name}` });
	const plugin = new mod.CanvoyagePlugin(app, manifest);
	if (options.carry) plugin.seedData(options.carry.data);
	await plugin.onload();
	running.push(plugin);
	if (!options.carry && options.server !== false) await plugin.session.setServerUrl(fixture!.server.url);
	if (options.signIn !== false && options.server !== false && !options.carry) await plugin.session.devLogin(name);
	return { app, plugin };
}

const EXPECTED_COMMANDS = ["diagnostics", "file-history", "gather-outside-files", "join", "open-panel", "ping", "share-folder", "stop-following", "sync-now"];

describe("the plugin as a whole", () => {
	test("turning it on registers everything Obsidian needs and turning it off leaves nothing running", async () => {
		const errors: unknown[][] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		try {
			const app = mod.createFakeApp({ name: "solo", appId: "app-solo" });
			const plugin = new mod.CanvoyagePlugin(app, manifest);
			await plugin.onload();
			assert.deepEqual([...plugin.commands.keys()].sort(), EXPECTED_COMMANDS);
			assert.ok(plugin.views.has("canvoyage-panel"), "the side panel view is registered");
			assert.ok(plugin.protocolHandlers.has("canvoyage"), "obsidian://canvoyage links are handled");
			assert.equal(plugin.editorExtensions.length, 1, "the note editor extension is registered");
			assert.equal(plugin.settingTabs.length, 1);
			assert.equal(plugin.ribbonIcons.length, 1);
			assert.equal(plugin.statusBarItems.length, 1);
			assert.equal(plugin.statusBarItems[0]!.style.display, "none", "the status item stays hidden until there is something to show");

			// Commands that need an open canvas or file say "not now" instead of throwing.
			assert.equal(plugin.commands.get("ping")!.checkCallback!(true), false);
			assert.equal(plugin.commands.get("file-history")!.checkCallback!(true), false);
			assert.equal(plugin.commands.get("gather-outside-files")!.checkCallback!(true), false);
			plugin.commands.get("open-panel")!.callback!();
			plugin.commands.get("stop-following")!.callback!();
			plugin.commands.get("sync-now")!.callback!();
			await sleep(50);

			await plugin.unload();
			assert.deepEqual(errors, [], "nothing was reported as an error while loading and unloading");
		} finally {
			console.error = originalError;
		}
	});

	describe("with a real server", () => {
		before(async () => {
			fixture = await bootServer({});
		});
		after(closeAll);

		test("sharing a folder, joining it from another vault, and every kind of edit crossing both ways", async () => {
			const alice = await openObsidian("alice");
			const bob = await openObsidian("bob");
			assert.equal(alice.plugin.session.loggedIn, true);
			assert.equal(bob.plugin.session.loggedIn, true);
			assert.notEqual(alice.plugin.session.token, bob.plugin.session.token);

			const board = JSON.stringify({ nodes: [{ id: "a", type: "text", text: "hello", x: 0, y: 0, width: 200, height: 60 }], edges: [] }, null, "\t");
			const picture = pngBytes(11, 3000);
			alice.app.seed("Team/readme.md", "# Team\nfirst line\n");
			alice.app.seed("Team/board.canvas", board);
			alice.app.seed("Team/attachments/pic.png", picture);
			alice.app.seed("Elsewhere/private.md", "not shared\n");

			const link = await alice.plugin.projects.share("Team", "Team");
			const invite = await alice.plugin.session.api.createLink(link.projectId, { role: "editor", ttlHours: 1, maxUses: 2, guestAllowed: false });
			const accepted = await bob.plugin.session.api.acceptLink(invite.code);
			await bob.plugin.projects.join({ id: accepted.project.id, name: accepted.project.name, role: accepted.role }, "Shared/Team");

			// The newcomer receives the existing board, note and picture; the unshared note stays home.
			await waitUntil("bob has the shared files", () => bob.app.has("Shared/Team/readme.md") && bob.app.has("Shared/Team/board.canvas") && bob.app.has("Shared/Team/attachments/pic.png"), 30000);
			assert.equal(bob.app.text("Shared/Team/readme.md"), "# Team\nfirst line\n");
			assert.ok(sameBytes(bob.app.bytes("Shared/Team/attachments/pic.png"), picture), "the picture is byte-identical");
			assert.equal(JSON.parse(bob.app.text("Shared/Team/board.canvas")!).nodes.length, 1);
			assert.equal(bob.app.has("Shared/Elsewhere/private.md"), false);
			assert.equal(bob.app.files("").some((p) => p.includes("private.md")), false);

			// A saved edit travels.
			await bob.app.userSave("Shared/Team/readme.md", "# Team\nfirst line\nbob was here\n");
			await waitUntil("alice receives bob's edit", () => alice.app.text("Team/readme.md") === "# Team\nfirst line\nbob was here\n", 30000);

			// A new note, a new picture (as pasted), a changed board.
			await alice.app.userSave("Team/ideas.md", "ideas\n");
			const pasted = pngBytes(12, 4000);
			await alice.app.userSave("Team/attachments/pasted.png", pasted);
			const board2 = JSON.parse(board) as { nodes: Array<Record<string, unknown>>; edges: unknown[] };
			board2.nodes.push({ id: "b", type: "text", text: "added by alice", x: 300, y: 0, width: 200, height: 60 });
			await alice.app.userSave("Team/board.canvas", JSON.stringify(board2, null, "\t"));
			await waitUntil("bob receives the new files", () => bob.app.has("Shared/Team/ideas.md") && bob.app.has("Shared/Team/attachments/pasted.png"), 30000);
			assert.ok(sameBytes(bob.app.bytes("Shared/Team/attachments/pasted.png"), pasted));
			await waitUntil("bob receives the board change", () => (JSON.parse(bob.app.text("Shared/Team/board.canvas") ?? "{}").nodes ?? []).length === 2, 30000);

			// A rename and a delete.
			await bob.app.userRename("Shared/Team/ideas.md", "Shared/Team/plans.md");
			await waitUntil("alice sees the rename", () => alice.app.has("Team/plans.md") && !alice.app.has("Team/ideas.md"), 30000);
			assert.equal(alice.app.text("Team/plans.md"), "ideas\n");
			await alice.app.userDelete("Team/plans.md");
			await waitUntil("bob sees the deletion", () => !bob.app.has("Shared/Team/plans.md"), 30000);

			// Both sides end with the same files and no errors were reported to the people.
			await waitUntil("trees match", () => {
				const a = alice.app.files("Team").map((p) => p.slice("Team/".length));
				const b = bob.app.files("Shared/Team").map((p) => p.slice("Shared/Team/".length));
				return a.length === b.length && a.every((p, i) => p === b[i]);
			}, 30000);
			for (const person of [alice, bob]) {
				const runtime = person.plugin.projects.runtimes_()[0]!;
				assert.equal(runtime.conn.status, "online");
				assert.deepEqual(runtime.sync.issues().filter((i) => i.level === "error"), []);
			}
			assert.deepEqual(
				mod.notices.filter((n) => /Не удалось|Could not|error|ошибк/i.test(n)),
				[],
				"nobody was shown an error message",
			);
		});

		test("a restart of Obsidian signs in again by itself and the shared folder resumes without duplicates", async () => {
			const carol = await openObsidian("carol");
			carol.app.seed("Notes/a.md", "alpha\n");
			const link = await carol.plugin.projects.share("Notes", "Notes");
			await waitUntil("the project is online", () => carol.plugin.projects.runtimes_()[0]?.conn.status === "online", 30000);
			const token = carol.plugin.session.token;
			assert.ok(token);

			// "Close Obsidian": the plugin stops, its saved data and the vault stay.
			const data = await carol.plugin.loadData();
			await carol.plugin.unload();
			running.splice(running.indexOf(carol.plugin), 1);
			// Something changes in the vault while Obsidian is closed.
			carol.app.seed("Notes/b.md", "written while closed\n");

			// "Open Obsidian again": nobody signs in, nothing is shared again.
			const again = await openObsidian("carol", { carry: { app: carol.app, data } });
			await waitUntil("the session is restored", () => again.plugin.session.loggedIn, 30000);
			assert.equal(again.plugin.session.token, token, "the stored session is reused");
			await waitUntil("the project resumes", () => again.plugin.projects.runtimes_()[0]?.conn.status === "online", 30000);
			assert.equal(again.plugin.data.projects.length, 1, "the link was kept, not duplicated");
			assert.equal(again.plugin.data.projects[0]!.projectId, link.projectId);

			// What was written while it was closed is picked up and reaches a friend who joins now.
			const friend = await openObsidian("dave");
			const invite = await again.plugin.session.api.createLink(link.projectId, { role: "viewer", ttlHours: 1, maxUses: 1, guestAllowed: false });
			const accepted = await friend.plugin.session.api.acceptLink(invite.code);
			await friend.plugin.projects.join({ id: accepted.project.id, name: accepted.project.name, role: accepted.role }, "Notes");
			await waitUntil("the friend has both notes", () => friend.app.text("Notes/a.md") === "alpha\n" && friend.app.text("Notes/b.md") === "written while closed\n", 30000);
			assert.equal(friend.plugin.projects.runtimes_()[0]!.conn.role, "viewer");
		});

		/** `owner` shares `Team` with one note; `guest` joins it at `Shared/Team` with the given role. Returns the project id. */
		async function shareWith(owner: { app: FakeAppLike; plugin: PluginLike }, guest: { app: FakeAppLike; plugin: PluginLike }, role: "editor" | "viewer"): Promise<string> {
			owner.app.seed("Team/readme.md", "start\n");
			const link = await owner.plugin.projects.share("Team", "Team");
			const invite = await owner.plugin.session.api.createLink(link.projectId, { role, ttlHours: 1, maxUses: 1, guestAllowed: false });
			const accepted = await guest.plugin.session.api.acceptLink(invite.code);
			await guest.plugin.projects.join({ id: accepted.project.id, name: accepted.project.name, role: accepted.role }, "Shared/Team");
			await waitUntil("the guest has the note", () => guest.app.text("Shared/Team/readme.md") === "start\n", 30000);
			return link.projectId;
		}

		test("a viewer receives changes but cannot publish his own, and becomes able to when promoted", async () => {
			const owner = await openObsidian("gina");
			const viewer = await openObsidian("hank");
			const projectId = await shareWith(owner, viewer, "viewer");
			await waitUntil("the viewer knows his role", () => viewer.plugin.projects.runtimes_()[0]?.conn.role === "viewer", 30000);

			await owner.app.userSave("Team/readme.md", "start\nfrom the owner\n");
			await waitUntil("the viewer receives the owner's change", () => viewer.app.text("Shared/Team/readme.md") === "start\nfrom the owner\n", 30000);

			await viewer.app.userSave("Shared/Team/mine.md", "the viewer's own note\n");
			await sleep(2500);
			assert.equal(owner.app.has("Team/mine.md"), false, "a viewer's new note is not published");

			await owner.plugin.session.api.setMemberRole(projectId, "hank", "editor");
			await waitUntil("the viewer's note is published after the promotion", () => owner.app.text("Team/mine.md") === "the viewer's own note\n", 30000);
			assert.equal(viewer.plugin.projects.runtimes_()[0]!.conn.role, "editor");
		});

		test("a removed member is told, keeps his files and stops receiving; a deleted project is announced the same way", async () => {
			const owner = await openObsidian("ivy");
			const member = await openObsidian("jack");
			const projectId = await shareWith(owner, member, "editor");
			const before = mod.notices.length;

			await owner.plugin.session.api.kickMember(projectId, "jack");
			await waitUntil("the member's link is cut off", () => member.plugin.data.projects.length === 1 && member.plugin.data.projects[0]!.revoked === "kicked", 30000);
			assert.ok(mod.notices.slice(before).some((n) => /removed|исключили/i.test(n)), "the member is told why syncing stopped");
			assert.equal(member.plugin.projects.runtimes_().length, 0, "nothing keeps running for the cut-off link");
			assert.equal(member.app.text("Shared/Team/readme.md"), "start\n", "his files stay");

			await owner.app.userSave("Team/readme.md", "start\nafter the removal\n");
			await sleep(1500);
			assert.equal(member.app.text("Shared/Team/readme.md"), "start\n", "nothing more arrives");

			// A second member sees the owner delete the whole project.
			const other = await openObsidian("kate");
			const invite = await owner.plugin.session.api.createLink(projectId, { role: "editor", ttlHours: 1, maxUses: 1, guestAllowed: false });
			const accepted = await other.plugin.session.api.acceptLink(invite.code);
			await other.plugin.projects.join({ id: accepted.project.id, name: accepted.project.name, role: accepted.role }, "Elsewhere");
			await waitUntil("the other member has the files", () => other.app.has("Elsewhere/readme.md"), 30000);
			await owner.plugin.session.api.deleteProject(projectId);
			await waitUntil("the other member's link reports the deletion", () => other.plugin.data.projects[0]?.revoked === "deleted", 30000);
			assert.ok(other.app.has("Elsewhere/readme.md"), "his files stay after the owner deleted the project");
		});

		test("two vaults on one computer keep separate sessions and separate local copies", async () => {
			const one = await openObsidian("erin");
			const two = await openObsidian("frank");
			assert.notEqual(one.plugin.session.user!.id, two.plugin.session.user!.id);
			const keys1 = [...one.app.secretStorage.secrets.keys()];
			const keys2 = [...two.app.secretStorage.secrets.keys()];
			assert.equal(keys1.length, 1);
			assert.equal(keys2.length, 1);
			assert.notEqual(keys1[0], keys2[0], "the secret ids differ per vault");
			// Signing one out never touches the other.
			await one.plugin.session.logout();
			assert.equal(one.plugin.session.loggedIn, false);
			assert.equal(two.plugin.session.loggedIn, true);
			assert.ok(two.app.secretStorage.secrets.get(keys2[0]!), "the other vault's token is intact");
		});
	});
});

describe("the plugin's own windows", { skip: finished ? "needs the source build (the finished file exports only the plugin)" : false }, () => {
	before(async () => {
		fixture = await bootServer({});
	});
	after(closeAll);

	const lastModal = (): ModalLike => {
		const modal = mod.openModals[mod.openModals.length - 1];
		if (!modal) throw new Error("no window is open");
		return modal;
	};

	/** A person with no server set yet and a panel open, like a first start. */
	async function freshPerson(name: string): Promise<{ app: FakeAppLike; plugin: PluginLike; panel: PanelLike }> {
		const person = await openObsidian(name, { server: false });
		const panel = new mod.PanelView({ app: person.app }, person.plugin);
		await panel.onOpen();
		return { ...person, panel };
	}

	/** The first-start steps through the panel: type the address, save it, sign in with the test login. */
	async function signInThroughPanel(person: { plugin: PluginLike; panel: PanelLike }, name: string): Promise<void> {
		const { panel } = person;
		mod.typeInto(mod.findInput(panel.contentEl, "https://…")!, fixture!.server.url);
		mod.findButton(panel.contentEl, "Save address")!.click();
		await waitUntil(`${name} is offered the test sign-in`, () => mod.findButton(panel.contentEl, "Sign in (test)") !== null, 30000);
		mod.typeInto(mod.findInput(panel.contentEl, "Test sign-in: name")!, name);
		mod.findButton(panel.contentEl, "Sign in (test)")!.click();
		await waitUntil(`${name} is signed in`, () => person.plugin.session.loggedIn && mod.hasText(panel.contentEl, `(@${name})`) && mod.hasText(panel.contentEl, "Projects"), 30000);
	}

	test("the settings render and change what they say they change", async () => {
		const solo = await openObsidian("sara", { server: false });
		const tab = solo.plugin.settingTabs[0]!;
		tab.display();
		for (const text of ["Server address", "Interface language", "Show other people's cursors", "Canvas mode", "Diagnostics"]) assert.ok(mod.hasText(tab.containerEl, text), `the settings show "${text}"`);

		mod.controlOf(tab.containerEl, "Server address")!.component!.fire(fixture!.server.url);
		await waitUntil("the plugin takes the server address", () => solo.plugin.data.settings.serverUrl === fixture!.server.url, 30000);

		mod.controlOf(tab.containerEl, "Show other people's cursors")!.component!.fire(false);
		await waitUntil("the cursor switch is stored", () => solo.plugin.data.settings.showCursors === false, 30000);
		const saved = (await solo.plugin.loadData()) as { settings: { showCursors: boolean } };
		assert.equal(saved.settings.showCursors, false, "it reached the saved data too");

		mod.controlOf(tab.containerEl, "Interface language")!.component!.fire("ru");
		await waitUntil("the settings switch to Russian", () => mod.hasText(tab.containerEl, "Адрес сервера"), 30000);
		mod.controlOf(tab.containerEl, "Язык интерфейса")!.component!.fire("en");
		await waitUntil("and back", () => mod.hasText(tab.containerEl, "Server address"), 30000);

		mod.findButton(tab.containerEl, "Run")!.click();
		const diagnostics = lastModal();
		assert.ok(mod.hasText(diagnostics.contentEl, "Canvoyage 0.1.0"), "the diagnostics name the plugin version");
		assert.ok(mod.hasText(diagnostics.contentEl, "Obsidian API"), "and the Obsidian version it ran on");
		diagnostics.close();
	});

	test("the update reminder: a newer release shows in the panel and in one notice, never installs anything, and can be switched off", async () => {
		const person = await freshPerson("ursula");
		const { panel, plugin } = person;
		assert.ok(!mod.hasText(panel.contentEl, "is out (you have"), "nothing to report at first");
		const releaseUrl = /^https:\/\/api\.github\.com\/repos\/Saver1x\/canvoyage\/releases\/latest$/;
		mod.remote.calls.length = 0;
		mod.remote.handler = (url) => (releaseUrl.test(url) ? { status: 200, body: JSON.stringify({ tag_name: "v0.9.0", html_url: "https://github.com/Saver1x/canvoyage/releases/tag/v0.9.0" }) } : null);
		const noticesBefore = mod.notices.length;
		await plugin.updates.maybeCheck(true);
		assert.equal(plugin.updates.info()?.version, "0.9.0");
		await waitUntil("the panel announces the new version", () => mod.hasText(panel.contentEl, "Version 0.9.0 is out (you have 0.1.0)"), 30000);
		assert.ok(mod.hasText(panel.contentEl, "Check for updates"), "and says how to update");
		assert.ok(mod.hasText(panel.contentEl, "Release page"));
		assert.equal(mod.notices.slice(noticesBefore).filter((n) => /0\.9\.0/.test(n)).length, 1, "one notice");
		await plugin.updates.maybeCheck(true);
		assert.equal(mod.notices.slice(noticesBefore).filter((n) => /0\.9\.0/.test(n)).length, 1, "the same version is announced only once");
		assert.deepEqual([...new Set(mod.remote.calls)], ["https://api.github.com/repos/Saver1x/canvoyage/releases/latest"], "the only address asked is the releases API of the plugin's repository");

		// Not due again for a day: an ordinary check makes no request.
		const callsBefore = mod.remote.calls.length;
		await plugin.updates.maybeCheck();
		assert.equal(mod.remote.calls.length, callsBefore, "no second request within a day");

		// The saved reminder survives a restart, and a plugin that is up to date shows nothing.
		const saved = (await plugin.loadData()) as { updates?: { latest: string; notified: string } };
		assert.equal(saved.updates?.latest, "0.9.0");
		assert.equal(saved.updates?.notified, "0.9.0");

		// The switch in the settings turns the daily look off.
		const tab = plugin.settingTabs[0]!;
		tab.display();
		mod.controlOf(tab.containerEl, "Remind me about updates")!.component!.fire(false);
		await waitUntil("the switch is stored", () => plugin.data.settings.checkUpdates === false, 30000);
		const other = await openObsidian("vera", { server: false });
		other.plugin.data.settings.checkUpdates = false;
		mod.remote.calls.length = 0;
		await other.plugin.updates.maybeCheck();
		assert.equal(mod.remote.calls.length, 0, "switched off: no request at all");
		mod.remote.handler = null;
		await panel.closeView();
	});
	test("a friend without a GitHub account joins as a guest through the join window and gets the files", async () => {
		const owner = await openObsidian("xena");
		owner.app.seed("Notes/readme.md", "for guests\n");
		const link = await owner.plugin.projects.share("Notes", "Notes");
		const invite = await owner.plugin.session.api.createLink(link.projectId, { role: "editor", ttlHours: 24, maxUses: 5, guestAllowed: true });

		const guest = await freshPerson("gus");
		try {
			// Only the server address is known; nobody has signed in.
			mod.typeInto(mod.findInput(guest.panel.contentEl, "https://…")!, fixture!.server.url);
			mod.findButton(guest.panel.contentEl, "Save address")!.click();
			await waitUntil("the panel offers to join by link", () => mod.findButton(guest.panel.contentEl, "Join by link…") !== null && !mod.hasText(guest.panel.contentEl, "Got an invite link?"), 30000);
			mod.findButton(guest.panel.contentEl, "Join by link…")!.click();
			const join = lastModal();
			mod.controlOf(join.contentEl, "Invite link or code")!.component!.fire(invite.code);
			mod.findButton(join.contentEl, "Check link")!.click();
			await waitUntil("the guest option appears", () => mod.findButton(join.contentEl, "Join as a guest") !== null, 30000);
			assert.ok(mod.hasText(join.contentEl, 'Project "Notes"'));
			// A guest has to give a name first.
			mod.findButton(join.contentEl, "Join as a guest")!.click();
			await waitUntil("the empty name is refused", () => mod.notices.some((n) => /Enter a name/.test(n)), 30000);
			mod.controlOf(join.contentEl, "Your name (guest sign-in)")!.component!.fire("Gus");
			mod.findButton(join.contentEl, "Join as a guest")!.click();
			await waitUntil("the guest has the files", () => guest.app.text("Shared/Notes/readme.md") === "for guests\n", 30000);
			assert.equal(guest.plugin.session.user?.login.startsWith("guest") || guest.plugin.session.loggedIn, true);
			await waitUntil("the panel shows the guest and the project", () => mod.hasText(guest.panel.contentEl, "guest") && mod.hasText(guest.panel.contentEl, "Notes"), 30000);
			assert.equal(mod.hasText(guest.panel.contentEl, "Friends"), false, "a guest has no friend list");
			assert.equal(mod.findButton(guest.panel.contentEl, "Share a folder…"), null, "a guest cannot publish folders");
		} finally {
			await guest.panel.closeView();
		}
	});
	test("through the panel: sign in, share a folder, invite, another person joins, members, history, status, leave", async () => {
		const noticesAtStart = mod.notices.length;
		const uma = await freshPerson("uma");
		const vera = await freshPerson("vera");
		try {
			// First start: no server yet, so joining by link comes first and the address of an own server is the second way.
			assert.ok(mod.hasText(uma.panel.contentEl, "Got an invite link? Start with it:"));
			assert.ok(mod.findButton(uma.panel.contentEl, "Join by link…"), "the join button is offered before any server is known");
			await signInThroughPanel(uma, "uma");
			await signInThroughPanel(vera, "vera");

			// Uma shares a folder with the dialog.
			uma.app.seed("Docs/a.md", "hello\n");
			mod.findButton(uma.panel.contentEl, "Share a folder…")!.click();
			const share = lastModal();
			mod.controlOf(share.contentEl, "Folder")!.component!.fire("Docs");
			mod.controlOf(share.contentEl, "Project name")!.component!.fire("Docs project");
			assert.ok(mod.hasText(share.contentEl, "Will be published: notes and canvases: 1, attachments: 0"), "the dialog tells what will be published");
			mod.findButton(share.contentEl, "Share")!.click();
			await waitUntil("the project shows in uma's panel", () => mod.hasText(uma.panel.contentEl, "Docs project") && mod.findButton(uma.panel.contentEl, "Invite…") !== null, 30000);
			assert.equal(mod.openModals.length, 0, "the dialog closed itself");
			assert.ok(mod.hasText(uma.panel.contentEl, "Folder: Docs"));
			const projectId = uma.plugin.data.projects[0]!.projectId;

			// She makes an invitation link.
			mod.findButton(uma.panel.contentEl, "Invite…")!.click();
			const invite = lastModal();
			await waitUntil("the invite dialog is built", () => mod.findButton(invite.contentEl, "Create link") !== null, 30000);
			mod.findButton(invite.contentEl, "Create link")!.click();
			await waitUntil("the link appears in the list", () => mod.hasText(invite.contentEl, /editor · 0\/10/), 30000);
			assert.ok(copied.some((text) => /^obsidian:\/\/canvoyage\?|\/join\//.test(text)), "creating the link copies it to the clipboard");
			invite.close();
			const detail = await uma.plugin.session.api.getProject(projectId);
			const link = detail.links?.[0];
			assert.ok(link, "the server lists the new link");
			const address = link.deepLink || link.url;

			// Vera joins with it from her own panel.
			mod.findButton(vera.panel.contentEl, "Join by link…")!.click();
			const join = lastModal();
			mod.controlOf(join.contentEl, "Invite link or code")!.component!.fire(address);
			mod.findButton(join.contentEl, "Check link")!.click();
			await waitUntil("the link was checked", () => {
				// A link that names another spelling of the server asks first; the answer is yes.
				const top = mod.openModals[mod.openModals.length - 1];
				if (top && top !== join) mod.findButton(top.contentEl, "Yes")?.click();
				return mod.hasText(join.contentEl, 'Project "Docs project"');
			}, 30000);
			assert.ok(mod.hasText(join.contentEl, "owner @uma"), "the dialog names the owner");
			mod.findButton(join.contentEl, "Join")!.click();
			await waitUntil("vera has the shared note", () => vera.app.text("Shared/Docs project/a.md") === "hello\n", 30000);
			await waitUntil("vera's panel shows the project", () => mod.hasText(vera.panel.contentEl, "Docs project") && mod.findButton(vera.panel.contentEl, "Leave project") !== null, 30000);

			// Uma sees Vera among the members and makes her a viewer.
			mod.findButton(uma.panel.contentEl, "Members")!.click();
			const members = lastModal();
			await waitUntil("both are listed", () => mod.hasText(members.contentEl, "(@uma)") && mod.hasText(members.contentEl, "(@vera)"), 30000);
			const roleSelect = mod.allElements(members.contentEl).find((el) => el.tagName === "SELECT");
			assert.ok(roleSelect, "the owner can change a member's role");
			roleSelect.value = "viewer";
			roleSelect.dispatch("change");
			await waitUntil("vera is a viewer now", () => vera.plugin.projects.runtimes_()[0]?.conn.role === "viewer", 30000);
			members.close();

			// The status window opens and reports health.
			mod.findButton(vera.panel.contentEl, "Status")!.click();
			const status = lastModal();
			assert.ok(mod.hasText(status.contentEl, 'Status of "Docs project"'));
			status.close();

			// History of the shared note: a labelled snapshot can be saved and is listed.
			const runtime = uma.plugin.projects.runtimes_()[0]!;
			const history = new mod.HistoryModal(uma.plugin, runtime, uma.app.file("Docs/a.md"));
			history.open();
			await waitUntil("the history window is ready", () => mod.findButton(history.contentEl, "Save a snapshot now") !== null && !mod.hasText(history.contentEl, "Loading…"), 30000);
			const windowsBefore = mod.openModals.length;
			mod.findButton(history.contentEl, "Save a snapshot now")!.click();
			await waitUntil("the label prompt opens", () => mod.openModals.length === windowsBefore + 1, 30000);
			const prompt = lastModal();
			const labelField = mod.allElements(prompt.contentEl).find((el) => el.tagName === "INPUT");
			assert.ok(labelField);
			mod.typeInto(labelField, "first");
			mod.findButton(prompt.contentEl, "OK")!.click();
			await waitUntil("the snapshot is listed", () => mod.hasText(history.contentEl, "«first»"), 30000);
			mod.findButton(history.contentEl, "Preview")!.click();
			await waitUntil("the preview shows the text", () => mod.hasText(history.contentEl, "hello"), 30000);
			history.close();

			// A friend who clicks the obsidian:// link: the plugin's protocol handler opens the join window already filled in.
			const wes = await freshPerson("wes");
			try {
				await signInThroughPanel(wes, "wes");
				const handler = wes.plugin.protocolHandlers.get("canvoyage");
				assert.ok(handler, "the plugin handles obsidian://canvoyage links");
				const noticesBefore = mod.notices.length;
				handler({ op: "nonsense" });
				assert.ok(mod.notices.slice(noticesBefore).some((n) => /Unknown Canvoyage link/.test(n)), "a link that is not a join link is refused politely");
				handler({ op: "join", code: link.code, server: fixture!.server.url });
				const opened = lastModal();
				await waitUntil("the join window shows the project", () => {
					const top = mod.openModals[mod.openModals.length - 1];
					if (top && top !== opened) mod.findButton(top.contentEl, "Yes")?.click();
					return mod.hasText(opened.contentEl, 'Project "Docs project"');
				}, 30000);
				mod.findButton(opened.contentEl, "Join")!.click();
				await waitUntil("wes has the shared note", () => wes.app.text("Shared/Docs project/a.md") === "hello\n", 30000);
			} finally {
				await wes.panel.closeView();
			}
			// Vera leaves: she confirms, the link disappears, her files stay.
			mod.findButton(vera.panel.contentEl, "Leave project")!.click();
			await waitUntil("the confirmation opens", () => mod.openModals.length > 0 && mod.findButton(lastModal().contentEl, "Yes") !== null, 30000);
			mod.findButton(lastModal().contentEl, "Yes")!.click();
			await waitUntil("vera's project list is empty", () => vera.plugin.data.projects.length === 0 && mod.hasText(vera.panel.contentEl, "No projects yet."), 30000);
			assert.equal(vera.app.text("Shared/Docs project/a.md"), "hello\n", "her copy of the files stays");
			assert.deepEqual(
				mod.notices.slice(noticesAtStart).filter((n) => /Не удалось|Could not|error|ошибк/i.test(n)),
				[],
				"nobody was shown an error message",
			);
		} finally {
			await uma.panel.closeView();
			await vera.panel.closeView();
		}
	});
});
