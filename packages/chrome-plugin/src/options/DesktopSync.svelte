<script lang="ts">
import { Card } from 'components';
import { onMount } from 'svelte';
import { DESKTOP_SYNC_KEY, DESKTOP_SYNC_STATUS_KEY, type DesktopSyncStatus } from '../desktopSync';

let enabled = true;
let status: DesktopSyncStatus | null = null;

const ACTION_TEXT: Record<string, string> = {
	merged: 'Merged settings from both apps',
	from_browser: 'Sent changes to Harper Desktop',
	to_browser: 'Pulled changes from Harper Desktop',
	in_sync: 'Settings match Harper Desktop',
};

onMount(() => {
	void chrome.storage.local.get([DESKTOP_SYNC_KEY, DESKTOP_SYNC_STATUS_KEY]).then((stored) => {
		enabled = stored[DESKTOP_SYNC_KEY]?.enabled !== false;
		status = stored[DESKTOP_SYNC_STATUS_KEY] ?? null;
	});
	const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
		if (area !== 'local') return;
		if (DESKTOP_SYNC_STATUS_KEY in changes)
			status = changes[DESKTOP_SYNC_STATUS_KEY].newValue ?? null;
		if (DESKTOP_SYNC_KEY in changes)
			enabled = changes[DESKTOP_SYNC_KEY].newValue?.enabled !== false;
	};
	chrome.storage.onChanged.addListener(listener);
	return () => chrome.storage.onChanged.removeListener(listener);
});

async function toggle() {
	enabled = !enabled;
	await chrome.storage.local.set({ [DESKTOP_SYNC_KEY]: { enabled } });
}

function statusLine(s: DesktopSyncStatus | null): string {
	if (!enabled) return '';
	if (s?.error) return s.error;
	if (!s?.action) return 'Waiting for Harper Desktop…';
	const when = s.lastSyncMs
		? new Date(s.lastSyncMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
		: '';
	return `${ACTION_TEXT[s.action] ?? s.action}${when ? `, last checked ${when}` : ''}.`;
}
</script>

<Card class="space-y-3 p-6">
  <h2 class="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-[#d1d5db]!">Harper Desktop</h2>
  <div class="flex items-center justify-between gap-4">
    <div class="flex flex-col">
      <h3 class="text-sm font-semibold">Use Harper Desktop's settings</h3>
      <p class="text-xs text-gray-600 dark:text-[#d1d5db]!">
        Dialect, rules, dictionary, ignored suggestions, and AI settings come from Harper Desktop
        (and through it, Obsidian). Changes made here are sent back. Harper Desktop wins if both
        changed the same setting.
      </p>
    </div>
    <input
      type="checkbox"
      class="h-5 w-5 shrink-0 cursor-pointer accent-[#4a6ee0]"
      checked={enabled}
      on:change={toggle}
      aria-label="Use Harper Desktop's settings"
    />
  </div>
  {#if statusLine(status)}
    <p class="text-xs {status?.error ? 'text-red-600 dark:text-red-400!' : 'text-gray-600 dark:text-[#d1d5db]!'}">{statusLine(status)}</p>
  {/if}
</Card>
