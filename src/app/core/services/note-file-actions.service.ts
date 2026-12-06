import { computed, inject, Injectable } from '@angular/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { PLATFORM, type Platform } from '@core/types/constants';
import { isAndroidRuntime, isTauriRuntime } from '@core/utils/tauri-runtime';
import type { VaultEntry } from '@vault/store';
import { PlatformService } from './platform.service';
import { WorkspaceService } from './workspace.service';

/**
 * Adapter that maps vault-relative paths onto real filesystem paths.
 * The browser File System Access adapter exposes `browser:<name>` handles
 * instead, so it cannot provide a system path to copy or reveal.
 */
const SYSTEM_PATH_ADAPTER_ID = 'tauri-fs';

/** Entry fields needed to download a note as a markdown file. */
export type MarkdownDownloadEntry = Pick<VaultEntry, 'name' | 'content'>;

/** Entry fields needed to resolve an on-disk location. */
export type SystemPathEntry = Pick<VaultEntry, 'path'>;

/**
 * Join a workspace root and a vault-relative path into an absolute path.
 * Accepts either separator style on input; returns forward slashes.
 */
export function joinSystemPath(root: string, relativePath: string): string {
	const cleanRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
	const cleanRelative = relativePath
		.replace(/\\/g, '/')
		.replace(/^\/+/, '');
	return cleanRelative ? `${cleanRoot}/${cleanRelative}` : cleanRoot;
}

/** Convert a forward-slash path to the platform's native separator style. */
export function toNativePath(path: string, platform: Platform): string {
	return platform === PLATFORM.WINDOWS ? path.replace(/\//g, '\\') : path;
}

/** Absolute, natively-separated path for an entry inside `root`. */
export function resolveSystemPath(
	root: string,
	relativePath: string,
	platform: Platform,
): string {
	return toNativePath(joinSystemPath(root, relativePath), platform);
}

/** Ensure a download uses the `.md` extension (entry names normally have it). */
export function markdownFileName(name: string): string {
	return /\.md$/i.test(name) ? name : `${name}.md`;
}

/**
 * File actions surfaced in the note/folder context menu:
 *
 * - **Download .md** — desktop only: native save dialog under Tauri, a Blob
 *   download in a desktop browser.
 * - **Copy system path** / **Reveal in file manager** — only when the active
 *   workspace is backed by the native filesystem adapter, where a real path
 *   exists to copy or hand to the OS file manager.
 */
@Injectable({ providedIn: 'root' })
export class NoteFileActionsService {
	private readonly workspaceService = inject(WorkspaceService);
	private readonly platformService = inject(PlatformService);

	/** Root of the workspace's native-filesystem adapter, if one is active. */
	readonly localRoot = computed<string | null>(() => {
		const workspace = this.workspaceService.activeWorkspace();
		if (!workspace?.activeSyncAdapters.includes(SYSTEM_PATH_ADAPTER_ID)) {
			return null;
		}
		const config = workspace.adapterConfigs.find(
			(c) => c.adapterId === SYSTEM_PATH_ADAPTER_ID,
		);
		if (!config || !('path' in config)) return null;
		return config.path || null;
	});

	/** Download is offered on desktop (native shell or desktop browser). */
	readonly canDownload = computed(() => this.platformService.isDesktop());

	/**
	 * Path actions need a native desktop shell *and* a real on-disk root.
	 *
	 * `isTauriRuntime()` rather than `PlatformService.isDesktopTauri()`: the
	 * backend only reports windows/linux/android, so macOS (where these actions
	 * work fine) would otherwise be excluded. Android shares the same `tauri-fs`
	 * adapter id but its root is an opaque content:// URI, hence the exclusion.
	 */
	readonly canUseSystemPath = computed(
		() =>
			isTauriRuntime() &&
			!isAndroidRuntime() &&
			this.localRoot() !== null,
	);

	/** OS-appropriate label for the "reveal" action. */
	readonly revealLabel = computed(() =>
		this.platformService.platform() === PLATFORM.WINDOWS
			? 'Show in Explorer'
			: 'Reveal in file manager',
	);

	/** Absolute system path for `entry`, or null when none is available. */
	systemPath(entry: SystemPathEntry): string | null {
		const root = this.localRoot();
		if (!root || !this.canUseSystemPath()) return null;
		return resolveSystemPath(
			root,
			entry.path,
			this.platformService.platform(),
		);
	}

	/** Save the entry's markdown (frontmatter included) as a `.md` file. */
	async downloadMarkdown(entry: MarkdownDownloadEntry): Promise<boolean> {
		const markdown = entry.content;
		// A missing body would silently write an empty note — refuse instead.
		if (markdown === undefined) {
			throw new Error('This note has not been loaded yet.');
		}

		const fileName = markdownFileName(entry.name);

		// Desktop Tauri (Windows/macOS/Linux): native "Save as" dialog.
		if (isTauriRuntime()) {
			const target = await save({
				title: 'Download note',
				defaultPath: fileName,
				filters: [{ name: 'Markdown', extensions: ['md'] }],
			});
			if (!target) return false;
			await writeTextFile(target, markdown);
			return true;
		}

		this.#downloadInBrowser(markdown, fileName);
		return true;
	}

	/** Copy the entry's absolute path to the system clipboard. */
	async copySystemPath(entry: SystemPathEntry): Promise<boolean> {
		const path = this.systemPath(entry);
		if (!path) return false;
		await this.#writeClipboard(path);
		return true;
	}

	/** Reveal the entry in the OS file manager (selects it in its folder). */
	async revealInFileManager(entry: SystemPathEntry): Promise<boolean> {
		const path = this.systemPath(entry);
		if (!path) return false;
		await revealItemInDir(path);
		return true;
	}

	/** Browser fallback for desktop-web builds. */
	#downloadInBrowser(markdown: string, fileName: string): void {
		const blob = new Blob([markdown], {
			type: 'text/markdown;charset=utf-8',
		});
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = fileName;
		document.body.appendChild(anchor);
		anchor.click();
		anchor.remove();
		setTimeout(() => {
			URL.revokeObjectURL(url);
		}, 0);
	}

	/**
	 * Clipboard write with a selection fallback for webviews where the async
	 * Clipboard API is unavailable or denied.
	 */
	async #writeClipboard(text: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			const textarea = document.createElement('textarea');
			textarea.value = text;
			textarea.style.position = 'fixed';
			textarea.style.opacity = '0';
			document.body.appendChild(textarea);
			textarea.select();
			// eslint-disable-next-line @typescript-eslint/no-deprecated -- legacy fallback for webviews without the Clipboard API
			const copied = document.execCommand('copy');
			textarea.remove();
			if (!copied) {
				throw new Error('Clipboard write was rejected');
			}
		}
	}
}
