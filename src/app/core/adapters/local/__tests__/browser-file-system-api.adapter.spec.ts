import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ACCESS_LOST_REASONS,
	ACCESS_REQUEST_RESULTS,
	AccessLostError,
} from '../../access-error';
import { BrowserFileSystemApiAdapter } from '../browser-file-system-api.adapter';
import { HandleStore } from '../handle-store';

const ROOT = 'browser:Notes';

/** Minimal stand-in for the permission results of the FS Access API. */
type PermissionState = 'granted' | 'denied' | 'prompt';

class FakeFileHandle {
	readonly kind = 'file';
	readonly name: string;
	private readonly content: string;

	constructor(name: string, content: string) {
		this.name = name;
		this.content = content;
	}

	getFile(): Promise<File> {
		return Promise.resolve(new File([this.content], this.name));
	}
}

/**
 * Directory handle fake. Methods live on the prototype so the instance has no
 * own function properties, which keeps it structured-cloneable for the
 * adapter's IndexedDB write.
 */
class FakeDirectoryHandle {
	readonly kind = 'directory';
	readonly name: string;
	permission: PermissionState = 'prompt';
	requestResult: PermissionState = 'granted';
	requestError: DOMException | null = null;
	requestPermissionCalls = 0;

	constructor(name: string, readonly files: Map<string, string>) {
		this.name = name;
	}

	queryPermission(): Promise<PermissionState> {
		return Promise.resolve(this.permission);
	}

	requestPermission(): Promise<PermissionState> {
		this.requestPermissionCalls += 1;
		if (this.requestError) return Promise.reject(this.requestError);
		this.permission = this.requestResult;
		return Promise.resolve(this.requestResult);
	}

	async *entries(): AsyncIterableIterator<[string, FakeFileHandle]> {
		// Snapshot before yielding so the fake behaves like a live directory.
		const snapshot = await Promise.resolve([...this.files.entries()]);
		for (const [name, content] of snapshot) {
			yield [name, new FakeFileHandle(name, content)];
		}
	}
}

function asHandle(handle: FakeDirectoryHandle): FileSystemDirectoryHandle {
	return handle as unknown as FileSystemDirectoryHandle;
}

function installPicker(handle: FakeDirectoryHandle): void {
	Object.defineProperty(window, 'showDirectoryPicker', {
		configurable: true,
		value: () => Promise.resolve(asHandle(handle)),
	});
}

function setUserActivation(isActive: boolean): void {
	Object.defineProperty(navigator, 'userActivation', {
		configurable: true,
		value: { isActive, hasBeenActive: isActive },
	});
}

/** Run `operation`, asserting it rejects with an `AccessLostError`. */
async function expectAccessLost(
	operation: Promise<unknown>,
): Promise<AccessLostError> {
	try {
		await operation;
	} catch (error) {
		expect(error).toBeInstanceOf(AccessLostError);
		return error as AccessLostError;
	}
	throw new Error('Expected the operation to fail with AccessLostError');
}

describe('BrowserFileSystemApiAdapter — permission handling', () => {
	let handle: FakeDirectoryHandle;
	let adapter: BrowserFileSystemApiAdapter;

	beforeEach(() => {
		handle = new FakeDirectoryHandle(
			'Notes',
			new Map([['note.md', 'hello']]),
		);
		installPicker(handle);
		adapter = new BrowserFileSystemApiAdapter();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		Reflect.deleteProperty(window, 'showDirectoryPicker');
		Reflect.deleteProperty(navigator, 'userActivation');
	});

	/** Pick the folder so the handle is registered under ROOT. */
	async function pick(): Promise<void> {
		const picked = await adapter.pickWorkspaceFolder();
		expect(picked?.path).toBe(ROOT);
	}

	it('reports an expired grant instead of prompting outside a gesture', async () => {
		setUserActivation(false);
		await pick();
		handle.permission = 'prompt';

		const error = await expectAccessLost(adapter.list('/', ROOT));
		expect(error.reason).toBe(ACCESS_LOST_REASONS.PROMPT);
		// The regression: resolveRoot() used to call requestPermission() here,
		// which the browser rejected with a SecurityError in background syncs.
		expect(handle.requestPermissionCalls).toBe(0);
	});

	it('checks permission on handles restored from IndexedDB too', async () => {
		vi.spyOn(HandleStore.prototype, 'getAllKeys').mockResolvedValue([]);
		vi.spyOn(HandleStore.prototype, 'get').mockResolvedValue(asHandle(handle));
		const restored = new BrowserFileSystemApiAdapter();
		setUserActivation(false);
		handle.permission = 'prompt';

		const error = await expectAccessLost(restored.list('/', ROOT));
		expect(error.reason).toBe(ACCESS_LOST_REASONS.PROMPT);
		expect(handle.requestPermissionCalls).toBe(0);
	});

	it('re-grants from a gesture and lets file operations through', async () => {
		setUserActivation(true);
		await pick();
		handle.permission = 'prompt';

		await expect(adapter.requestAccess(ROOT)).resolves.toBe(
			ACCESS_REQUEST_RESULTS.GRANTED,
		);
		expect(handle.requestPermissionCalls).toBe(1);

		const entries = await adapter.list('/', ROOT);
		expect(entries.map((entry) => entry.path)).toEqual(['note.md']);
	});

	it('refuses to prompt when no user activation is live', async () => {
		setUserActivation(false);
		await pick();
		handle.permission = 'prompt';

		await expect(adapter.requestAccess(ROOT)).resolves.toBe(
			ACCESS_REQUEST_RESULTS.GESTURE_REQUIRED,
		);
		expect(handle.requestPermissionCalls).toBe(0);
	});

	it('maps a SecurityError from requestPermission to gesture-required', async () => {
		setUserActivation(true);
		await pick();
		handle.permission = 'prompt';
		handle.requestError = new DOMException(
			'User activation is required to request permissions.',
			'SecurityError',
		);

		await expect(adapter.requestAccess(ROOT)).resolves.toBe(
			ACCESS_REQUEST_RESULTS.GESTURE_REQUIRED,
		);
	});

	it('does not re-prompt a denied handle', async () => {
		setUserActivation(true);
		await pick();
		handle.permission = 'denied';

		await expect(adapter.requestAccess(ROOT)).resolves.toBe(
			ACCESS_REQUEST_RESULTS.DENIED,
		);
		expect(handle.requestPermissionCalls).toBe(0);
	});

	it('reports a missing handle instead of throwing an opaque error', async () => {
		setUserActivation(true);
		await expect(adapter.requestAccess(ROOT)).resolves.toBe(
			ACCESS_REQUEST_RESULTS.NO_HANDLE,
		);

		const error = await expectAccessLost(adapter.list('/', ROOT));
		expect(error.reason).toBe(ACCESS_LOST_REASONS.NO_HANDLE);
	});

	describe('verifyAccess', () => {
		it('treats a re-grantable prompt as fine so no banner appears on reload', async () => {
			await pick();
			handle.permission = 'prompt';
			await expect(adapter.verifyAccess(ROOT)).resolves.toBe(true);
		});

		it('flags a denied grant', async () => {
			await pick();
			handle.permission = 'denied';
			await expect(adapter.verifyAccess(ROOT)).resolves.toBe(false);
		});

		it('flags a handle that no longer exists', async () => {
			vi.spyOn(HandleStore.prototype, 'getAllKeys').mockResolvedValue([]);
			vi.spyOn(HandleStore.prototype, 'get').mockResolvedValue(undefined);
			const restored = new BrowserFileSystemApiAdapter();
			await expect(restored.verifyAccess(ROOT)).resolves.toBe(false);
		});
	});
});
