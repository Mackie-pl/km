/**
 * Access-loss signalling shared by adapters, the sync engine, and the UI.
 *
 * A browser folder grant (File System Access API) is not durable: it expires
 * on reload unless the user chose "Allow on every visit", and once the user
 * dismisses the prompt the handle stays unusable for the rest of the session.
 * Adapters report that state with {@link AccessLostError} instead of leaking a
 * raw `DOMException`, because the recovery depends on why access is gone:
 *
 *   - `prompt`    → the browser can ask again, but only while transient user
 *                   activation is live (i.e. from a click handler). The UI
 *                   must offer an explicit retry that runs inside the click.
 *   - `denied`    → the browser will not prompt again for this handle; only
 *                   re-picking the folder restores access.
 *   - `no-handle` → the persisted handle is gone (storage cleared, another
 *                   profile/device); re-picking is the only way back.
 */

/** Why an adapter currently cannot reach its root. */
export const ACCESS_LOST_REASONS = {
	PROMPT: 'prompt',
	DENIED: 'denied',
	NO_HANDLE: 'no-handle',
} as const;

export type AccessLostReason =
	(typeof ACCESS_LOST_REASONS)[keyof typeof ACCESS_LOST_REASONS];

/** Outcome of an adapter's attempt to re-acquire access from a gesture. */
export const ACCESS_REQUEST_RESULTS = {
	GRANTED: 'granted',
	DENIED: 'denied',
	NO_HANDLE: 'no-handle',
	/** No live user activation — call again from a click handler. */
	GESTURE_REQUIRED: 'gesture-required',
} as const;

export type AccessRequestResult =
	(typeof ACCESS_REQUEST_RESULTS)[keyof typeof ACCESS_REQUEST_RESULTS];

/**
 * Thrown by a file operation when the stored root cannot be accessed.
 *
 * Carrying the reason (rather than a message to string-match) lets callers
 * pick the right remedy: retry from a click, or ask the user to re-pick.
 */
export class AccessLostError extends Error {
	readonly reason: AccessLostReason;

	constructor(reason: AccessLostReason, message: string) {
		super(message);
		this.name = 'AccessLostError';
		this.reason = reason;
	}
}
