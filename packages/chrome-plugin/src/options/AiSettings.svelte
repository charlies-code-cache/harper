<script lang="ts">
import { type AiSettings, withAiDefaults } from '@hp-ai/settings';
import { Card } from 'components';
import { onMount } from 'svelte';
import { AI_SETTINGS_KEY, type AiResponse } from '../ai/protocol';

let s: AiSettings = withAiDefaults(null);
let loaded = false;
let models: { id: string; label: string }[] = [];
let modelError = '';
let testMessage = '';
let testOk = false;

onMount(() => {
	void (async () => {
		const stored = await chrome.storage.local.get(AI_SETTINGS_KEY);
		s = withAiDefaults(stored[AI_SETTINGS_KEY]);
		loaded = true;
		await loadModels();
	})();
	// Harper Desktop sync can rewrite these settings while this page is open.
	const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
		if (area === 'local' && AI_SETTINGS_KEY in changes) {
			s = withAiDefaults(changes[AI_SETTINGS_KEY].newValue);
		}
	};
	chrome.storage.onChanged.addListener(listener);
	return () => chrome.storage.onChanged.removeListener(listener);
});

async function save(patch: Partial<AiSettings>) {
	s = withAiDefaults({ ...s, ...patch });
	await chrome.storage.local.set({ [AI_SETTINGS_KEY]: s });
}

async function loadModels() {
	modelError = '';
	const r: AiResponse = await chrome.runtime.sendMessage(
		s.provider === 'openrouter' ? { kind: 'aiListOpenRouterModels' } : { kind: 'aiListModels' },
	);
	if (r?.kind === 'aiModels') {
		models = r.models;
		modelError = r.error ?? '';
	}
}

async function test() {
	testMessage = 'Checking…';
	const r: AiResponse = await chrome.runtime.sendMessage({ kind: 'aiTest' });
	testOk = r?.kind === 'aiTest' && r.ok;
	testMessage = r?.kind === 'aiTest' ? r.message : 'No answer from the background page.';
}

async function clearIgnored() {
	await chrome.runtime.sendMessage({ kind: 'aiClearIgnored' });
	s = withAiDefaults({ ...s, ignored: [] });
}

const row = 'flex items-center justify-between gap-4 py-3';
const label = 'text-sm font-semibold';
const desc = 'text-xs text-gray-600 dark:text-[#d1d5db]!';
const field =
	'h-9 w-52 shrink-0 rounded-lg border border-gray-200 bg-white px-2 text-sm text-gray-900 dark:text-white! dark:border-slate-700! dark:bg-slate-900!';
const toggle = 'h-5 w-5 shrink-0 cursor-pointer accent-[#4a6ee0]';
</script>

<Card class="space-y-4 p-6">
  <div class="flex items-baseline justify-between gap-3">
    <h2 class="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-[#d1d5db]!">Harper Plus AI</h2>
    <button type="button" class="text-xs font-semibold text-[#4a6ee0] hover:underline" on:click={test}>Test connection</button>
  </div>
  {#if testMessage}
    <p class="text-xs {testOk ? 'text-green-700 dark:text-green-400!' : 'text-red-700 dark:text-red-400!'}">{testMessage}</p>
  {/if}

  {#if loaded}
    <div class="divide-y divide-gray-100 dark:divide-slate-800/60!">
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Enable AI features</span><span class={desc}>Master switch for rewrites and AI checks.</span></div>
        <input type="checkbox" class={toggle} checked={s.enabled} on:change={(e) => save({ enabled: e.currentTarget.checked })} />
      </label>

      <label class={row}>
        <div class="flex flex-col"><span class={label}>Provider</span><span class={desc}>Local Ollama, or hosted models through OpenRouter.</span></div>
        <select class={field} value={s.provider} on:change={async (e) => { await save({ provider: e.currentTarget.value as AiSettings['provider'] }); await loadModels(); }}>
          <option value="ollama">Ollama (local)</option>
          <option value="openrouter">OpenRouter</option>
        </select>
      </label>

      {#if s.provider === 'ollama'}
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Ollama URL</span><span class={desc}>Must be on localhost or 127.0.0.1.</span></div>
          <input class={field} value={s.ollamaUrl} on:change={async (e) => { await save({ ollamaUrl: e.currentTarget.value }); await loadModels(); }} />
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Model</span><span class={desc}>{modelError || 'Installed Ollama models.'}</span></div>
          <select class={field} value={s.model} on:change={(e) => save({ model: e.currentTarget.value })}>
            {#if !models.some((m) => m.id === s.model)}<option value={s.model}>{s.model}</option>{/if}
            {#each models as m}<option value={m.id}>{m.label}</option>{/each}
          </select>
        </label>
      {:else}
        <label class={row}>
          <div class="flex flex-col"><span class={label}>OpenRouter API key</span><span class={desc}>Stored only in this browser profile.</span></div>
          <input type="password" class={field} value={s.openrouterApiKey} on:change={(e) => save({ openrouterApiKey: e.currentTarget.value })} />
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>OpenRouter model</span><span class={desc}>{modelError || 'Structured-output models (ZDR only when ZDR is on).'}</span></div>
          <select class={field} value={s.openrouterModel} on:change={(e) => save({ openrouterModel: e.currentTarget.value })}>
            {#if !models.some((m) => m.id === s.openrouterModel)}<option value={s.openrouterModel}>{s.openrouterModel}</option>{/if}
            {#each models as m}<option value={m.id}>{m.label}</option>{/each}
          </select>
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Zero data retention only</span></div>
          <input type="checkbox" class={toggle} checked={s.openrouterZdr} on:change={async (e) => { await save({ openrouterZdr: e.currentTarget.checked }); await loadModels(); }} />
        </label>
      {/if}

      <label class={row}>
        <div class="flex flex-col"><span class={label}>Rewrites on Harper suggestions</span><span class={desc}>Adds AI sentence rewrites to Harper's popups.</span></div>
        <input type="checkbox" class={toggle} checked={s.rewrites} on:change={(e) => save({ rewrites: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Which suggestions get rewrites</span></div>
        <select class={field} value={s.rewriteScope} on:change={(e) => save({ rewriteScope: e.currentTarget.value as AiSettings['rewriteScope'] })}>
          <option value="sentence">Style and clarity lints</option>
          <option value="all">All except spelling</option>
        </select>
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>When to write rewrites</span><span class={desc}>Ahead of time is faster to open but uses the model more.</span></div>
        <select class={field} value={s.timing} on:change={(e) => save({ timing: e.currentTarget.value as AiSettings['timing'] })}>
          <option value="hover">When a popup opens</option>
          <option value="prefetch">Ahead of time</option>
        </select>
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Clarity and conciseness checks</span><span class={desc}>Underlines wordy or unclear passages.</span></div>
        <input type="checkbox" class={toggle} checked={s.clarity} on:change={(e) => save({ clarity: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Word choice and fluency checks</span><span class={desc}>Underlines weak words and awkward phrasing.</span></div>
        <input type="checkbox" class={toggle} checked={s.wordChoice} on:change={(e) => save({ wordChoice: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Rewrites per suggestion</span></div>
        <select class={field} value={String(s.rewriteCount)} on:change={(e) => save({ rewriteCount: Number(e.currentTarget.value) })}>
          <option value="1">1</option><option value="2">2</option><option value="3">3</option>
        </select>
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Pause background AI on battery</span><span class={desc}>Skips paragraph scans and prefetching when unplugged (where the browser reports it).</span></div>
        <input type="checkbox" class={toggle} checked={s.pauseOnBattery} on:change={(e) => save({ pauseOnBattery: e.currentTarget.checked })} />
      </label>
      <div class="flex flex-col gap-2 py-3">
        <div class="flex flex-col"><span class={label}>Style note</span><span class={desc}>Extra instruction added to every prompt, e.g. "Keep a casual voice".</span></div>
        <textarea class="min-h-16 w-full rounded-lg border border-gray-200 bg-white p-2 text-sm text-gray-900 dark:text-white! dark:border-slate-700! dark:bg-slate-900!" value={s.styleNote} on:change={(e) => save({ styleNote: e.currentTarget.value })}></textarea>
      </div>
      <div class={row}>
        <div class="flex flex-col"><span class={label}>Dismissed AI suggestions</span><span class={desc}>{s.ignored.length} dismissed.</span></div>
        <button type="button" class="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold dark:border-slate-700!" disabled={s.ignored.length === 0} on:click={clearIgnored}>Clear</button>
      </div>
    </div>
  {/if}
</Card>
