import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { DownloadEvent, Update } from '@tauri-apps/plugin-updater';
import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { STORAGE_KEY } from '@core/types/constants';
import {
	UpdateService,
	UPDATE_CHECK_INTERVAL_MS,
	UPDATE_STATE,
} from '../update.service';

vi.mock('@tauri-apps/plugin-updater', () => ({ check: vi.fn() }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));

/** Toggle the `__TAURI_INTERNALS__` marker the runtime detection looks at. */
function setTauriRuntime(present: boolean): void {
	const w = window as { __TAURI_INTERNALS__?: unknown };
	if (present) w.__TAURI_INTERNALS__ = {};
	else delete w.__TAURI_INTERNALS__;
}

/** Minimal stand-in for the plugin's `Update` handle. */
function fakeUpdate(
	version = '0.3.0',
): { update: Update; downloadAndInstall: ReturnType<typeof vi.fn> } {
	const downloadAndInstall = vi.fn(
		(onEvent?: (event: DownloadEvent) => void): Promise<void> => {
			onEvent?.({ event: 'Started', data: { contentLength: 200 } });
			onEvent?.({ event: 'Progress', data: { chunkLength: 100 } });
			onEvent?.({ event: 'Progress', data: { chunkLength: 100 } });
			onEvent?.({ event: 'Finished' });
			return Promise.resolve();
		},
	);

	const update = {
		currentVersion: '0.2.2',
		version,
		body: 'Release notes',
		downloadAndInstall,
		close: vi.fn(() => Promise.resolve()),
	} as unknown as Update;

	return { update, downloadAndInstall };
}

describe('UpdateService', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		localStorage.clear();
		setTauriRuntime(true);
	});

	afterEach(() => {
		setTauriRuntime(false);
	});

	it('stays inert outside the Tauri runtime', async () => {
		setTauriRuntime(false);
		const service = new UpdateService();

		expect(service.supported).toBe(false);
		expect(service.state()).toBe(UPDATE_STATE.UNSUPPORTED);

		await service.check();
		await service.install();

		expect(check).not.toHaveBeenCalled();
	});

	it('reports up-to-date when the manifest has no newer version', async () => {
		vi.mocked(check).mockResolvedValue(null);
		const service = new UpdateService();

		await service.check();

		expect(service.state()).toBe(UPDATE_STATE.UP_TO_DATE);
		expect(service.availableVersion()).toBeNull();
		expect(service.lastCheckedAt()).not.toBeNull();
		expect(localStorage.getItem(STORAGE_KEY.UPDATE_LAST_CHECK)).not.toBeNull();
	});

	it('surfaces an available update and shows the banner', async () => {
		const { update } = fakeUpdate('0.3.0');
		vi.mocked(check).mockResolvedValue(update);
		const service = new UpdateService();

		await service.check();

		expect(service.state()).toBe(UPDATE_STATE.AVAILABLE);
		expect(service.availableVersion()).toBe('0.3.0');
		expect(service.notes()).toBe('Release notes');
		expect(service.showBanner()).toBe(true);
	});

	it('keeps the update after dismissing the banner', async () => {
		const { update } = fakeUpdate();
		vi.mocked(check).mockResolvedValue(update);
		const service = new UpdateService();
		await service.check();

		service.dismiss();

		expect(service.showBanner()).toBe(false);
		expect(service.state()).toBe(UPDATE_STATE.AVAILABLE);
	});

	it('downloads, installs and relaunches off Windows', async () => {
		const { update, downloadAndInstall } = fakeUpdate();
		vi.mocked(check).mockResolvedValue(update);
		const service = new UpdateService();
		await service.check();

		await service.install();

		expect(downloadAndInstall).toHaveBeenCalledTimes(1);
		expect(service.progress()).toBe(1);
		expect(service.state()).toBe(UPDATE_STATE.INSTALLING);
		expect(relaunch).toHaveBeenCalledTimes(1);
	});

	it('turns a failed check into an error state instead of throwing', async () => {
		vi.mocked(check).mockRejectedValue(new Error('network down'));
		const service = new UpdateService();

		await expect(service.check()).resolves.toBeUndefined();

		expect(service.state()).toBe(UPDATE_STATE.ERROR);
		expect(service.error()).toBe('network down');
	});

	it('throttles the startup check to once a day', async () => {
		vi.mocked(check).mockResolvedValue(null);
		localStorage.setItem(
			STORAGE_KEY.UPDATE_LAST_CHECK,
			String(Date.now() - UPDATE_CHECK_INTERVAL_MS / 2),
		);
		const service = new UpdateService();

		await service.checkOnStartup();

		expect(check).not.toHaveBeenCalled();
	});

	it('checks on startup when the last check is stale', async () => {
		vi.mocked(check).mockResolvedValue(null);
		localStorage.setItem(
			STORAGE_KEY.UPDATE_LAST_CHECK,
			String(Date.now() - UPDATE_CHECK_INTERVAL_MS * 2),
		);
		const service = new UpdateService();

		await service.checkOnStartup();

		expect(check).toHaveBeenCalledTimes(1);
		expect(service.state()).toBe(UPDATE_STATE.UP_TO_DATE);
	});
});
