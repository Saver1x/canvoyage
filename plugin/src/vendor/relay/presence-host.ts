// Canvoyage: what CanvasPresencePlugin needs from the application around it.
// Replaces everything the plugin used from Relay's Canvas class and its SharedFolder (https://github.com/No-Instructions/Relay, MIT).
import type { Awareness } from "y-protocols/awareness";
import type { TimeProvider } from "./TimeProvider.ts";

/**
 * One shared canvas as seen by the presence code. The Obsidian layer
 * implements this once per open canvas view and hands it to
 * `new CanvasPresencePlugin(view, host, options)`.
 */
export interface PresenceHost {
	/** Vault path of the canvas file. Only used to label log lines. */
	readonly path: string;
	/** Stable id of the shared document. Only used to label the readiness wait. */
	readonly guid: string;
	/** Timers and the clock for every publish, hold and fade of this view. */
	readonly timeProvider: TimeProvider;
	/**
	 * Whether the local user may publish editing previews (a drag, a resize, a
	 * connection being drawn, an open card editor). Read every time something
	 * is about to be published, so it may change at any moment; announce a
	 * change through subscribeToPermissionChanges.
	 */
	readonly canPublishContent: boolean;
	/**
	 * The awareness instance of the live connection, or null while there is
	 * none. It may appear, change or disappear at any time; the plugin looks
	 * again on every callback registered through `subscribe` and when
	 * `whenReady()` settles.
	 */
	getAwareness(): Awareness | null;
	/**
	 * Listen for connection-state changes (connecting, connected, a rebuilt
	 * provider...). `owner` identifies the subscriber: subscribing again with
	 * the same owner replaces its earlier callback. Returns the unsubscriber.
	 */
	subscribe(owner: object, callback: () => void): () => void;
	/** Settles when the shared document is loaded; rejection is tolerated. */
	whenReady(): Promise<unknown>;
	/** Whether a peer (by the id in its awareness `user` field) may edit canvas content. False for unknown ids. */
	canUserWriteContent(userId?: string): boolean;
	/** Fires after canPublishContent may have changed. Returns the unsubscriber. */
	subscribeToPermissionChanges(callback: () => void): () => void;
	/** Fires after any peer's role may have changed, including changes that leave the local user's access unchanged. Returns the unsubscriber. */
	subscribeToPeerPermissionChanges(callback: () => void): () => void;
}
