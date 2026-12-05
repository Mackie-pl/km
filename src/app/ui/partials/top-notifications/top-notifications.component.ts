import { Component, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AndroidOpenFileService } from '@services/android-open-file.service';
import { WorkspaceAccessService } from '@services/workspace-access.service';
import { UpdateService } from '@services/update.service';
import { SyncEngineService } from '@core/sync/sync-engine';

/**
 * Stacked top-of-screen notification banners for out-of-band workspace issues:
 *
 * - An Android "Open with" launched a .md file that isn't inside any known
 *   workspace (prompt: open its folder as a workspace).
 * - The active workspace's folder access was lost, e.g. a SAF grant revoked by
 *   reinstall / system Settings (prompt: re-pick the folder).
 *
 * Presentational shell — all state lives in the injected services.
 */
@Component({
	selector: 'app-top-notifications',
	standalone: true,
	imports: [],
	templateUrl: './top-notifications.component.html',
})
export class TopNotificationsComponent {
	private readonly router = inject(Router);
	private readonly syncEngine = inject(SyncEngineService);
	readonly androidOpenFileService = inject(AndroidOpenFileService);
	readonly workspaceAccessService = inject(WorkspaceAccessService);
	readonly updateService = inject(UpdateService);

	/** Open the workspace creation wizard, then dismiss the unsupported banner. */
	openWorkspaceWizard(): void {
		void this.router.navigate(['/workspace/new']);
		this.androidOpenFileService.dismissUnsupported();
	}

	/** Download + install the update announced by the banner. */
	installUpdate(): void {
		void this.updateService.install();
	}

	/**
	 * Re-pick the lost folder and immediately resume syncing.
	 *
	 * The picker is itself the gesture that re-grants access, so the follow-up
	 * sync needs no extra prompt. Without this kick the workspace would stay
	 * stale until the next focus/tab-switch refresh.
	 */
	async repickFolder(): Promise<void> {
		await this.workspaceAccessService.repick();
		if (this.workspaceAccessService.accessLost()) return;

		try {
			await this.syncEngine.syncAll();
		} catch {
			// syncAll records the failure in its signals; the banner/header
			// already reflect it.
		}
	}
}
