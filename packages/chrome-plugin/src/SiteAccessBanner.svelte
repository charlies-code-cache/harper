<script lang="ts">
import { onMount } from 'svelte';

/**
 * Harper Plus: Firefox treats MV3 host permissions as optional, and a sideloaded add-on starts
 * with none. Without them Harper cannot check pages, reach Ollama, or reach Harper Desktop.
 */
export let compact = false;

const ORIGINS = ['<all_urls>'];
let missing = false;
let error = '';

onMount(() => {
	void check();
	// Lives as long as the page, so the listeners are never removed.
	chrome.permissions?.onAdded?.addListener(() => void check());
	chrome.permissions?.onRemoved?.addListener(() => void check());
	window.addEventListener('focus', () => void check());
});

async function check() {
	try {
		missing = !(await chrome.permissions.contains({ origins: ORIGINS }));
	} catch {
		missing = false;
	}
}

function allow() {
	// Must be called straight from the click, before any await, or Firefox refuses it.
	chrome.permissions
		.request({ origins: ORIGINS })
		.then((granted) => {
			error = granted ? '' : 'Access was not granted.';
			return check();
		})
		.catch((e) => {
			error = String(e?.message ?? e);
		});
}
</script>

{#if missing}
  <div
    role="alert"
    class="flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-500/40! dark:bg-amber-950/60! dark:text-amber-100! {compact ? 'p-2.5 text-xs' : 'p-4 text-sm'}"
  >
    <div class="flex flex-col gap-0.5">
      <strong>Harper Plus needs access to websites</strong>
      {#if !compact}
        <span>
          Without it, Harper cannot check what you type, reach Ollama, or load settings from Harper
          Desktop. Your browser will ask you to confirm.
        </span>
      {/if}
      {#if error}<span class="text-red-700 dark:text-red-300!">{error}</span>{/if}
    </div>
    <button
      type="button"
      class="shrink-0 cursor-pointer rounded-md bg-primary px-3 py-1.5 font-semibold text-black hover:bg-primary/85"
      on:click={allow}
    >
      Allow access
    </button>
  </div>
{/if}
