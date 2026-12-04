<script lang="ts">
import { Checkbox, CheckIcon, SettingRow } from 'components';
import { onMount } from 'svelte';
import { type BrowserSyncState, Client } from '$lib/client';

let state: BrowserSyncState | null = null;
let isSaving = false;
let loadError = '';

const ACTION_TEXT: Record<string, string> = {
	merged: 'Merged settings from both apps',
	from_browser: 'Pulled changes from the browser',
	to_browser: 'Pushed changes to the browser',
	in_sync: 'Settings match',
};

onMount(() => {
	void load();
	const timer = setInterval(() => void load(), 3000);
	return () => clearInterval(timer);
});

async function load() {
	if (isSaving) return;
	try {
		state = await Client.getBrowserSync();
		loadError = '';
	} catch (error) {
		loadError = `Unable to load browser sync: ${error}`;
	}
}

async function toggle() {
	if (state == null) return;
	isSaving = true;
	try {
		await Client.setBrowserSync(!state.enabled);
		state = await Client.getBrowserSync();
		loadError = '';
	} catch (error) {
		loadError = `Unable to save browser sync: ${error}`;
	} finally {
		isSaving = false;
	}
}

function statusLine(s: BrowserSyncState): string {
	if (s.status.error) return s.status.error;
	if (!s.enabled) return '';
	if (s.status.last_action == null) return 'Waiting for the browser extension to connect...';
	const when =
		s.status.last_sync_ms != null
			? new Date(s.status.last_sync_ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
			: '';
	const client = s.status.client ? ` (${s.status.client})` : '';
	return `${ACTION_TEXT[s.status.last_action] ?? s.status.last_action}${client}${when ? `, last checked ${when}` : ''}.`;
}
</script>

<div class="stanza">
  <div class="eyebrow">Browser extension</div>
  <p class="section-copy">
    The Harper Plus extension for Firefox and Zen asks Harper Desktop for its settings every few
    seconds while you write, and sends back changes you make in the browser. Dialect, rules,
    dictionary, ignored suggestions, and AI settings are shared, so with Obsidian sync on as well
    all three stay identical. Harper Desktop wins if both changed the same setting.
  </p>
  <div class="rows">
    <SettingRow top>
      <strong>Share settings with the browser extension</strong>
      <p>Only the extension can connect (localhost port {state?.port ?? 47321}).</p>
      <Checkbox
        slot="control"
        appearance="settings"
        checked={state?.enabled ?? false}
        disabled={state == null || isSaving}
        on:click={toggle}
      >
        {#if state?.enabled}<CheckIcon className="control-icon" />{/if}
      </Checkbox>
    </SettingRow>
  </div>
  {#if loadError}
    <p class="result-summary">{loadError}</p>
  {:else if state && statusLine(state)}
    <p class="result-summary">{statusLine(state)}</p>
  {/if}
</div>
