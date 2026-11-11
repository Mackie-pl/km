import type {
	WorkspacePickResult,
	Adapter,
	FileEntry,
} from '../adapter.interface';
import {
	ACCESS_LOST_REASONS,
	ACCESS_REQUEST_RESULTS,
	AccessLostError,
	type AccessRequestResult,
} from '../access-error';
import { DOM_EXCEPTION_NAMES } from '@core/utils/dom-exception-names';
import { HandleStore } from './handle-store';

/** Permission modes accepted by the File System Access API. */
const FILE_SYSTEM_MODE = {
	READ_WRITE: 'readwrite',
} as const;

/** Results of `queryPermission()` / `requestPermission()`. */
const PERMISSION_STATE = {
	GRANTED: 'granted',
	DENIED: 'denied',
	PROMPT: 'prompt',
} as const;

type PermissionState =
	(typeof PERMISSION_STATE)[keyof typeof PERMISSION_STATE];

/** Root identifiers are `browser:<folder name>`. */
const WORKSPACE_PATH_PREFIX = 'browser:';

/** Default picker mode — the app edits files, so read-only is useless. */
const WORKSPACE_PICK_MODE = FILE_SYSTEM_MODE.READ_WRITE;

type WindowWithDirectoryPicker = Window & {
	showDirectoryPicker: (options?: {
		mode?: 'read' | 'readwrite';
	}) => Promise<FileSystemDirectoryHandle>;
};

interface NavigatorWithUserActivation {
	readonly userActivation?: { readonly isActive: boolean };
}

/**
 * Whether the page currently holds transient user activation.
 *
 * `requestPermission()` only shows a prompt while activation is live; calling
 * it from a timer, watcher, or promise continuation long after the click
 * throws `SecurityError`. Environments without the `userActivation` API return
 * true and let the call itself fail — `requestAccess()` maps that failure
 * back to 'gesture-required'.
 */
const isUserGestureActive = (): boolean => {
	// Cast through `unknown`: TS's DOM lib declares `userActivation` as always
	// present, but it is not implemented everywhere (and not in jsdom).
	const activation = (
		navigator as unknown as NavigatorWithUserActivation
	).userActivation;
	return activation ? activation.isActive : true;
};

const isShowDirectoryPickerSupported = (
	value: unknown,
): value is WindowWithDirectoryPicker => {
	return (
		typeof value === 'object' &&
		value !== null &&
		'showDirectoryPicker' in value
	);
};

/**
 * Augment the global FileSystemDirectoryHandle with methods not yet in TypeScript's DOM lib.
 *
 * - `entries()` — exists at runtime (the handle is async iterable) but isn't typed.
 * - `queryPermission()` / `requestPermission()` — available in browsers but not in TS yet.
 *
 * Remove this block once TypeScript adds these to its DOM definitions.
 */
declare global {
	interface FileSystemDirectoryHandle {
		entries(): AsyncIterableIterator<
			[string, FileSystemDirectoryHandle | FileSystemFileHandle]
		>;
		queryPermission(descriptor?: {
			mode?: 'read' | 'readwrite';
		}): Promise<'granted' | 'denied' | 'prompt'>;
		requestPermission(descriptor?: {
			mode?: 'read' | 'readwrite';
		}): Promise<'granted' | 'denied' | 'prompt'>;
	}
}

/**
 * Navigate from a root directory handle to a subdirectory.
 *
 * Splits the path on '/' and walks through each segment using
 * `getDirectoryHandle`. If any segment doesn't exist and `createMissing`
 * is true, it creates the directory.
 *
 * TypeScript analogy: `cd path/to/dir; mkdir -p some/nested/dir` but in the
 * File System Access API. Each segment is like a folder name.
 */
async function resolveDir(
	root: FileSystemDirectoryHandle,
	path: string,
	createMissing = false,
): Promise<FileSystemDirectoryHandle> {
	const segments = path
		.replace(/^\/+|\/+$/g, '')
		.split('/')
		.filter(Boolean);
	let current = root;

	for (const segment of segments) {
		try {
			current = await current.getDirectoryHandle(segment, {
				create: createMissing,
			});
		} catch {
			throw new Error(
				`BrowserFsAdapter: directory not found: "${path}" (segment: "${segment}")`,
			);
		}
	}

	return current;
}

/**
 * Split a file path into parent directory path and filename.
 *
 * @example splitPath('notes/ideas.md') → { parent: 'notes', name: 'ideas.md' }
 * @example splitPath('root.md') → { parent: '/', name: 'root.md' }
 */
function splitPath(filePath: string): { parent: string; name: string } {
	const clean = filePath.replace(/^\/+/, '');
	const lastSlash = clean.lastIndexOf('/');
	if (lastSlash === -1) return { parent: '/', name: clean };
	return {
		parent: '/' + clean.slice(0, lastSlash),
		name: clean.slice(lastSlash + 1),
	};
}

export class BrowserFileSystemApiAdapter implements Adapter {
	readonly id = 'browser-file-system-api';
	readonly isLocal = true;

	/** Persisted handle store (IndexedDB — survives page reload). */
	private readonly handleStore = new HandleStore();

	/**
	 * In-memory registry mapping root identifiers → directory handles.
	 *
	 * Roots are strings like `"browser:MyFolder"` set by `pickWorkspaceFolder()`.
	 * Handles are also persisted to IndexedDB via handleStore so they survive
	 * page reload. On reload, restoreHandles() pre-populates this map;
	 * resolveRoot() falls back to IndexedDB if not found in memory.
	 *
	 * TypeScript analogy: `Map<string, FileHandle>` — a simple key-value store
	 * for directory permissions.
	 */
	private readonly handleRegistry = new Map<
		string,
		FileSystemDirectoryHandle
	>();

	constructor() {
		// Fire-and-forget: pre-populate in-memory registry from IndexedDB.
		// resolveRoot() has its own IDB fallback if this hasn't completed yet.
		void this.restoreHandles();
	}

	isAvailable(): boolean {
		return isShowDirectoryPickerSupported(window);
	}

	async pickWorkspaceFolder(): Promise<WorkspacePickResult | null> {
		if (!isShowDirectoryPickerSupported(window)) {
			return null;
		}

		try {
			const dirHandle = await window.showDirectoryPicker({
				mode: WORKSPACE_PICK_MODE,
			});
			const name = dirHandle.name || 'Workspace';
			const root = `${WORKSPACE_PATH_PREFIX}${name}`;

			// Store the handle in memory + IndexedDB so it survives reload
			this.handleRegistry.set(root, dirHandle);
			await this.handleStore.set(root, dirHandle);

			return { path: root, name };
		} catch (error) {
			if (
				error instanceof DOMException &&
				error.name === DOM_EXCEPTION_NAMES.ABORT_ERROR
			) {
				return null; // User cancelled the picker
			}
			throw error;
		}
	}

	async read(path: string, root?: string): Promise<string> {
		const dir = await this.resolveRoot(root);
		const { parent, name } = splitPath(path);
		const parentDir = parent === '/' ? dir : await resolveDir(dir, parent);
		const fileHandle = await parentDir.getFileHandle(name);
		const file = await fileHandle.getFile();
		return file.text();
	}

	async write(path: string, content: string, root?: string): Promise<void> {
		const dir = await this.resolveRoot(root);
		const { parent, name } = splitPath(path);

		// Create parent directories if needed
		const parentDir =
			parent === '/' ? dir : await resolveDir(dir, parent, true);

		const fileHandle = await parentDir.getFileHandle(name, {
			create: true,
		});
		const writable = await fileHandle.createWritable();
		await writable.write(content);
		await writable.close();
	}

	async delete(path: string, root?: string): Promise<void> {
		const dir = await this.resolveRoot(root);
		const { parent, name } = splitPath(path);
		const parentDir = parent === '/' ? dir : await resolveDir(dir, parent);

		try {
			// recursive: true handles both files and non-empty directories
			await parentDir.removeEntry(name, { recursive: true });
		} catch (error) {
			// Silently ignore if the file doesn't exist
			if (
				!(error instanceof DOMException) ||
				error.name !== DOM_EXCEPTION_NAMES.NOT_FOUND_ERROR
			) {
				throw error;
			}
		}
	}

	async rename(
		oldPath: string,
		newPath: string,
		root?: string,
	): Promise<void> {
		const dir = await this.resolveRoot(root);
		const { parent: oldParent, name: oldName } = splitPath(oldPath);
		const { parent: newParent, name: newName } = splitPath(newPath);

		const oldDir =
			oldParent === '/' ? dir : await resolveDir(dir, oldParent);
		const newDir =
			newParent === '/' ? dir : await resolveDir(dir, newParent);

		// Check if old entry is a directory
		const oldDirHandle = await oldDir
			.getDirectoryHandle(oldName)
			.catch(() => null);
		if (oldDirHandle) {
			// Directory rename: create target dir, recursively copy, remove old
			const targetDir = await newDir.getDirectoryHandle(newName, {
				create: true,
			});
			await BrowserFileSystemApiAdapter.copyDirectoryContents(
				oldDirHandle,
				targetDir,
			);
			await oldDir.removeEntry(oldName, { recursive: true });
			return;
		}

		// File rename (existing logic)
		const oldHandle = await oldDir.getFileHandle(oldName);
		const oldFile = await oldHandle.getFile();
		const content = await oldFile.text();

		const newHandle = await newDir.getFileHandle(newName, {
			create: true,
		});
		const writable = await newHandle.createWritable();
		await writable.write(content);
		await writable.close();

		await oldDir.removeEntry(oldName);
	}

	/** Create a directory (and all parents). */
	async createDir(path: string, root?: string): Promise<void> {
		const dir = await this.resolveRoot(root);
		const clean = path
			.replace(/^\/+|\/+$/g, '')
			.split('/')
			.filter(Boolean);
		let current = dir;
		for (const segment of clean) {
			current = await current.getDirectoryHandle(segment, {
				create: true,
			});
		}
	}

	/**
	 * Recursively copy all entries from src directory to dest directory.
	 * Used by rename() for directory moves since FileSystemHandle.move()
	 * is not supported for directories outside OPFS.
	 */
	private static async copyDirectoryContents(
		src: FileSystemDirectoryHandle,
		dest: FileSystemDirectoryHandle,
	): Promise<void> {
		for await (const [name, handle] of src.entries()) {
			if (handle.kind === 'directory') {
				const subDest = await dest.getDirectoryHandle(name, {
					create: true,
				});
				const subSrc = await src.getDirectoryHandle(name);
				await BrowserFileSystemApiAdapter.copyDirectoryContents(
					subSrc,
					subDest,
				);
			} else {
				const fileHandle = await src.getFileHandle(name);
				const file = await fileHandle.getFile();
				const content = await file.text();
				const newFile = await dest.getFileHandle(name, {
					create: true,
				});
				const writable = await newFile.createWritable();
				await writable.write(content);
				await writable.close();
			}
		}
	}

	async list(
		path: string,
		root?: string,
		recursive?: boolean,
	): Promise<FileEntry[]> {
		const dir = await this.resolveRoot(root);
		const targetDir =
			path === '/' || path === '' ? dir : await resolveDir(dir, path);

		const result: FileEntry[] = [];
		await this.listDirEntries(targetDir, path, result, recursive);
		return result;
	}

	/**
	 * Walk a single directory handle and optionally recurse into subdirectories.
	 * This is shared between list() and the recursive path to avoid return-value
	 * serialisation overhead.
	 *
	 * TypeScript analogy: fs.readdir() with a recursive option, but for the
	 * File System Access API's async-iterable handle interface.
	 */
	private async listDirEntries(
		dirHandle: FileSystemDirectoryHandle,
		currentPath: string,
		result: FileEntry[],
		recursive?: boolean,
	): Promise<void> {
		for await (const [name, handle] of dirHandle.entries()) {
			const fullPath =
				currentPath === '/' || currentPath === ''
					? name
					: `${currentPath.replace(/\/+$/, '')}/${name}`;
			result.push({
				name,
				path: fullPath,
				isDirectory: handle.kind === 'directory',
				lastModified: 0,
			});

			if (recursive && handle.kind === 'directory') {
				// Fail closed — an unreadable subtree must abort the walk, not
				// return a partial listing. A partial listing would make the
				// sync engine's orphan detector delete the "missing" files from
				// every adapter (silent data loss). Aborting leaves the vault
				// untouched for that cycle.
				const subHandle = await dirHandle.getDirectoryHandle(name);
				await this.listDirEntries(
					subHandle,
					fullPath,
					result,
					recursive,
				);
			}
		}
	}

	// ──────────────────────────────────────────────
	// Internal helpers
	// ──────────────────────────────────────────────

	/**
	 * Find the directory handle for a root, preferring the in-memory registry
	 * and falling back to IndexedDB (which is what makes handles survive a
	 * page reload).
	 */
	private async lookupHandle(
		root: string,
	): Promise<FileSystemDirectoryHandle | undefined> {
		return (
			this.handleRegistry.get(root) ??
			(await this.handleStore.get(root))
		);
	}

	/**
	 * Read the current grant for a handle.
	 *
	 * Never prompts — that is only legal from a user gesture. A handle whose
	 * record was invalidated (storage cleared while the page was open) is
	 * reported as denied, which routes the user to re-pick the folder.
	 */
	private async queryPermission(
		handle: FileSystemDirectoryHandle,
	): Promise<PermissionState> {
		try {
			return await handle.queryPermission({
				mode: FILE_SYSTEM_MODE.READ_WRITE,
			});
		} catch {
			return PERMISSION_STATE.DENIED;
		}
	}

	/**
	 * Look up the directory handle for a given root identifier and verify the
	 * grant is still live.
	 *
	 * Resolution order:
	 *   1. In-memory registry (fast path)
	 *   2. IndexedDB fallback (survives page reload)
	 *   3. Check the grant on EVERY call — including the cached fast path.
	 *      Browser grants expire on reload, so a handle being present says
	 *      nothing about whether it is still usable. Trusting the cache is
	 *      exactly what made expired grants surface as opaque `NotAllowedError`s.
	 *   4. Not granted → throw `AccessLostError`, never prompt here. Prompts
	 *      are only legal with live user activation, so the request belongs in
	 *      `requestAccess()`, called from a click handler.
	 */
	private async resolveRoot(
		root?: string,
	): Promise<FileSystemDirectoryHandle> {
		if (!root)
			throw new Error(
				'BrowserFsAdapter: root is required (no workspace folder picked?)',
			);

		const handle = await this.lookupHandle(root);
		if (!handle)
			throw new AccessLostError(
				ACCESS_LOST_REASONS.NO_HANDLE,
				`BrowserFsAdapter: no stored folder handle for "${root}". Re-select the workspace folder.`,
			);

		const permission = await this.queryPermission(handle);
		if (permission === PERMISSION_STATE.DENIED) {
			throw new AccessLostError(
				ACCESS_LOST_REASONS.DENIED,
				`BrowserFsAdapter: access to "${root}" was denied. Re-select the workspace folder to restore it.`,
			);
		}
		if (permission !== PERMISSION_STATE.GRANTED) {
			throw new AccessLostError(
				ACCESS_LOST_REASONS.PROMPT,
				`BrowserFsAdapter: access to "${root}" has expired. Grant it again from a click (e.g. Sync Now).`,
			);
		}

		// Cache in memory for subsequent calls
		this.handleRegistry.set(root, handle);
		return handle;
	}

	/**
	 * Re-request read/write permission for a root.
	 *
	 * MUST be invoked directly from a user-gesture handler (button click, menu
	 * item) and before any long-running work. The File System Access API
	 * rejects `requestPermission()` with `SecurityError` once transient
	 * activation has expired, which is why this cannot run inside the sync
	 * queue or a watcher.
	 */
	async requestAccess(root: string): Promise<AccessRequestResult> {
		const handle = await this.lookupHandle(root);
		if (!handle) return ACCESS_REQUEST_RESULTS.NO_HANDLE;

		const current = await this.queryPermission(handle);
		if (current === PERMISSION_STATE.GRANTED) {
			this.handleRegistry.set(root, handle);
			return ACCESS_REQUEST_RESULTS.GRANTED;
		}
		// A denied handle will not prompt again in this session; only a fresh
		// picker selection can restore it.
		if (current === PERMISSION_STATE.DENIED) {
			return ACCESS_REQUEST_RESULTS.DENIED;
		}
		if (!isUserGestureActive()) {
			return ACCESS_REQUEST_RESULTS.GESTURE_REQUIRED;
		}

		try {
			const result = await handle.requestPermission({
				mode: FILE_SYSTEM_MODE.READ_WRITE,
			});
			if (result === PERMISSION_STATE.GRANTED) {
				this.handleRegistry.set(root, handle);
				return ACCESS_REQUEST_RESULTS.GRANTED;
			}
			// A dismissed prompt resolves as 'prompt' or 'denied' depending on
			// the browser. Either way access is unusable this cycle, and the
			// folder picker is the reliable second chance.
			return ACCESS_REQUEST_RESULTS.DENIED;
		} catch (error) {
			if (
				error instanceof DOMException &&
				error.name === DOM_EXCEPTION_NAMES.SECURITY_ERROR
			) {
				return ACCESS_REQUEST_RESULTS.GESTURE_REQUIRED;
			}
			throw error;
		}
	}

	/**
	 * Check whether a stored root is still usable.
	 *
	 * `'prompt'` counts as accessible here: the grant is recoverable from the
	 * next Sync Now click, so it must not raise the "re-pick the folder"
	 * banner on every reload. Only a hard denial or a missing handle does.
	 */
	async verifyAccess(root: string): Promise<boolean> {
		let handle: FileSystemDirectoryHandle | undefined;
		try {
			handle = await this.lookupHandle(root);
		} catch {
			return false;
		}
		if (!handle) return false;
		const permission = await this.queryPermission(handle);
		return permission !== PERMISSION_STATE.DENIED;
	}

	/**
	 * Pre-populate the in-memory registry from IndexedDB.
	 * Called once in the constructor (fire-and-forget).
	 */
	private async restoreHandles(): Promise<void> {
		try {
			const keys = await this.handleStore.getAllKeys();
			for (const key of keys) {
				const handle = await this.handleStore.get(key);
				if (handle) {
					this.handleRegistry.set(key, handle);
				}
			}
		} catch {
			// IDB may fail (private browsing, quota). Handles will be re-picked.
		}
	}
}
