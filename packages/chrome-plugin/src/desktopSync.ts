/**
 * Harper Plus: settings sync with Harper Desktop, which answers on localhost
 * (`harper-desktop/src-tauri/src/browser_sync.rs`). The background page does the syncing;
 * the options page only reads the status and the on/off switch from storage.
 */

export const DESKTOP_SYNC_URL = 'http://127.0.0.1:47321/harper-plus/sync';

/** chrome.storage.local key: `{ enabled: boolean }`. Missing means on. */
export const DESKTOP_SYNC_KEY = 'desktopSync';

/** chrome.storage.local key holding the last {@link DesktopSyncStatus}. */
export const DESKTOP_SYNC_STATUS_KEY = 'desktopSyncStatus';

export type DesktopSyncStatus = {
	/** When Harper Desktop last answered. */
	lastSyncMs: number | null;
	/** "merged", "from_browser", "to_browser", or "in_sync", from Harper Desktop's point of view. */
	action: string | null;
	error: string | null;
};

/** Values equal as JSON, with numbers compared loosely (Harper Desktop stores f32s). */
export function sameJson(a: unknown, b: unknown): boolean {
	if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-6;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
	}
	if (a && b && typeof a === 'object' && typeof b === 'object') {
		const ka = Object.keys(a);
		const kb = Object.keys(b);
		return (
			ka.length === kb.length &&
			ka.every((k) =>
				sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
			)
		);
	}
	return a === b || (a == null && b == null);
}
