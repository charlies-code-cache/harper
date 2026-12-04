<script lang="ts">
import { Checkbox, CheckIcon, Select, SettingRow } from 'components';
import { onMount } from 'svelte';
import { Client, type ObsidianSyncState, type ObsidianVault } from '$lib/client';

let state: ObsidianSyncState | null = null;
let vaults: ObsidianVault[] = [];
let selectedPath = '';
let isSaving = false;
let loadError = '';

const ACTION_TEXT: Record<string, string> = {
	merged: 'Merged settings from both apps',
	from_obsidian: 'Pulled changes from Obsidian',
	to_obsidian: 'Pushed changes to Obsidian',
	in_sync: 'Settings match',
};

onMount(() => {
	void load();
	// The sync loop runs in the background; poll so the status line stays current.
	const timer = setInterval(() => void refreshStatus(), 3000);
	window.addEventListener('focus', load);
	return () => {
		clearInterval(timer);
		window.removeEventListener('focus', load);
	};
});

async function load() {
	try {
		[state, vaults] = await Promise.all([Client.getObsidianSync(), Client.detectObsidianVaults()]);
		selectedPath = state.data_path ?? vaults.find((v) => v.has_plugin_data)?.data_path ?? '';
		loadError = '';
	} catch (error) {
		loadError = `Unable to load Obsidian sync: ${error}`;
	}
}

async function refreshStatus() {
	if (isSaving || state == null) return;
	try {
		state = await Client.getObsidianSync();
	} catch {
		// Keep the last known status.
	}
}

async function save(enabled: boolean, dataPath: string) {
	isSaving = true;
	try {
		await Client.setObsidianSync(enabled, dataPath || null);
		state = await Client.getObsidianSync();
		loadError = '';
	} catch (error) {
		loadError = `Unable to save Obsidian sync: ${error}`;
	} finally {
		isSaving = false;
	}
}

function statusLine(s: ObsidianSyncState): string {
	if (s.status.error) return s.status.error;
	if (!s.enabled) return '';
	if (s.status.last_action == null) return 'Waiting for the first sync...';
	const when =
		s.status.last_sync_ms != null
			? new Date(s.status.last_sync_ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
			: '';
	return `${ACTION_TEXT[s.status.last_action] ?? s.status.last_action}${when ? ` at ${when}` : ''}.`;
}
</script>

<div class="stanza">
  <div class="eyebrow">Obsidian</div>
  <p class="section-copy">
    Keep Harper's dialect, rules, dictionary, ignored suggestions, and AI settings identical to the
    Harper Plus plugin in an Obsidian vault. A change in either app shows up in the other within a
    few seconds. When you turn this on, both dictionaries and ignore lists are combined, and rule
    changes from both apps are kept (Obsidian wins if they disagree).
  </p>
  <div class="rows">
    <SettingRow top>
      <strong>Sync settings with Obsidian</strong>
      <p>Integrations and the debounce delay stay specific to Harper Desktop.</p>
      <Checkbox
        slot="control"
        appearance="settings"
        checked={state?.enabled ?? false}
        disabled={state == null || isSaving || (!state.enabled && !selectedPath)}
        on:click={() => state && save(!state.enabled, selectedPath)}
      >
        {#if state?.enabled}<CheckIcon className="control-icon" />{/if}
      </Checkbox>
    </SettingRow>
  </div>
  <div class="inline-row">
    <label for="obsidian-vault">Vault:</label>
    <Select
      unstyled
      id="obsidian-vault"
      class="select wide"
      disabled={state == null || isSaving || vaults.length === 0}
      bind:value={selectedPath}
      on:change={() => state?.enabled && save(true, selectedPath)}
    >
      {#if vaults.length === 0}
        <option value="">No Obsidian vaults found</option>
      {/if}
      {#each vaults as vault}
        <option value={vault.data_path}>
          {vault.name}{vault.has_plugin_data ? '' : ' (Harper Plus not set up)'}
        </option>
      {/each}
    </Select>
  </div>
  {#if loadError}
    <p class="result-summary">{loadError}</p>
  {:else if state && statusLine(state)}
    <p class="result-summary">{statusLine(state)}</p>
  {/if}
</div>
