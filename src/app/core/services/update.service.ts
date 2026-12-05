import { Injectable, computed, signal } from '@angular/core';
import type {
	DownloadEvent,
	Update as UpdateHandle,
} from '@tauri-apps/plugin-updater';
import { BUILD_INFO } from '@build-info';
import { STORAGE_KEY } from '@core/types/constants';
import {
	isAndroidRuntime,
	isTauriRuntime,
	isWindowsRuntime,
} from '@core/utils/tauri-runtime';

/** Lifecycle of the in-app update flow. */
export const UPDATE_STATE = {
	UNSUPPORTED: 'unsupported',
	IDLE: 'idle',
	CHECKING: 'checking',
	UP_TO_DATE: 'up-to-date',
	AVAILABLE: 'available',
	DOWNLOADING: 'downloading',
	INSTALLING: 'installing',
	ERROR: 'error',
} as const;

export type UpdateState = (typeof UPDATE_STATE)[keyof typeof UPDATE_STATE];

/** The launch check hits the release manifest at most once a day. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Give up on a stalled manifest request rather than spinning forever. */
const CHECK_TIMEOUT_MS = 30_000;

/** States in which a check or an install is already running. */
const BUSY_STATES: ReadonlySet<UpdateState> = new Set([
	UPDATE_STATE.CHECKING,
	UPDATE_STATE.DOWNLOADING,
	UPDATE_STATE.INSTALLING,
]);

/** Last successful check, in epoch ms — null when never checked / unreadable. */
function readLastCheck(): number | null {
	try {
		const raw = localStorage.getItem(STORAGE_KEY.UPDATE_LAST_CHECK);
		if (!raw) return null;
		const value = Number(raw);
		return Number.isFinite(value) ? value : null;
	} catch {
		return null;
	}
}

function writeLastCheck(timestamp: number): void {
	try {
		localStorage.setItem(STORAGE_KEY.UPDATE_LAST_CHECK, String(timestamp));
	} catch {
		// Storage blocked: the throttle just won't survive a restart.
	}
}

/** Human-readable message for an unknown thrown value. */
function describeError(error: unknown): string {
	return error instanceof Error ? error.message : 'Unexpected update error';
}

/**
 * In-app updates for the desktop builds, backed by `tauri-plugin-updater`.
 *
 * The plugin reads the static manifest configured in `tauri.conf.json`
 * (`plugins.updater.endpoints`), verifies the minisign signature of the
 * installer, downloads it and — on Windows — hands over to the NSIS installer,
 * which quits and relaunches the app itself. macOS/Linux are relaunched here.
 *
 * Scope: desktop Tauri only. The web build has no Rust side, and Android ships
 * through a store, so both stay `UNSUPPORTED` and every method is a no-op.
 *
 * Errors are never thrown to callers: a failed check (offline, 404, bad
 * signature) lands in `state`/`error` so the UI can offer a retry.
 */
@Injectable({ providedIn: 'root' })
export class UpdateService {
	/** Whether this build can update itself at all. */
	readonly supported = isTauriRuntime() && !isAndroidRuntime();

	/** Version compiled into the running build (see build-info.ts). */
	readonly currentVersion = BUILD_INFO.version;

	readonly state = signal<UpdateState>(
		this.supported ? UPDATE_STATE.IDLE : UPDATE_STATE.UNSUPPORTED,
	);

	/** Version announced by the release manifest, when one is available. */
	readonly availableVersion = signal<string | null>(null);

	/** Release notes from the manifest (may be empty). */
	readonly notes = signal('');

	/** Message from the last failed check or install. */
	readonly error = signal<string | null>(null);

	/** Download progress 0..1, or null while the total size is unknown. */
	readonly progress = signal<number | null>(null);

	/** Epoch ms of the last successful check, persisted across launches. */
	readonly lastCheckedAt = signal<number | null>(readLastCheck());

	/** Hides the banner for this session without forgetting the update. */
	readonly dismissed = signal(false);

	/** True while a check or install is running — disable the UI actions. */
	readonly busy = computed(() => BUSY_STATES.has(this.state()));

	/** The banner shows only for a found, not-yet-dismissed update. */
	readonly showBanner = computed(
		() => this.state() === UPDATE_STATE.AVAILABLE && !this.dismissed(),
	);

	/** The update announced by the manifest, kept for the install step. */
	private pending: UpdateHandle | null = null;

	/** De-duplicates concurrent checks (banner + settings button). */
	private inflight: Promise<void> | null = null;

	private totalBytes: number | null = null;
	private downloadedBytes = 0;

	/** Check the manifest now — bypasses the daily throttle. */
	async check(): Promise<void> {
		if (!this.supported) return;
		if (this.inflight) return this.inflight;

		this.inflight = this.runCheck().finally(() => {
			this.inflight = null;
		});
		return this.inflight;
	}

	/** Called once at boot; honours the daily throttle. */
	async checkOnStartup(): Promise<void> {
		if (!this.supported) return;
		const last = this.lastCheckedAt() ?? 0;
		if (Date.now() - last < UPDATE_CHECK_INTERVAL_MS) return;
		await this.check();
	}

	/**
	 * Download and install the update found by the last check, then restart.
	 * On Windows the process exits during the install (the NSIS installer
	 * relaunches it), so the promise may never settle — that is expected.
	 */
	async install(): Promise<void> {
		const update = this.pending;
		if (!update || this.busy()) return;

		this.state.set(UPDATE_STATE.DOWNLOADING);
		this.dismissed.set(true);
		this.error.set(null);
		this.progress.set(0);
		this.totalBytes = null;
		this.downloadedBytes = 0;

		try {
			await update.downloadAndInstall((event) => {
				this.trackProgress(event);
			});
			this.state.set(UPDATE_STATE.INSTALLING);
			await this.restartIfNeeded();
		} catch (error: unknown) {
			this.fail(error);
			await this.clearPending();
		}
	}

	/** Hide the banner; Settings still offers the pending update. */
	dismiss(): void {
		this.dismissed.set(true);
	}

	private async runCheck(): Promise<void> {
		this.state.set(UPDATE_STATE.CHECKING);
		this.error.set(null);

		try {
			const { check } = await import('@tauri-apps/plugin-updater');
			const update = await check({ timeout: CHECK_TIMEOUT_MS });
			const checkedAt = Date.now();
			this.lastCheckedAt.set(checkedAt);
			writeLastCheck(checkedAt);

			if (!update) {
				await this.clearPending();
				this.availableVersion.set(null);
				this.notes.set('');
				this.progress.set(null);
				this.state.set(UPDATE_STATE.UP_TO_DATE);
				return;
			}

			await this.clearPending();
			this.pending = update;
			this.availableVersion.set(update.version);
			this.notes.set(update.body ?? '');
			this.progress.set(null);
			this.dismissed.set(false);
			this.state.set(UPDATE_STATE.AVAILABLE);
		} catch (error: unknown) {
			this.fail(error);
		}
	}

	/** Windows hands over to the NSIS installer, which restarts the app. */
	private async restartIfNeeded(): Promise<void> {
		if (isWindowsRuntime()) return;
		const { relaunch } = await import('@tauri-apps/plugin-process');
		await relaunch();
	}

	private trackProgress(event: DownloadEvent): void {
		switch (event.event) {
			case 'Started':
				this.totalBytes = event.data.contentLength ?? null;
				this.downloadedBytes = 0;
				this.progress.set(this.totalBytes ? 0 : null);
				break;
			case 'Progress':
				this.downloadedBytes += event.data.chunkLength;
				this.progress.set(
					this.totalBytes
						? Math.min(1, this.downloadedBytes / this.totalBytes)
						: null,
				);
				break;
			case 'Finished':
				this.progress.set(1);
				break;
		}
	}

	private fail(error: unknown): void {
		this.error.set(describeError(error));
		this.state.set(UPDATE_STATE.ERROR);
	}

	/** Release the Rust-side handle so its downloaded bytes can be dropped. */
	private async clearPending(): Promise<void> {
		const pending = this.pending;
		this.pending = null;
		if (!pending) return;

		try {
			await pending.close();
		} catch {
			// Already consumed by an install — nothing to release.
		}
	}
}
