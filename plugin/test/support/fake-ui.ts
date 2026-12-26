// A minimal DOM with Obsidian's element helpers (createEl, createDiv, empty, addClass, setText ...) and fakes of the Obsidian UI classes
// the plugin builds its windows from (Modal, ItemView, PluginSettingTab, Setting and its controls). Enough to open the plugin's own panel,
// settings and dialogs, read what they show and press their buttons. Not a browser: no layout, no focus, no real events.

export interface ElementInfo {
	text?: string;
	cls?: string | string[];
	attr?: Record<string, string>;
	title?: string;
	type?: string;
	href?: string;
	value?: string;
	placeholder?: string;
}

type Listener = (event: FakeEvent) => void;

export interface FakeEvent {
	type: string;
	key?: string;
	target: UiElement;
	preventDefault(): void;
	stopPropagation(): void;
}

export class UiElement {
	readonly tagName: string;
	children: UiElement[] = [];
	parentElement: UiElement | null = null;
	classes = new Set<string>();
	attrs: Record<string, string> = {};
	style: Record<string, string> = {};
	ownText = "";
	value = "";
	checked = false;
	disabled = false;
	selected = false;
	title = "";
	type = "";
	placeholder = "";
	href = "";
	src = "";
	alt = "";
	referrerPolicy = "";
	/** The Setting control (text, toggle, dropdown ...) this element belongs to, so tests can drive it. */
	component: { fire(value?: unknown): void } | null = null;
	private listeners = new Map<string, Listener[]>();

	constructor(tag: string) {
		this.tagName = tag.toUpperCase();
	}

	get textContent(): string {
		return this.ownText + this.children.map((child) => child.textContent).join("");
	}

	get className(): string {
		return [...this.classes].join(" ");
	}

	createEl(tag: string, info?: string | ElementInfo, callback?: (el: UiElement) => void): UiElement {
		const el = new UiElement(tag);
		const options: ElementInfo = typeof info === "string" ? { cls: info } : (info ?? {});
		if (options.cls) for (const name of (Array.isArray(options.cls) ? options.cls : options.cls.split(/\s+/)).filter(Boolean)) el.classes.add(name);
		if (options.text !== undefined) el.ownText = options.text;
		if (options.title !== undefined) el.title = options.title;
		if (options.type !== undefined) el.type = options.type;
		if (options.href !== undefined) el.href = options.href;
		if (options.value !== undefined) el.value = options.value;
		if (options.placeholder !== undefined) el.placeholder = options.placeholder;
		if (options.attr) for (const [name, value] of Object.entries(options.attr)) el.attrs[name] = value;
		this.appendChild(el);
		callback?.(el);
		return el;
	}

	createDiv(info?: string | ElementInfo, callback?: (el: UiElement) => void): UiElement {
		return this.createEl("div", info, callback);
	}

	createSpan(info?: string | ElementInfo, callback?: (el: UiElement) => void): UiElement {
		return this.createEl("span", info, callback);
	}

	appendChild(child: UiElement): UiElement {
		child.parentElement?.removeChild(child);
		child.parentElement = this;
		this.children.push(child);
		return child;
	}

	append(...nodes: UiElement[]): void {
		for (const node of nodes) this.appendChild(node);
	}

	removeChild(child: UiElement): void {
		this.children = this.children.filter((c) => c !== child);
		child.parentElement = null;
	}

	remove(): void {
		this.parentElement?.removeChild(this);
	}

	empty(): void {
		for (const child of this.children) child.parentElement = null;
		this.children = [];
		this.ownText = "";
	}

	setText(text: string): void {
		this.empty();
		this.ownText = text;
	}

	addClass(...names: string[]): void {
		for (const name of names) this.classes.add(name);
	}

	removeClass(...names: string[]): void {
		for (const name of names) this.classes.delete(name);
	}

	toggleClass(name: string, on: boolean): void {
		if (on) this.classes.add(name);
		else this.classes.delete(name);
	}

	hasClass(name: string): boolean {
		return this.classes.has(name);
	}

	setAttr(name: string, value: string): void {
		this.attrs[name] = value;
	}

	setAttribute(name: string, value: string): void {
		this.attrs[name] = value;
	}

	getAttribute(name: string): string | null {
		return this.attrs[name] ?? null;
	}

	contains(other: UiElement | null): boolean {
		for (let node: UiElement | null = other; node; node = node.parentElement) if (node === this) return true;
		return false;
	}

	addEventListener(type: string, listener: Listener): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	removeEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== listener));
	}

	dispatch(type: string, extra: Partial<FakeEvent> = {}): void {
		const event: FakeEvent = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra };
		for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
	}

	click(): void {
		if (this.disabled) return;
		this.dispatch("click");
	}

	focus(): void {}
	select(): void {}
	scrollIntoView(): void {}
}

// ---- helpers for tests ----

export function allElements(root: UiElement): UiElement[] {
	const out: UiElement[] = [];
	const visit = (el: UiElement) => {
		out.push(el);
		for (const child of el.children) visit(child);
	};
	visit(root);
	return out;
}

function matches(text: string, wanted: string | RegExp): boolean {
	return typeof wanted === "string" ? text.trim() === wanted : wanted.test(text);
}

export function findButton(root: UiElement, label: string | RegExp): UiElement | null {
	return allElements(root).find((el) => el.tagName === "BUTTON" && matches(el.textContent, label)) ?? null;
}

export function findInput(root: UiElement, placeholder: string | RegExp): UiElement | null {
	return allElements(root).find((el) => el.tagName === "INPUT" && matches(el.placeholder, placeholder)) ?? null;
}

export function hasText(root: UiElement, text: string | RegExp): boolean {
	const content = root.textContent;
	return typeof text === "string" ? content.includes(text) : text.test(content);
}

/** Types into a text field: sets the value and tells whoever listens, as the browser does. */
export function typeInto(el: UiElement, value: string): void {
	el.value = value;
	el.dispatch("input");
	el.dispatch("change");
}

/** Finds the control of the Setting with this name (the text shown as its title) and returns its element. */
export function controlOf(root: UiElement, settingName: string): UiElement | null {
	for (const item of allElements(root)) {
		if (!item.hasClass("setting-item")) continue;
		const name = item.children.find((c) => c.hasClass("setting-item-info"))?.children.find((c) => c.hasClass("setting-item-name"));
		if (name && name.textContent.trim() === settingName) {
			const control = item.children.find((c) => c.hasClass("setting-item-control"));
			const target = control ? allElements(control).find((el) => el.component) : undefined;
			return target ?? null;
		}
	}
	return null;
}

// ---- Obsidian's Setting and its controls ----

class TextComponent {
	inputEl: UiElement;
	private handlers: Array<(value: string) => unknown> = [];
	constructor(parent: UiElement, tag = "input") {
		this.inputEl = parent.createEl(tag, { type: "text" });
		this.inputEl.component = this;
		this.inputEl.addEventListener("input", () => this.emit(this.inputEl.value));
	}
	private emit(value: string): void {
		for (const handler of this.handlers) void handler(value);
	}
	setValue(value: string): this {
		this.inputEl.value = value;
		return this;
	}
	getValue(): string {
		return this.inputEl.value;
	}
	setPlaceholder(value: string): this {
		this.inputEl.placeholder = value;
		return this;
	}
	setDisabled(value: boolean): this {
		this.inputEl.disabled = value;
		return this;
	}
	onChange(handler: (value: string) => unknown): this {
		this.handlers.push(handler);
		return this;
	}
	fire(value: unknown): void {
		this.inputEl.value = String(value);
		this.emit(this.inputEl.value);
		this.inputEl.dispatch("change");
	}
}

class ToggleComponent {
	toggleEl: UiElement;
	private value = false;
	private handlers: Array<(value: boolean) => unknown> = [];
	constructor(parent: UiElement) {
		this.toggleEl = parent.createDiv({ cls: "checkbox-container" });
		this.toggleEl.component = this;
		this.toggleEl.addEventListener("click", () => this.fire(!this.value));
	}
	setValue(value: boolean): this {
		this.value = value;
		this.toggleEl.toggleClass("is-enabled", value);
		return this;
	}
	getValue(): boolean {
		return this.value;
	}
	onChange(handler: (value: boolean) => unknown): this {
		this.handlers.push(handler);
		return this;
	}
	fire(value: unknown): void {
		this.setValue(Boolean(value));
		for (const handler of this.handlers) void handler(this.value);
	}
}

class DropdownComponent {
	selectEl: UiElement;
	private handlers: Array<(value: string) => unknown> = [];
	constructor(parent: UiElement) {
		this.selectEl = parent.createEl("select", { cls: "dropdown" });
		this.selectEl.component = this;
	}
	addOption(value: string, label: string): this {
		this.selectEl.createEl("option", { value, text: label });
		return this;
	}
	addOptions(options: Record<string, string>): this {
		for (const [value, label] of Object.entries(options)) this.addOption(value, label);
		return this;
	}
	setValue(value: string): this {
		this.selectEl.value = value;
		return this;
	}
	getValue(): string {
		return this.selectEl.value;
	}
	onChange(handler: (value: string) => unknown): this {
		this.handlers.push(handler);
		return this;
	}
	fire(value: unknown): void {
		this.selectEl.value = String(value);
		for (const handler of this.handlers) void handler(this.selectEl.value);
	}
}

class ButtonComponent {
	buttonEl: UiElement;
	private handlers: Array<() => unknown> = [];
	constructor(parent: UiElement) {
		this.buttonEl = parent.createEl("button");
		this.buttonEl.component = this;
		this.buttonEl.addEventListener("click", () => this.fire());
	}
	setButtonText(text: string): this {
		this.buttonEl.setText(text);
		return this;
	}
	setCta(): this {
		this.buttonEl.addClass("mod-cta");
		return this;
	}
	setWarning(): this {
		this.buttonEl.addClass("mod-warning");
		return this;
	}
	setDisabled(value: boolean): this {
		this.buttonEl.disabled = value;
		return this;
	}
	setIcon(): this {
		return this;
	}
	setTooltip(): this {
		return this;
	}
	onClick(handler: () => unknown): this {
		this.handlers.push(handler);
		return this;
	}
	fire(): void {
		for (const handler of this.handlers) void handler();
	}
}

class ExtraButtonComponent {
	extraSettingsEl: UiElement;
	private handlers: Array<() => unknown> = [];
	constructor(parent: UiElement) {
		this.extraSettingsEl = parent.createDiv({ cls: "clickable-icon extra-setting-button" });
		this.extraSettingsEl.component = this;
		this.extraSettingsEl.addEventListener("click", () => this.fire());
	}
	setIcon(): this {
		return this;
	}
	setTooltip(): this {
		return this;
	}
	onClick(handler: () => unknown): this {
		this.handlers.push(handler);
		return this;
	}
	fire(): void {
		for (const handler of this.handlers) void handler();
	}
}

class ColorComponent {
	colorPickerEl: UiElement;
	private handlers: Array<(value: string) => unknown> = [];
	constructor(parent: UiElement) {
		this.colorPickerEl = parent.createEl("input", { type: "color" });
		this.colorPickerEl.component = this;
	}
	setValue(value: string): this {
		this.colorPickerEl.value = value;
		return this;
	}
	getValue(): string {
		return this.colorPickerEl.value;
	}
	onChange(handler: (value: string) => unknown): this {
		this.handlers.push(handler);
		return this;
	}
	fire(value: unknown): void {
		this.colorPickerEl.value = String(value);
		for (const handler of this.handlers) void handler(this.colorPickerEl.value);
	}
}

export class Setting {
	settingEl: UiElement;
	infoEl: UiElement;
	nameEl: UiElement;
	descEl: UiElement;
	controlEl: UiElement;

	constructor(containerEl: UiElement) {
		this.settingEl = containerEl.createDiv({ cls: "setting-item" });
		this.infoEl = this.settingEl.createDiv({ cls: "setting-item-info" });
		this.nameEl = this.infoEl.createDiv({ cls: "setting-item-name" });
		this.descEl = this.infoEl.createDiv({ cls: "setting-item-description" });
		this.controlEl = this.settingEl.createDiv({ cls: "setting-item-control" });
	}

	setName(name: string): this {
		this.nameEl.setText(name);
		return this;
	}
	setDesc(desc: string): this {
		this.descEl.setText(desc);
		return this;
	}
	setHeading(): this {
		this.settingEl.addClass("setting-item-heading");
		return this;
	}
	setClass(name: string): this {
		this.settingEl.addClass(name);
		return this;
	}
	setTooltip(): this {
		return this;
	}
	setDisabled(value: boolean): this {
		this.settingEl.toggleClass("is-disabled", value);
		return this;
	}
	addText(callback: (component: TextComponent) => unknown): this {
		callback(new TextComponent(this.controlEl));
		return this;
	}
	addTextArea(callback: (component: TextComponent) => unknown): this {
		callback(new TextComponent(this.controlEl, "textarea"));
		return this;
	}
	addToggle(callback: (component: ToggleComponent) => unknown): this {
		callback(new ToggleComponent(this.controlEl));
		return this;
	}
	addDropdown(callback: (component: DropdownComponent) => unknown): this {
		callback(new DropdownComponent(this.controlEl));
		return this;
	}
	addButton(callback: (component: ButtonComponent) => unknown): this {
		callback(new ButtonComponent(this.controlEl));
		return this;
	}
	addExtraButton(callback: (component: ExtraButtonComponent) => unknown): this {
		callback(new ExtraButtonComponent(this.controlEl));
		return this;
	}
	addColorPicker(callback: (component: ColorComponent) => unknown): this {
		callback(new ColorComponent(this.controlEl));
		return this;
	}
}

// ---- windows ----

/** Dialogs that were opened and not closed yet, oldest first (tests read the newest). */
export const openModals: Modal[] = [];

export class Modal {
	app: unknown;
	contentEl = new UiElement("div");
	titleEl = new UiElement("div");
	modalEl = new UiElement("div");
	containerEl = new UiElement("div");
	private isOpen = false;

	constructor(app: unknown) {
		this.app = app;
	}
	open(): void {
		this.isOpen = true;
		openModals.push(this);
		(this as unknown as { onOpen?: () => void }).onOpen?.();
	}
	close(): void {
		if (!this.isOpen) return;
		this.isOpen = false;
		const index = openModals.indexOf(this);
		if (index >= 0) openModals.splice(index, 1);
		(this as unknown as { onClose?: () => void }).onClose?.();
	}
	setTitle(title: string): this {
		this.titleEl.setText(title);
		return this;
	}
}

export class ItemView {
	app: unknown;
	leaf: unknown;
	containerEl = new UiElement("div");
	contentEl = new UiElement("div");
	private cleanups: Array<() => void> = [];

	constructor(leaf: { app?: unknown }) {
		this.leaf = leaf;
		this.app = leaf.app;
	}
	registerInterval(id: ReturnType<typeof setInterval>): number {
		this.cleanups.push(() => clearInterval(id));
		return id as unknown as number;
	}
	registerDomEvent(target: { addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void }, type: string, listener: () => void): void {
		target.addEventListener?.(type, listener);
		this.cleanups.push(() => target.removeEventListener?.(type, listener));
	}
	registerEvent(ref: { off?: () => void }): void {
		this.cleanups.push(() => ref.off?.());
	}
	/** What Obsidian does when the view's tab is closed. */
	async closeView(): Promise<void> {
		await (this as unknown as { onClose?: () => Promise<void> | void }).onClose?.();
		for (const cleanup of this.cleanups.splice(0)) cleanup();
	}
}

export class PluginSettingTab {
	app: unknown;
	plugin: unknown;
	containerEl = new UiElement("div");
	constructor(app: unknown, plugin: unknown) {
		this.app = app;
		this.plugin = plugin;
	}
	hide(): void {}
}

export function setIcon(el: UiElement, name: string): void {
	el.setAttr("data-icon", name);
}
