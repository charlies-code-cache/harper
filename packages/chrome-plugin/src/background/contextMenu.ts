import { type AiSettings, type Tone, withAiDefaults } from '@hp-ai/settings';
import type { AiCommand } from 'lint-framework';
import { AI_SETTINGS_KEY, type AiResponse } from '../ai/protocol';

/** The tones in the Obsidian plugin's editor menu. */
const MENU_TONES: Tone[] = ['formal', 'casual', 'confident', 'friendly'];

type MenuEntry = { id: AiCommand; title: string; icon: string };

/** The Obsidian plugin's `editor-menu` items for these settings. */
function menuEntries(settings: AiSettings): MenuEntry[] {
	if (!settings.enabled) return [];
	const tones = settings.toneRewrites ? MENU_TONES : [];
	return [
		{ id: 'aiRewrite', title: 'Rewrite with AI', icon: 'menu-sparkles.svg' },
		...tones.map(
			(tone): MenuEntry => ({
				id: `aiTone:${tone}`,
				title: `Make it more ${tone}`,
				icon: 'menu-wand.svg',
			}),
		),
	];
}

/** Only Firefox can show icons in the menu; Chrome rejects the property. */
const firefox = chrome.runtime.getURL('').startsWith('moz-extension:');

async function rebuildMenu() {
	const stored = await chrome.storage.local.get(AI_SETTINGS_KEY);
	const entries = menuEntries(withAiDefaults(stored[AI_SETTINGS_KEY]));
	await chrome.contextMenus.removeAll();
	for (const { id, title, icon } of entries) {
		const icons = firefox ? { icons: { '16': icon } } : {};
		chrome.contextMenus.create({ id, title, contexts: ['editable'], ...icons }, () => {
			if (chrome.runtime.lastError) {
				console.error('Harper Plus: could not add a menu item', chrome.runtime.lastError);
			}
		});
	}
}

/** One rebuild at a time, so two settings changes cannot add the same item twice. */
let rebuilding: Promise<void> = Promise.resolve();
function queueRebuild() {
	rebuilding = rebuilding
		.then(rebuildMenu)
		.catch((e) => console.error('Harper Plus: could not build the right-click menu', e));
}

/** Adds the AI rewrite commands to the right-click menu of text fields, and keeps them in step
 * with the AI settings. */
export function setupContextMenu() {
	queueRebuild();
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === 'local' && AI_SETTINGS_KEY in changes) queueRebuild();
	});
	chrome.contextMenus.onClicked.addListener((info, tab) => {
		if (tab?.id == null) return;
		const msg: AiResponse = { kind: 'aiCommand', command: info.menuItemId as AiCommand };
		chrome.tabs.sendMessage(tab.id, msg, { frameId: info.frameId ?? 0 }).catch(() => {});
	});
}
