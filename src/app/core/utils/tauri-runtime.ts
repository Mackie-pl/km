/**
 * Detect whether the app is running inside a Tauri runtime.
 *
 * Tauri injects `__TAURI_INTERNALS__` onto `window`. Adapters that depend on
 * Tauri-only capabilities (native FS, the Rust-backed HTTP client that the git
 * adapter uses to bypass CORS) gate their availability on this.
 */
export function isTauriRuntime(): boolean {
	return (
		typeof window !== 'undefined' &&
		'__TAURI_INTERNALS__' in window &&
		(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ != null
	);
}

/**
 * True when running inside the Tauri **Android** runtime (as opposed to a desktop
 * Tauri build). Used to pick the deep-link OAuth driver over the loopback one.
 */
export function isAndroidRuntime(): boolean {
	return (
		isTauriRuntime() &&
		typeof navigator !== 'undefined' &&
		/android/i.test(navigator.userAgent)
	);
}

/**
 * True when running inside a Tauri desktop build on Windows.
 *
 * The updater behaves differently there: the NSIS installer takes over and
 * quits the app itself (and relaunches it), so the frontend must NOT call
 * `relaunch()` afterwards. Everywhere else the app has to restart itself.
 */
export function isWindowsRuntime(): boolean {
	return (
		isTauriRuntime() &&
		typeof navigator !== 'undefined' &&
		/windows/i.test(navigator.userAgent)
	);
}
