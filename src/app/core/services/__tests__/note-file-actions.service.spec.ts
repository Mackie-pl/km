import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { PLATFORM, type Platform } from '@core/types/constants';
import { PlatformService } from '../platform.service';
import { WorkspaceService, type Workspace } from '../workspace.service';
import {
	NoteFileActionsService,
	joinSystemPath,
	markdownFileName,
	resolveSystemPath,
	toNativePath,
} from '../note-file-actions.service';

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeTextFile: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ revealItemInDir: vi.fn() }));

const WINDOWS_ROOT = 'C:/Users/me/vault';
const WINDOWS_NOTE = 'C:\\Users\\me\\vault\\notes\\a.md';

/** Restored after each test so an Android UA never leaks into later cases. */
const ORIGINAL_USER_AGENT = navigator.userAgent;

/** Toggle the `__TAURI_INTERNALS__` marker the runtime detection looks at. */
function setTauriRuntime(present: boolean): void {
	const w = window as { __TAURI_INTERNALS__?: unknown };
	if (present) w.__TAURI_INTERNALS__ = {};
	else delete w.__TAURI_INTERNALS__;
}

/** Override the user-agent for the Android detection, restoring afterwards. */
function setUserAgent(userAgent: string): void {
	Object.defineProperty(navigator, 'userAgent', {
		value: userAgent,
		configurable: true,
	});
}

/** Stub the async Clipboard API for the current test. */
function stubClipboard(writeText: (text: string) => Promise<void>): void {
	Object.defineProperty(navigator, 'clipboard', {
		value: { writeText },
		configurable: true,
	});
}

/** Workspace backed by the native filesystem adapter. */
function nativeWorkspace(root = WINDOWS_ROOT): Workspace {
	return {
		id: 'w1',
		name: 'Vault',
		activeSyncAdapters: ['tauri-fs'],
		adapterConfigs: [{ adapterId: 'tauri-fs', path: root }],
	};
}

describe('note file path helpers', () => {
	it('joins a root and a relative path, normalizing separators', () => {
		expect(
			joinSystemPath('C:\\Users\\me\\vault\\', '/notes/a.md'),
		).toBe('C:/Users/me/vault/notes/a.md');
		expect(joinSystemPath('/home/me/vault/', 'notes/a.md')).toBe(
			'/home/me/vault/notes/a.md',
		);
	});

	it('converts to native separators only on Windows', () => {
		expect(toNativePath('C:/Users/me/vault/a.md', PLATFORM.WINDOWS)).toBe(
			'C:\\Users\\me\\vault\\a.md',
		);
		expect(toNativePath('/home/me/vault/a.md', PLATFORM.LINUX)).toBe(
			'/home/me/vault/a.md',
		);
	});

	it('resolves an absolute system path per platform', () => {
		expect(
			resolveSystemPath(WINDOWS_ROOT, 'notes/a.md', PLATFORM.WINDOWS),
		).toBe(WINDOWS_NOTE);
		expect(
			resolveSystemPath('/home/me/vault', 'notes/a.md', PLATFORM.LINUX),
		).toBe('/home/me/vault/notes/a.md');
	});

	it('adds a .md extension only when missing', () => {
		expect(markdownFileName('note.md')).toBe('note.md');
		expect(markdownFileName('Note.MD')).toBe('Note.MD');
		expect(markdownFileName('note')).toBe('note.md');
	});
});

describe('NoteFileActionsService', () => {
	const activeWorkspace = signal<Workspace | null>(null);
	const isDesktop = signal(true);
	const platform = signal<Platform>(PLATFORM.WINDOWS);
	let service: NoteFileActionsService;

	/**
	 * Build a fresh service. Needed whenever the Tauri-runtime marker changes:
	 * `canUseSystemPath` is a computed and the marker is not reactive (it never
	 * changes in a real app, so caching it is correct).
	 */
	function createService(): NoteFileActionsService {
		TestBed.resetTestingModule();
		TestBed.configureTestingModule({
			providers: [
				NoteFileActionsService,
				{ provide: WorkspaceService, useValue: { activeWorkspace } },
				{
					provide: PlatformService,
					useValue: {
						isDesktop,
						isDesktopTauri: signal(true),
						isMobile: signal(false),
						platform,
					},
				},
			],
		});
		return TestBed.inject(NoteFileActionsService);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		activeWorkspace.set(null);
		isDesktop.set(true);
		platform.set(PLATFORM.WINDOWS);
		setTauriRuntime(true);
		service = createService();
	});

	afterEach(() => {
		setUserAgent(ORIGINAL_USER_AGENT);
		setTauriRuntime(false);
		vi.restoreAllMocks();
	});

	it('offers download on desktop only', () => {
		expect(service.canDownload()).toBe(true);
		isDesktop.set(false);
		expect(service.canDownload()).toBe(false);
	});

	it('offers no system path for cloud- or browser-backed workspaces', () => {
		activeWorkspace.set({
			id: 'w1',
			name: 'Vault',
			activeSyncAdapters: ['browser-file-system-api'],
			adapterConfigs: [
				{
					adapterId: 'browser-file-system-api',
					path: 'browser:Notes',
				},
			],
		});

		expect(service.canUseSystemPath()).toBe(false);
		expect(service.systemPath({ path: 'notes/a.md' })).toBeNull();
	});

	it('requires the native shell as well as a native adapter', () => {
		activeWorkspace.set(nativeWorkspace());
		expect(service.canUseSystemPath()).toBe(true);

		setTauriRuntime(false);
		service = createService();

		expect(service.canUseSystemPath()).toBe(false);
		expect(service.systemPath({ path: 'notes/a.md' })).toBeNull();
	});

	it('hides path actions on Android, whose tauri-fs root is a content:// URI', () => {
		activeWorkspace.set(nativeWorkspace());
		setUserAgent(
			'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile',
		);

		expect(service.canUseSystemPath()).toBe(false);
		expect(service.systemPath({ path: 'notes/a.md' })).toBeNull();
	});

	it('resolves a Windows system path for a local entry', () => {
		activeWorkspace.set(nativeWorkspace());
		expect(service.systemPath({ path: 'notes/a.md' })).toBe(WINDOWS_NOTE);
	});

	it('resolves a POSIX system path on Linux', () => {
		activeWorkspace.set(nativeWorkspace('/home/me/vault'));
		platform.set(PLATFORM.LINUX);

		expect(service.systemPath({ path: 'notes/a.md' })).toBe(
			'/home/me/vault/notes/a.md',
		);
	});

	it('labels the reveal action for the current OS', () => {
		expect(service.revealLabel()).toBe('Show in Explorer');
		platform.set(PLATFORM.LINUX);
		expect(service.revealLabel()).toBe('Reveal in file manager');
	});

	// ---- Actions ----

	it('saves the markdown through the native dialog under Tauri', async () => {
		vi.mocked(save).mockResolvedValue('C:/Users/me/Downloads/note.md');
		vi.mocked(writeTextFile).mockResolvedValue(undefined);

		const saved = await service.downloadMarkdown({
			name: 'note',
			content: '# Note',
		});

		expect(saved).toBe(true);
		expect(save).toHaveBeenCalledWith(
			expect.objectContaining({ defaultPath: 'note.md' }),
		);
		expect(writeTextFile).toHaveBeenCalledWith(
			'C:/Users/me/Downloads/note.md',
			'# Note',
		);
	});

	it('writes nothing when the save dialog is dismissed', async () => {
		vi.mocked(save).mockResolvedValue(null);

		const saved = await service.downloadMarkdown({
			name: 'note.md',
			content: '# Note',
		});

		expect(saved).toBe(false);
		expect(writeTextFile).not.toHaveBeenCalled();
	});

	it('refuses to export a note whose body is not loaded', async () => {
		await expect(
			service.downloadMarkdown({ name: 'note.md' }),
		).rejects.toThrow(/not been loaded/);
		expect(save).not.toHaveBeenCalled();
	});

	it('falls back to a blob download outside Tauri', async () => {
		setTauriRuntime(false);
		const createObjectURL = vi.fn(() => 'blob:note');
		Object.defineProperty(URL, 'createObjectURL', {
			value: createObjectURL,
			configurable: true,
		});
		Object.defineProperty(URL, 'revokeObjectURL', {
			value: vi.fn(),
			configurable: true,
		});
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, 'click')
			.mockImplementation(() => undefined);

		const saved = await service.downloadMarkdown({
			name: 'note',
			content: '# Note',
		});

		expect(saved).toBe(true);
		expect(createObjectURL).toHaveBeenCalledTimes(1);
		expect(click).toHaveBeenCalledTimes(1);
		expect(save).not.toHaveBeenCalled();
	});

	it('copies the absolute path to the clipboard', async () => {
		activeWorkspace.set(nativeWorkspace());
		const writeText = vi.fn(() => Promise.resolve());
		stubClipboard(writeText);

		const copied = await service.copySystemPath({ path: 'notes/a.md' });

		expect(copied).toBe(true);
		expect(writeText).toHaveBeenCalledWith(WINDOWS_NOTE);
	});

	it('falls back to execCommand when the Clipboard API is unavailable', async () => {
		activeWorkspace.set(nativeWorkspace());
		const writeText = vi.fn(() => Promise.reject(new Error('denied')));
		stubClipboard(writeText);
		const execCommand = vi.fn(() => true);
		Object.defineProperty(document, 'execCommand', {
			value: execCommand,
			configurable: true,
		});

		const copied = await service.copySystemPath({ path: 'notes/a.md' });

		expect(copied).toBe(true);
		expect(execCommand).toHaveBeenCalledWith('copy');
	});

	it('does not touch the clipboard without a native root', async () => {
		const writeText = vi.fn(() => Promise.resolve());
		stubClipboard(writeText);

		const copied = await service.copySystemPath({ path: 'notes/a.md' });

		expect(copied).toBe(false);
		expect(writeText).not.toHaveBeenCalled();
	});

	it('reveals the entry in the file manager', async () => {
		activeWorkspace.set(nativeWorkspace());
		vi.mocked(revealItemInDir).mockResolvedValue(undefined);

		const revealed = await service.revealInFileManager({
			path: 'notes/a.md',
		});

		expect(revealed).toBe(true);
		expect(revealItemInDir).toHaveBeenCalledWith(WINDOWS_NOTE);
	});
});
