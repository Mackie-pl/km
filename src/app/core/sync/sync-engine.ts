import {
	effect,
	inject,
	Injectable,
	signal,
	type OnDestroy,
} from '@angular/core';
import { Router } from '@angular/router';
import { AdaptersManager } from '@core/adapters/manager';
import { WorkspaceService } from '@core/services/workspace.service';
import { WorkspaceAccessService } from '@core/services/workspace-access.service';
import {
	ACCESS_REQUEST_RESULTS,
	AccessLostError,
} from '@core/adapters/access-error';
import { DOM_EXCEPTION_NAMES } from '@core/utils/dom-exception-names';
import { debugLog } from '@core/utils/debug-logger';
import { timeout } from '@core/utils/async';
import { VaultStore } from '@vault/store';
import { getAdapterRoot } from '@core/adapters/adapter.interface';
import { SyncPushPhase } from './sync-push-phase';
import { SyncPullPhase } from './sync-pull-phase';
import { SyncWatchPhase } from './sync-watch-phase';
import type { ActiveAdapterEntry } from './sync-types';

@Injectable({
	providedIn: 'root',
})
export class SyncEngineService implements OnDestroy {
	private scheduled = false;
	/** Identity+adapters of the workspace currently being watched (null = none). */
	private watchSignature: string | null = null;
	private pulling = false;
	private pullRequested = false;
	private pushing = false;
	private pushRequested = false;

	/**
	 * Serializes push and pull phase executions. The two cycles have separate
	 * reentrancy flags, so without this a pull could read remote content while
	 * a push is mid-write and reconcile against a half-updated remote.
	 */
	private phaseChain: Promise<unknown> = Promise.resolve();

	/** Run `fn` after any in-flight phase execution completes. */
	private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.phaseChain.then(fn, fn);
		this.phaseChain = run.catch(() => undefined);
		return run;
	}

	/** Phase executors — instantiated once, reused across cycles. */
	private readonly pushPhase: SyncPushPhase;
	private readonly pullPhase: SyncPullPhase;
	private readonly watchPhase: SyncWatchPhase;

	// ──────────────────────────────────────────────
	// Reactive state (consumed by the header)
	// ──────────────────────────────────────────────

	/** Whether a background auto-sync cycle has failed. */
	readonly syncFailed = signal(false);

	/** Whether a sync operation (push/pull/syncAll) is in flight. */
	readonly isSyncing = signal(false);

	/** Human-readable description of the last sync error (null = no error). */
	readonly lastSyncError = signal<string | null>(null);

	/** Reset error state — called after a successful sync cycle. */
	clearSyncError(): void {
		this.syncFailed.set(false);
		this.lastSyncError.set(null);
	}

	private readonly vault = inject(VaultStore);
	private readonly manager = inject(AdaptersManager);
	private readonly workspaceService = inject(WorkspaceService);
	private readonly workspaceAccess = inject(WorkspaceAccessService);
	private readonly router = inject(Router);

	constructor() {
		this.pushPhase = new SyncPushPhase(this.vault);
		this.pullPhase = new SyncPullPhase(this.vault);
		this.watchPhase = new SyncWatchPhase(
			this.vault,
			this.router,
			() => this.getActiveAdapters(),
			() => this.forcePull(),
			(err: unknown) => {
				this.#onWatchError(err);
			},
		);

		// Auto-push on entries needing sync
		effect(() => {
			const needingSync = this.vault.entriesNeedingSync();
			if (needingSync.length > 0) void this.scheduleSync();
		});

		// Pull + watch on workspace activation; unwind on deactivation.
		// Restart the watch lifecycle whenever the active workspace identity or
		// its adapter set changes: `activateWorkspace` swaps one workspace for
		// another directly (never through null), and `startWatching` early-returns
		// while already watching — so without an explicit stop here, switching
		// workspaces would leak the previous one's watchers (e.g. a Drive poller
		// that keeps re-arming the reconnect prompt) and never watch the new one.
		effect(() => {
			const ws = this.workspaceService.activeWorkspace();
			const signature = ws
				? `${ws.id}::${[...ws.activeSyncAdapters].sort().join(',')}`
				: null;
			if (signature === this.watchSignature) return;
			this.watchSignature = signature;

			this.stopWatching();
			if (ws) {
				void this.forcePull();
				void this.startWatching();
			}
		});
	}

	/** Unsubscribe from all watchers on destroy. */
	ngOnDestroy(): void {
		this.watchPhase.destroy();
	}

	// ──────────────────────────────────────────────
	// Public API
	// ──────────────────────────────────────────────

	/**
	 * Schedule a push cycle (debounced by 1s).
	 * Safe to call multiple times — only one cycle runs at a time.
	 */
	async scheduleSync(): Promise<void> {
		if (this.scheduled) return;
		this.scheduled = true;
		await timeout(1000);
		this.scheduled = false;
		void this.runSync();
	}

	/**
	 * Force a pull cycle immediately (no debounce).
	 * Used on workspace activation and by manual refresh.
	 */
	async forcePull(): Promise<void> {
		if (this.pulling) {
			this.pullRequested = true;
			return;
		}
		this.pulling = true;
		this.isSyncing.set(true);
		try {
			const adapters = this.getActiveAdapters();
			await this.registerScopes(adapters);
			await this.runExclusive(() => this.pullPhase.execute(adapters));
			this.clearSyncError();
		} catch (err) {
			this.syncFailed.set(true);
			this.lastSyncError.set(this.formatError(err));
		} finally {
			this.pulling = false;
			this.isSyncing.set(false);
			// If another pull was queued while this one was in flight (e.g. an
			// adapter was activated mid-pull), re-run with the updated state.
			if (this.pullRequested) {
				this.pullRequested = false;
				void this.forcePull();
			}
		}
	}

	/**
	 * Pull then push — used by manual "Sync now" button.
	 *
	 * Starts by renewing expired adapter grants: this method is invoked
	 * straight from the click, and browsers only allow the permission prompt
	 * while that click's user activation is live. Doing it later (inside the
	 * phase queue) is what made the re-sync button unable to re-grant access.
	 */
	async syncAll(): Promise<void> {
		this.isSyncing.set(true);
		try {
			const adapters = this.getActiveAdapters();
			await this.reauthorizeAdapters(adapters);
			await this.registerScopes(adapters);
			await this.runExclusive(() => this.pullPhase.execute(adapters));
			await this.runExclusive(() => this.pushPhase.execute(adapters));
			this.clearSyncError();
		} catch (err) {
			this.syncFailed.set(true);
			this.lastSyncError.set(this.formatError(err));
			throw err;
		} finally {
			this.isSyncing.set(false);
		}
	}

	/**
	 * Re-read a single entry from all active adapters and apply changes
	 * to the vault. First adapter success wins — no multi-adapter merge.
	 *
	 * Safe to call frequently (focus events, polling) — the reconciler
	 * handles conflict detection and creates `.conflict-*` copies when
	 * local pending changes exist.
	 *
	 * @param entryId - Vault entry ID to refresh
	 */
	async refreshEntry(entryId: string): Promise<void> {
		const entry = this.vault.getById(entryId);
		if (!entry || entry.deleted) return;

		for (const { adapter, root } of this.getActiveAdapters()) {
			try {
				const content = await adapter.read(entry.path, root);
				await this.vault.applyExternalFile(
					entry.path,
					content,
					adapter.id,
				);
				return;
			} catch {
				continue;
			}
		}
	}

	/**
	 * Re-read a file by path (without knowing its entry ID) from all
	 * active adapters. Used on note-navigation before the editor mounts.
	 *
	 * @param filePath - Vault-relative file path to refresh
	 */
	async refreshPath(filePath: string): Promise<void> {
		const entry = this.vault.getByPath(filePath);
		if (entry) {
			await this.refreshEntry(entry.id);
			return;
		}

		for (const { adapter, root } of this.getActiveAdapters()) {
			try {
				const content = await adapter.read(filePath, root);
				await this.vault.applyExternalFile(
					filePath,
					content,
					adapter.id,
				);
				return;
			} catch {
				continue;
			}
		}
	}

	/**
	 * Re-read a single folder's direct children from disk and reconcile.
	 * Delegated to SyncWatchPhase.
	 */
	async refreshFolder(folderPath: string): Promise<void> {
		await this.watchPhase.refreshFolder(folderPath);
	}

	// ──────────────────────────────────────────────
	// Watch lifecycle
	// ──────────────────────────────────────────────

	async startWatching(): Promise<void> {
		await this.watchPhase.startWatching();
	}

	stopWatching(): void {
		this.watchPhase.stopWatching();
	}

	// ──────────────────────────────────────────────
	// Internal
	// ──────────────────────────────────────────────

	/**
	 * Only push — triggered by entriesNeedingSync changes.
	 *
	 * Reentrancy-safe: only one push cycle runs at a time. If a push is
	 * requested while one is in flight (e.g. markAdapterSynced re-fires the
	 * auto-push effect mid-cycle), the request is coalesced and the cycle
	 * re-runs once on completion. This prevents concurrent commits on the same
	 * git branch, which diverge and cause non-fast-forward push failures.
	 */
	private async runSync(): Promise<void> {
		if (this.pushing) {
			this.pushRequested = true;
			return;
		}

		const adapters = this.getActiveAdapters();
		if (adapters.length === 0) return;

		this.pushing = true;
		this.isSyncing.set(true);
		try {
			await this.runExclusive(() => this.pushPhase.execute(adapters));
			this.clearSyncError();
		} catch (err) {
			this.syncFailed.set(true);
			this.lastSyncError.set(this.formatError(err));
		} finally {
			this.pushing = false;
			this.isSyncing.set(false);
			// If a push was requested mid-cycle, run one more cycle to flush
			// any entries that became pending while this one was in flight.
			if (this.pushRequested) {
				this.pushRequested = false;
				void this.runSync();
			}
		}
	}

	/** Called when SyncWatchPhase encounters a watch startup error. */
	#onWatchError(err: unknown): void {
		console.error('[Sync] Failed to start watching:', err);
		this.syncFailed.set(true);
		this.lastSyncError.set(this.formatError(err));
	}

	/**
	 * Renew adapter grants that can be re-requested in place (browser FS).
	 *
	 * Runs before the phase queue so the browser still sees the original
	 * click's user activation. A denied or missing grant also flags the
	 * workspace as access-lost, routing the user to the folder picker — the
	 * only remedy once the browser refuses to prompt again.
	 */
	private async reauthorizeAdapters(
		adapters: ActiveAdapterEntry[],
	): Promise<void> {
		for (const { adapter, root } of adapters) {
			const requestAccess = adapter.requestAccess?.bind(adapter);
			if (!requestAccess || !root) continue;

			try {
				const outcome = await requestAccess(root);
				debugLog(
					`[Sync] ${adapter.id} access request: ${outcome}`,
				);
				if (
					outcome === ACCESS_REQUEST_RESULTS.DENIED ||
					outcome === ACCESS_REQUEST_RESULTS.NO_HANDLE
				) {
					this.flagAccessLost();
				}
			} catch (err) {
				console.warn(
					`[Sync] Access request failed for ${adapter.id}:`,
					err,
				);
			}
		}
	}

	/** Surface the folder-access banner for the active workspace. */
	private flagAccessLost(): void {
		const ws = this.workspaceService.activeWorkspace();
		if (ws) this.workspaceAccess.accessLost.set(ws);
	}

	private async registerScopes(
		adapters: ActiveAdapterEntry[],
	): Promise<void> {
		for (const { adapter, root } of adapters) {
			if (adapter.registerScope && root) {
				try {
					await adapter.registerScope(root);
				} catch (err) {
					console.warn(
						`[Sync] Failed to register scope for ${adapter.id}:`,
						err,
					);
				}
			}
		}
	}

	private getActiveAdapters(): ActiveAdapterEntry[] {
		const ws = this.workspaceService.activeWorkspace();
		if (!ws) return [];

		return ws.activeSyncAdapters
			.map((id) => {
				const list = this.manager.getAdaptersByIds([id]);
				const a = list[0];
				if (!a) return null;
				const config = ws.adapterConfigs.find(
					(c) => c.adapterId === id,
				);
				return {
					adapter: a,
					root: config ? getAdapterRoot(config) : undefined,
				};
			})
			.filter((e): e is ActiveAdapterEntry => e !== null);
	}

	private formatError(err: unknown): string {
		if (
			err instanceof DOMException &&
			err.name === DOM_EXCEPTION_NAMES.NOT_ALLOWED_ERROR
		) {
			return 'Sync permission needed — click to re-grant access';
		}
		if (err instanceof AccessLostError) {
			return err.message;
		}
		if (err instanceof AggregateError) {
			// The push/pull phases collect per-entry failures as strings; surface
			// the first so the message is specific (e.g. the divergence notice)
			// rather than the generic aggregate wrapper.
			const first = err.errors[0] as unknown;
			if (typeof first === 'string') return first;
			if (first instanceof Error) return first.message;
			return err.message;
		}
		if (err instanceof Error) {
			return err.message;
		}
		return String(err);
	}
}
