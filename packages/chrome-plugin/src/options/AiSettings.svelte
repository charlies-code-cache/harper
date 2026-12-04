<script lang="ts">
// Mirrors harper+ Obsidian's "Harper Plus AI" settings (obsidian-plugin/src/ai/AiSettingsSection.ts):
// same rows, order, labels and descriptions. Tone detection is left out: Obsidian shows the tone
// in its status bar, which the browser has no equivalent of.
import { parseExtraJson } from '@hp-ai/openrouter';
import { type AiSettings, withAiDefaults } from '@hp-ai/settings';
import { Card } from 'components';
import { onMount } from 'svelte';
import { AI_SETTINGS_KEY, type AiResponse } from '../ai/protocol';

let s: AiSettings = withAiDefaults(null);
let loaded = false;
let models: { id: string; label: string }[] = [];
let modelStatus = '';
let testMessage = '';
let testOk = false;
let extraJsonError = '';
let spend = 0;

onMount(() => {
	void (async () => {
		const stored = await chrome.storage.local.get(AI_SETTINGS_KEY);
		s = withAiDefaults(stored[AI_SETTINGS_KEY]);
		loaded = true;
		await loadModels();
		const r: AiResponse = await chrome.runtime.sendMessage({ kind: 'aiSpend' });
		if (r?.kind === 'aiSpend') spend = r.usd;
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
	if (s.provider === 'ollama') modelStatus = 'Checking Ollama...';
	const r: AiResponse = await chrome.runtime.sendMessage(
		s.provider === 'openrouter'
			? { kind: 'aiListOpenRouterModels' }
			: { kind: 'aiListModels', url: s.ollamaUrl },
	);
	if (r?.kind !== 'aiModels') return;
	models = r.models;
	if (s.provider === 'openrouter') {
		modelStatus = r.error ? `Could not load the model list: ${r.error}` : '';
	} else if (r.error) {
		modelStatus = `Could not reach Ollama at ${s.ollamaUrl}: ${r.error}`;
	} else {
		modelStatus =
			models.length > 0
				? `Connected to Ollama. ${models.length} model${models.length === 1 ? '' : 's'} installed.`
				: 'Connected, but no models are installed. Run "ollama pull gemma3:12b".';
	}
}

$: openRouterModelDesc =
	modelStatus ||
	(models.find((m) => m.id === s.openrouterModel)?.label ??
		'Any OpenRouter model slug. The list shows models with structured output (and a ZDR endpoint when ZDR is on).');

async function test() {
	testOk = false;
	testMessage = 'Harper Plus: asking the model for a test rewrite...';
	const r: AiResponse = await chrome.runtime.sendMessage({ kind: 'aiTest' });
	testOk = r?.kind === 'aiTest' && r.ok;
	testMessage = r?.kind === 'aiTest' ? r.message : 'No answer from the background page.';
	const sp: AiResponse = await chrome.runtime.sendMessage({ kind: 'aiSpend' });
	if (sp?.kind === 'aiSpend') spend = sp.usd;
}

async function saveExtraJson(raw: string) {
	try {
		parseExtraJson(raw);
	} catch (e) {
		extraJsonError = `Harper Plus: ${e instanceof Error ? e.message : e}`;
		return;
	}
	extraJsonError = '';
	await save({ openrouterExtraJson: raw });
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
const area =
	'min-h-16 w-full rounded-lg border border-gray-200 bg-white p-2 text-sm text-gray-900 dark:text-white! dark:border-slate-700! dark:bg-slate-900!';
const toggle = 'h-5 w-5 shrink-0 cursor-pointer accent-[#4a6ee0]';
const button =
	'shrink-0 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold disabled:opacity-50 dark:border-slate-700!';
const refreshButton =
	'shrink-0 px-1 text-base text-gray-500 hover:text-[#4a6ee0] dark:text-[#d1d5db]!';
const slider = 'w-40 shrink-0 cursor-pointer accent-[#4a6ee0]';
const sliderValue = 'w-12 shrink-0 text-right text-xs tabular-nums';

const slugFields = [
	[
		'Preferred providers',
		'Comma-separated provider slugs to try first (provider.order).',
		'openrouterOrder',
	],
	[
		'Only these providers',
		'Comma-separated allowlist (provider.only). Empty allows all.',
		'openrouterOnly',
	],
	['Never these providers', 'Comma-separated blocklist (provider.ignore).', 'openrouterIgnore'],
] as const;
</script>

<Card class="space-y-4 p-6">
  <div class="flex flex-col gap-1">
    <h2 class="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-[#d1d5db]!">Harper Plus AI</h2>
    <p class={desc}>Writing help from a local Ollama model or a hosted model through OpenRouter: rewrites, clarity, tone, and word choice.</p>
  </div>

  {#if loaded}
    <div class="divide-y divide-gray-100 dark:divide-slate-800/60!">
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Enable AI features</span><span class={desc}>Master switch for everything in this section.</span></div>
        <input type="checkbox" class={toggle} checked={s.enabled} on:change={(e) => save({ enabled: e.currentTarget.checked })} />
      </label>

      <label class={row}>
        <div class="flex flex-col"><span class={label}>Provider</span><span class={desc}>{s.provider === 'openrouter' ? 'OpenRouter: text you check is sent to the chosen model provider.' : 'Ollama: everything stays on this computer.'}</span></div>
        <select class={field} value={s.provider} on:change={async (e) => { await save({ provider: e.currentTarget.value as AiSettings['provider'] }); await loadModels(); }}>
          <option value="ollama">Ollama (local)</option>
          <option value="openrouter">OpenRouter (cloud)</option>
        </select>
      </label>

      {#if s.provider === 'ollama'}
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Ollama URL</span><span class={desc}>Where the local Ollama server listens (localhost or 127.0.0.1 only in the browser).</span></div>
          <input class={field} placeholder="http://localhost:11434" value={s.ollamaUrl} on:change={async (e) => { await save({ ollamaUrl: e.currentTarget.value.trim() || 'http://localhost:11434' }); await loadModels(); }} />
        </label>
        <div class={row}>
          <div class="flex flex-col"><span class={label}>Model</span><span class={desc}>Installed Ollama models. Smaller models answer faster.</span></div>
          <div class="flex items-center gap-1">
            <select class={field} aria-label="Ollama model" value={s.model} on:change={(e) => save({ model: e.currentTarget.value })}>
              {#if s.model !== '' && !models.some((m) => m.id === s.model)}<option value={s.model}>{s.model}</option>{/if}
              {#each models as m}<option value={m.id}>{m.label}</option>{/each}
            </select>
            <button type="button" class={refreshButton} title="Refresh model list" aria-label="Refresh model list" on:click={loadModels}>↻</button>
          </div>
        </div>
        <p class="{desc} pb-2">{modelStatus}</p>
      {:else}
        <label class={row}>
          <div class="flex flex-col"><span class={label}>OpenRouter API key</span><span class={desc}>From openrouter.ai/settings/keys. Stored only in this browser profile.</span></div>
          <input type="password" class={field} placeholder="sk-or-..." value={s.openrouterApiKey} on:change={(e) => save({ openrouterApiKey: e.currentTarget.value.trim() })} />
        </label>
        <div class={row}>
          <div class="flex flex-col"><span class={label}>Model</span><span class={desc}>{openRouterModelDesc}</span></div>
          <div class="flex items-center gap-1">
            <input class={field} list="harper-plus-or-models" aria-label="OpenRouter model" placeholder="anthropic/claude-haiku-5.5" value={s.openrouterModel} on:change={(e) => save({ openrouterModel: e.currentTarget.value.trim() })} />
            <datalist id="harper-plus-or-models">{#each models as m}<option value={m.id}>{m.label}</option>{/each}</datalist>
            <button type="button" class={refreshButton} title="Refresh model list" aria-label="Refresh model list" on:click={loadModels}>↻</button>
          </div>
        </div>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Zero data retention only</span><span class={desc}>Route only to endpoints that do not store prompts (provider.zdr).</span></div>
          <input type="checkbox" class={toggle} checked={s.openrouterZdr} on:change={async (e) => { await save({ openrouterZdr: e.currentTarget.checked }); await loadModels(); }} />
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Deny data collection</span><span class={desc}>Skip providers that may train on or store prompts (provider.data_collection = deny).</span></div>
          <input type="checkbox" class={toggle} checked={s.openrouterDenyDataCollection} on:change={(e) => save({ openrouterDenyDataCollection: e.currentTarget.checked })} />
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Sort providers by</span><span class={desc}>Price picks the cheapest endpoint; throughput or latency favor speed.</span></div>
          <select class={field} value={s.openrouterSort} on:change={(e) => save({ openrouterSort: e.currentTarget.value as AiSettings['openrouterSort'] })}>
            <option value="">OpenRouter default</option>
            <option value="price">Price</option>
            <option value="throughput">Throughput</option>
            <option value="latency">Latency</option>
          </select>
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Reasoning</span><span class={desc}>For thinking models. None is fastest and cheapest; reasoning tokens are billed as output.</span></div>
          <select class={field} value={s.openrouterReasoning} on:change={(e) => save({ openrouterReasoning: e.currentTarget.value as AiSettings['openrouterReasoning'] })}>
            <option value="none">None</option>
            <option value="minimal">Minimal</option>
            <option value="low">Low</option>
            <option value="default">Model default</option>
          </select>
        </label>
        {#each slugFields as [name, text, key]}
          <label class={row}>
            <div class="flex flex-col"><span class={label}>{name}</span><span class={desc}>{text}</span></div>
            <input class={field} placeholder="e.g. google-vertex, amazon-bedrock" value={s[key]} on:change={(e) => save({ [key]: e.currentTarget.value.trim() })} />
          </label>
        {/each}
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Allow fallbacks</span><span class={desc}>If the preferred providers fail, let OpenRouter try others that still match the filters above.</span></div>
          <input type="checkbox" class={toggle} checked={s.openrouterAllowFallbacks} on:change={(e) => save({ openrouterAllowFallbacks: e.currentTarget.checked })} />
        </label>
        <label class={row}>
          <div class="flex flex-col"><span class={label}>Require parameter support</span><span class={desc}>Only use providers that honor every parameter sent, including structured JSON output.</span></div>
          <input type="checkbox" class={toggle} checked={s.openrouterRequireParameters} on:change={(e) => save({ openrouterRequireParameters: e.currentTarget.checked })} />
        </label>
        <div class="flex flex-col gap-2 py-3">
          <div class="flex flex-col"><span class={label}>Extra request JSON</span><span class={desc}>Advanced: merged into every request body, e.g. {'{"provider": {"max_price": {"completion": 1}}}'}.</span></div>
          <textarea class={area} rows="3" aria-label="Extra request JSON" placeholder={'{}'} value={s.openrouterExtraJson} on:change={(e) => saveExtraJson(e.currentTarget.value)}></textarea>
          {#if extraJsonError}<p class="text-xs text-red-700 dark:text-red-400!">{extraJsonError}</p>{/if}
        </div>
        {#if spend > 0}
          <p class="{desc} py-2">OpenRouter spend since the browser started: ${spend.toFixed(4)}</p>
        {/if}
      {/if}

      <div class={row}>
        <div class="flex flex-col"><span class={label}>Test the model</span>
          {#if testMessage}<span class="whitespace-pre-line text-xs {testOk ? 'text-green-700 dark:text-green-400!' : testMessage.startsWith('Harper Plus test failed') ? 'text-red-700 dark:text-red-400!' : desc}">{testMessage}</span>{/if}
        </div>
        <button type="button" class={button} on:click={test}>Test</button>
      </div>

      <label class={row}>
        <div class="flex flex-col"><span class={label}>When to generate rewrites</span><span class={desc}>On hover: only when a popup opens, then cached. Background: for every flag as you write, so popups open instantly but the model works more.</span></div>
        <select class={field} value={s.timing} on:change={(e) => save({ timing: e.currentTarget.value as AiSettings['timing'] })}>
          <option value="hover">On hover</option>
          <option value="prefetch">Background prefetch</option>
        </select>
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Pause background AI on battery</span><span class={desc}>When the laptop is unplugged, skip paragraph scans, rewrite prefetching, and automatic tone checks. Opening a popup or running a command still uses the AI.</span></div>
        <input type="checkbox" class={toggle} checked={s.pauseOnBattery} on:change={(e) => save({ pauseOnBattery: e.currentTarget.checked })} />
      </label>
      <div class={row}>
        <div class="flex flex-col"><span class={label}>Rewrites on Harper suggestions</span><span class={desc}>Show AI rewrites under Harper popups, like Grammarly.</span></div>
        <div class="flex items-center gap-3">
          <input type="checkbox" class={toggle} aria-label="Rewrites on Harper suggestions" checked={s.rewrites} on:change={(e) => save({ rewrites: e.currentTarget.checked })} />
          <select class={field} aria-label="Which suggestions get rewrites" value={s.rewriteScope} on:change={(e) => save({ rewriteScope: e.currentTarget.value as AiSettings['rewriteScope'] })}>
            <option value="sentence">Sentence-level flags only</option>
            <option value="all">All flags except spelling</option>
          </select>
        </div>
      </div>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Clarity and conciseness</span><span class={desc}>Let the AI flag wordy or unclear sentences that Harper misses.</span></div>
        <input type="checkbox" class={toggle} checked={s.clarity} on:change={(e) => save({ clarity: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Word choice and fluency</span><span class={desc}>Let the AI flag weak or imprecise words and awkward phrasing.</span></div>
        <input type="checkbox" class={toggle} checked={s.wordChoice} on:change={(e) => save({ wordChoice: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Tone detection</span><span class={desc}>Show the tone of the text field you are writing in, beside the Harper button.</span></div>
        <input type="checkbox" class={toggle} checked={s.toneDetection} on:change={(e) => save({ toneDetection: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Tone rewrites</span><span class={desc}>Show tone buttons (formal, casual, confident, friendly, concise) in popups and enable the rewrite commands.</span></div>
        <input type="checkbox" class={toggle} checked={s.toneRewrites} on:change={(e) => save({ toneRewrites: e.currentTarget.checked })} />
      </label>
      <label class={row}>
        <span class={label}>Number of rewrites</span>
        <span class="flex items-center gap-2">
          <input type="range" class={slider} min="1" max="3" step="1" value={s.rewriteCount} on:change={(e) => save({ rewriteCount: Number(e.currentTarget.value) })} />
          <span class={sliderValue}>{s.rewriteCount}</span>
        </span>
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Creativity</span><span class={desc}>Model temperature. Lower is more literal, higher is more varied.</span></div>
        <span class="flex items-center gap-2">
          <input type="range" class={slider} min="0" max="1" step="0.1" value={s.temperature} on:change={(e) => save({ temperature: Number(e.currentTarget.value) })} />
          <span class={sliderValue}>{s.temperature}</span>
        </span>
      </label>
      <label class={row}>
        <div class="flex flex-col"><span class={label}>Scan delay</span><span class={desc}>How long (ms) a paragraph must sit unchanged before the AI scans it.</span></div>
        <span class="flex items-center gap-2">
          <input type="range" class={slider} min="500" max="10000" step="250" value={s.scanIdleMs} on:change={(e) => save({ scanIdleMs: Number(e.currentTarget.value) })} />
          <span class={sliderValue}>{s.scanIdleMs}</span>
        </span>
      </label>
      <div class="flex flex-col gap-2 py-3">
        <div class="flex flex-col"><span class={label}>Style note</span><span class={desc}>Optional instruction added to every prompt, for example "Keep my casual voice" or "Academic register".</span></div>
        <textarea class={area} rows="2" aria-label="Style note" value={s.styleNote} on:change={(e) => save({ styleNote: e.currentTarget.value })}></textarea>
      </div>
      <div class={row}>
        <div class="flex flex-col"><span class={label}>Forget ignored AI suggestions</span><span class={desc}>{s.ignored.length} ignored.</span></div>
        <button type="button" class={button} on:click={clearIgnored}>Reset</button>
      </div>
    </div>
  {/if}
</Card>
