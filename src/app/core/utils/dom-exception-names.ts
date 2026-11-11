/**
 * `DOMException.name` values the app discriminates on.
 *
 * Errors are identified by name, never by message text — messages are
 * browser-localized and change between versions.
 */
export const DOM_EXCEPTION_NAMES = {
	ABORT_ERROR: 'AbortError',
	NOT_ALLOWED_ERROR: 'NotAllowedError',
	NOT_FOUND_ERROR: 'NotFoundError',
	SECURITY_ERROR: 'SecurityError',
} as const;
