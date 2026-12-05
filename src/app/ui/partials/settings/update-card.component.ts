import { Component, computed, inject } from '@angular/core';
import { UpdateService, UPDATE_STATE, type UpdateState } from '@services/update.service';

/** Copy shown when the state has nothing dynamic to say. */
const DETAIL_HINTS: Partial<Record<UpdateState, string>> = {
	[UPDATE_STATE.IDLE]: 'Checks once a day on launch.',
	[UPDATE_STATE.CHECKING]: 'Contacting the update server…',
	[UPDATE_STATE.INSTALLING]: 'dotta will restart by itself in a moment.',
};

/**
 * Settings → Updates card.
 *
 * Presentational shell around UpdateService: check / install / progress and the
 * release notes. Hidden on platforms without an updater (web, Android) by the
 * `hidden` host class, so the page layout stays untouched there.
 */
@Component({
	selector: 'app-update-card',
	standalone: true,
	imports: [],
	templateUrl: './update-card.component.html',
	host: { '[class.hidden]': '!update.supported' },
})
export class UpdateCardComponent {
	readonly update = inject(UpdateService);

	/** Headline, per lifecycle state */
	readonly title = computed(() => {
		const state = this.update.state();
		if (state === UPDATE_STATE.AVAILABLE) {
			return `v${this.update.availableVersion() ?? ''} is available`;
		}
		if (state === UPDATE_STATE.UP_TO_DATE) return 'You are up to date';
		if (state === UPDATE_STATE.CHECKING) return 'Checking for updates…';
		if (state === UPDATE_STATE.DOWNLOADING) return 'Downloading update…';
		if (state === UPDATE_STATE.INSTALLING) return 'Installing update…';
		if (state === UPDATE_STATE.ERROR) return 'Update check failed';
		return 'Automatic updates';
	});

	/** Supporting line under the headline */
	readonly detail = computed(() => {
		const state = this.update.state();
		const current = this.update.currentVersion;

		if (state === UPDATE_STATE.DOWNLOADING) {
			const percent = this.progressPercent();
			return percent === null
				? 'Downloading…'
				: `Downloading… ${String(percent)}%`;
		}
		if (state === UPDATE_STATE.ERROR) {
			return this.update.error() ?? 'Could not reach the update server.';
		}
		if (state === UPDATE_STATE.AVAILABLE) {
			return `You are on v${current}. The app restarts after installing.`;
		}
		if (state === UPDATE_STATE.UP_TO_DATE) {
			return `You are running the latest version (v${current}).`;
		}
		return DETAIL_HINTS[state] ?? '';
	});

	/** Action button label */
	readonly actionLabel = computed(() => {
		const state = this.update.state();
		if (state === UPDATE_STATE.AVAILABLE) return 'Install';
		if (state === UPDATE_STATE.CHECKING) return 'Checking…';
		if (state === UPDATE_STATE.DOWNLOADING) return 'Downloading…';
		if (state === UPDATE_STATE.INSTALLING) return 'Installing…';
		if (state === UPDATE_STATE.ERROR) return 'Retry';
		if (state === UPDATE_STATE.UP_TO_DATE) return 'Check again';
		return 'Check now';
	});

	/** Download progress as a whole percentage, or null when unknown */
	readonly progressPercent = computed(() => {
		const value = this.update.progress();
		return value === null ? null : Math.round(value * 100);
	});

	/** The bar only renders while downloading with a known total size. */
	readonly showProgress = computed(
		() =>
			this.update.state() === UPDATE_STATE.DOWNLOADING &&
			this.progressPercent() !== null,
	);

	/** Release notes render only for a pending update that has them. */
	readonly showNotes = computed(
		() =>
			this.update.state() === UPDATE_STATE.AVAILABLE &&
			this.update.notes().length > 0,
	);

	/** Install the pending update, or (re)check when there is none. */
	onAction(): void {
		if (this.update.state() === UPDATE_STATE.AVAILABLE) {
			void this.update.install();
			return;
		}
		void this.update.check();
	}
}
