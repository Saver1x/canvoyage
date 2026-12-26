// Test helper: just enough DOM and canvas for CanvasPresenceInput, CanvasPresenceOverlay and CanvasPresencePlugin to run under Node.
// The classes are small recorders, not browsers: they hold what the presence code writes so a test can read it back. Not a test file itself.
import type {
	CanvasBBox,
	CanvasEdgeEnd,
	CanvasPoint,
	CanvasSide,
	ObsidianCanvas,
} from "../../src/vendor/relay/CanvasView.ts";

type Listener = (event: unknown) => void;

export class FakeStyle {
	transform = "";
	width = "";
	height = "";
	private readonly custom = new Map<string, string>();
	setProperty(name: string, value: string): void {
		this.custom.set(name, value);
	}
	getPropertyValue(name: string): string {
		return this.custom.get(name) ?? "";
	}
	removeProperty(name: string): string {
		const old = this.custom.get(name) ?? "";
		this.custom.delete(name);
		return old;
	}
}

export class FakeClassList {
	private readonly names = new Set<string>();
	add(...names: string[]): void {
		for (const name of names) this.names.add(name);
	}
	remove(...names: string[]): void {
		for (const name of names) this.names.delete(name);
	}
	contains(name: string): boolean {
		return this.names.has(name);
	}
	get list(): string[] {
		return [...this.names].sort();
	}
}

export class FakeEventTarget {
	readonly listeners = new Map<string, Set<Listener>>();
	addEventListener(type: string, listener: Listener): void {
		const set = this.listeners.get(type) ?? new Set<Listener>();
		set.add(listener);
		this.listeners.set(type, set);
	}
	removeEventListener(type: string, listener: Listener): void {
		this.listeners.get(type)?.delete(listener);
	}
	/** Deliver an event to the listeners registered for its type. */
	dispatch(type: string, event: unknown): void {
		for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
	}
	get listenerCount(): number {
		let count = 0;
		for (const set of this.listeners.values()) count += set.size;
		return count;
	}
}

/** A 2D context that accepts any call and remembers it. */
export interface FakeContext {
	calls: Array<[string, unknown[]]>;
	[property: string]: unknown;
}

function makeContext(): FakeContext {
	const calls: Array<[string, unknown[]]> = [];
	const store: Record<string, unknown> = { calls };
	return new Proxy(store, {
		get(target, property) {
			if (typeof property === "symbol" || property in target) return Reflect.get(target, property);
			return (...args: unknown[]) => {
				calls.push([property, args]);
				return property === "measureText" ? { width: 40 } : undefined;
			};
		},
		set(target, property, value) {
			target[property as string] = value;
			return true;
		},
	}) as FakeContext;
}

export class FakeElement extends FakeEventTarget {
	readonly nodeType = 1;
	readonly classList = new FakeClassList();
	readonly style = new FakeStyle();
	readonly children: FakeElement[] = [];
	readonly ownerDocument: FakeDocument;
	readonly tagName: string;
	readonly context: FakeContext | null;
	isConnected = true;
	removed = false;
	/** A canvas element's bitmap size. */
	width = 0;
	height = 0;
	clientWidth = 0;
	clientHeight = 0;
	/** What getComputedStyle(this).cursor answers. */
	cssCursor = "default";

	constructor(ownerDocument: FakeDocument, tagName = "div") {
		super();
		this.ownerDocument = ownerDocument;
		this.tagName = tagName;
		this.context = tagName === "canvas" ? makeContext() : null;
	}
	contains(other: unknown): boolean {
		return other === this || this.children.some((child) => child.contains(other));
	}
	createEl(tag: string, options?: { cls?: string }): FakeElement {
		const el = new FakeElement(this.ownerDocument, tag);
		for (const name of (options?.cls ?? "").split(" ")) if (name) el.classList.add(name);
		this.children.push(el);
		return el;
	}
	remove(): void {
		this.removed = true;
		this.isConnected = false;
	}
	getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
		return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
	}
	getContext(kind: string): FakeContext | null {
		return kind === "2d" ? this.context : null;
	}
	closest(): FakeElement | null {
		return null;
	}
}

export class FakeDocument extends FakeEventTarget {
	readonly defaultView: FakeWindow;
	readonly body: FakeElement;
	visibilityState = "visible";

	constructor(defaultView: FakeWindow) {
		super();
		this.defaultView = defaultView;
		this.body = new FakeElement(this, "body");
	}
	elementFromPoint(): FakeElement | null {
		return null;
	}
}

export class FakeWindow extends FakeEventTarget {
	readonly document: FakeDocument;
	readonly performance: { now(): number };
	devicePixelRatio = 1;
	private nextFrame = 1;
	private readonly frames = new Map<number, (time: number) => void>();

	constructor(now: () => number) {
		super();
		this.performance = { now };
		this.document = new FakeDocument(this);
	}
	requestAnimationFrame = (callback: (time: number) => void): number => {
		const id = this.nextFrame++;
		this.frames.set(id, callback);
		return id;
	};
	cancelAnimationFrame = (id: number): void => {
		this.frames.delete(id);
	};
	getComputedStyle = (el: FakeElement): { cursor: string; fontFamily: string; getPropertyValue(name: string): string } => ({
		cursor: el.cssCursor,
		fontFamily: "sans-serif",
		getPropertyValue: () => "",
	});
	/** Run the animation-frame callbacks queued so far, once: one frame. Callbacks they queue wait for the next frame. */
	frame(): number {
		const due = [...this.frames.values()];
		this.frames.clear();
		for (const callback of due) callback(this.performance.now());
		return due.length;
	}
	get queuedFrames(): number {
		return this.frames.size;
	}
}

/** The observer the presence input uses for Obsidian's class changes; a test fires it by hand. */
export class FakeMutationObserver {
	static readonly instances: FakeMutationObserver[] = [];
	readonly callback: (records: Array<{ target: unknown }>) => void;
	observed: unknown = null;
	disconnected = false;

	constructor(callback: (records: Array<{ target: unknown }>) => void) {
		this.callback = callback;
		FakeMutationObserver.instances.push(this);
	}
	observe(target: unknown): void {
		this.observed = target;
	}
	disconnect(): void {
		this.disconnected = true;
	}
	trigger(...targets: unknown[]): void {
		this.callback(targets.map((target) => ({ target })));
	}
}

/** The browser globals the presence code names directly. */
export function installDomGlobals(): void {
	const host = globalThis as Record<string, unknown>;
	host.HTMLIFrameElement = class HTMLIFrameElement {};
	host.MutationObserver = FakeMutationObserver;
	host.Path2D = class Path2D {
		readonly d: string | undefined;
		constructor(d?: string) {
			this.d = d;
		}
		arc(): void {}
		rect(): void {}
	};
}

// ---------------------------------------------------------------------------------------------
// A canvas shaped like Obsidian's, with the members the presence code reads and calls
// ---------------------------------------------------------------------------------------------

export interface FakeNode {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
	nodeEl: FakeElement;
	getBBox(): CanvasBBox;
}

/** Obsidian's edge class, reduced to what the overlay borrows: attach, render, destroy and the two groups. */
export class FakeEdge {
	/** Every edge ever made, so a test can find the ones the overlay creates for itself. */
	static readonly instances: FakeEdge[] = [];
	readonly id: string;
	from: CanvasEdgeEnd;
	to: CanvasEdgeEnd;
	color = "";
	readonly lineGroupEl: FakeElement;
	readonly lineEndGroupEl: FakeElement;
	attached = false;
	destroyed = false;
	readonly renders: Array<{ from: CanvasEdgeEnd; to: CanvasEdgeEnd }> = [];

	constructor(canvas: { wrapperEl: FakeElement }, id: string, from: CanvasEdgeEnd, to: CanvasEdgeEnd) {
		this.id = id;
		this.from = from;
		this.to = to;
		this.lineGroupEl = new FakeElement(canvas.wrapperEl.ownerDocument, "g");
		this.lineEndGroupEl = new FakeElement(canvas.wrapperEl.ownerDocument, "g");
		FakeEdge.instances.push(this);
	}
	attach(): void {
		this.attached = true;
	}
	detach(): void {
		this.attached = false;
	}
	destroy(): void {
		this.destroyed = true;
		this.attached = false;
	}
	render(): void {
		this.renders.push({ from: this.from, to: this.to });
	}
	setColor(color: string): void {
		this.color = color;
	}
}

export interface FakeCanvasParts {
	canvas: ObsidianCanvas;
	wrapperEl: FakeElement;
	canvasEl: FakeElement;
	nodes: Map<string, FakeNode>;
	edges: Map<string, FakeEdge>;
	/** Every call the canvas's own methods received, in order, as `name` or `name:id`. */
	calls: string[];
	/** Every rectangle zoomToBbox was asked to show. */
	zoomed: CanvasBBox[];
	/** The canvas's own (unpatched) markMoved, to check it is back after cleanup. */
	originalMarkMoved: unknown;
	/** Pan and zoom; the viewport box and scale follow. */
	setViewport(x: number, y: number, zoom: number): void;
}

export interface FakeNodeSpec {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

/** An 800 x 600 canvas view with its wrapper at the page origin, centered on (0, 0) at zoom 0. */
export function makeFakeCanvas(win: FakeWindow, specs: FakeNodeSpec[]): FakeCanvasParts {
	const doc = win.document;
	const wrapperEl = new FakeElement(doc, "div");
	const canvasEl = new FakeElement(doc, "div");
	const nodes = new Map<string, FakeNode>();
	const edges = new Map<string, FakeEdge>();
	const calls: string[] = [];
	const zoomed: CanvasBBox[] = [];
	for (const spec of specs) {
		const node: FakeNode = {
			...spec,
			nodeEl: new FakeElement(doc, "div"),
			getBBox() {
				return { minX: this.x, minY: this.y, maxX: this.x + this.width, maxY: this.y + this.height };
			},
		};
		nodes.set(node.id, node);
	}
	const canvas = {
		wrapperEl,
		canvasEl,
		nodes,
		edges,
		x: 0,
		y: 0,
		zoom: 0,
		get scale(): number {
			return 2 ** this.zoom;
		},
		canvasRect: { minX: -400, minY: -300, maxX: 400, maxY: 300, width: 800, height: 600, cx: 400, cy: 300 },
		viewportChanged: false,
		isDragging: false,
		markViewportChanged(): void {
			calls.push("markViewportChanged");
		},
		onResize(): void {
			calls.push("onResize");
		},
		markMoved(item: { id: string }): void {
			calls.push(`markMoved:${item.id}`);
		},
		markDirty(item: { id: string }): void {
			calls.push(`markDirty:${item.id}`);
		},
		setDragging(active: boolean): void {
			calls.push(`setDragging:${active}`);
			this.isDragging = active;
		},
		addEdge(edge: FakeEdge): void {
			calls.push(`addEdge:${edge.id}`);
			edges.set(edge.id, edge);
		},
		posFromClient(point: { x: number; y: number }): CanvasPoint {
			return { x: (point.x - 400) / this.scale + this.x, y: (point.y - 300) / this.scale + this.y };
		},
		getViewportBBox(): CanvasBBox {
			const halfWidth = 400 / this.scale;
			const halfHeight = 300 / this.scale;
			return { minX: this.x - halfWidth, minY: this.y - halfHeight, maxX: this.x + halfWidth, maxY: this.y + halfHeight };
		},
		zoomToBbox(bbox: CanvasBBox): void {
			zoomed.push(bbox);
		},
		getEdgesForNode(node: FakeNode): FakeEdge[] {
			return [...edges.values()].filter((edge) => edge.from.node === node || edge.to.node === node);
		},
	};
	const originalMarkMoved = canvas.markMoved;
	return {
		canvas: canvas as unknown as ObsidianCanvas,
		wrapperEl,
		canvasEl,
		nodes,
		edges,
		calls,
		zoomed,
		originalMarkMoved,
		setViewport(x: number, y: number, zoom: number) {
			canvas.x = x;
			canvas.y = y;
			canvas.zoom = zoom;
		},
	};
}

/** An edge end that sits on a side of one of the canvas's nodes. */
export function nodeEnd(node: FakeNode, side: CanvasSide): CanvasEdgeEnd {
	return { node, side } as unknown as CanvasEdgeEnd;
}
