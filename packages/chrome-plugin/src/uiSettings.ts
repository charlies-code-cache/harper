import type { CommandHotkeys } from 'lint-framework';

/**
 * Display settings that only the content script reads, stored directly in `chrome.storage.local`
 * so open pages can follow changes without a reload. They mirror the Obsidian plugin's settings.
 */
export type UiSettings = {
	/** Obsidian's "Activate Harper": when off, nothing is linted on any site. */
	lintEnabled: boolean;
	/** Obsidian's "Use Web-Style Lints": a straight underline with a tinted background. */
	useWebStyleLints: boolean;
	/** Show the floating button that opens the error panel. */
	showErrorPanel: boolean;
	/** Obsidian's "Mask": text matching this regular expression is not checked. */
	regexMask: string;
	/** Hotkeys for the Obsidian-style commands. */
	commandHotkeys: CommandHotkeys;
};

export const UI_SETTINGS_DEFAULTS: UiSettings = {
	lintEnabled: true,
	useWebStyleLints: false,
	showErrorPanel: true,
	regexMask: '',
	commandHotkeys: {},
};

export async function getUiSettings(): Promise<UiSettings> {
	return (await chrome.storage.local.get(UI_SETTINGS_DEFAULTS)) as UiSettings;
}

export async function setUiSetting<K extends keyof UiSettings>(
	key: K,
	value: UiSettings[K],
): Promise<void> {
	await chrome.storage.local.set({ [key]: value });
}

/** Call `listener` whenever one of the given storage keys changes. */
export function onStorageKeysChanged(keys: string[], listener: () => void): void {
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === 'local' && keys.some((key) => key in changes)) listener();
	});
}
