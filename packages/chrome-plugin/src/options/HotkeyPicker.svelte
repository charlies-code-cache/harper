<script lang="ts">
import { Button } from 'components';
import { hotkeyKeyName, hotkeyModifiers, modifierLabel } from 'lint-framework';
import type { Hotkey, Modifier } from '../protocol';

/** Pick a key combination for one command, or clear it (commands start unassigned, as in Obsidian). */
let {
	value,
	label,
	labelledby,
	onchange,
}: {
	value: Hotkey | undefined;
	label: string;
	labelledby: string;
	onchange: (hotkey: Hotkey | undefined) => void;
} = $props();

let capturing = $state(false);
let stop: (() => void) | null = null;

function format(hotkey: Hotkey | undefined): string {
	if (!hotkey) return 'Unassigned';
	return [...hotkey.modifiers.map(modifierLabel), hotkey.key].join(' + ');
}

function cancel() {
	stop?.();
	stop = null;
	capturing = false;
}

function start() {
	capturing = true;
	const handle = (event: KeyboardEvent) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			cancel();
			return;
		}
		if (event.key === 'Tab' && !event.ctrlKey && !event.altKey) {
			cancel();
			return;
		}
		event.preventDefault();
		if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return;
		const modifiers: Modifier[] = hotkeyModifiers(event);
		// A bare key would fire while typing.
		if (modifiers.length === 0) return;
		const name = hotkeyKeyName(event);
		onchange({ modifiers, key: name.length === 1 ? name.toUpperCase() : event.key });
		cancel();
	};
	window.addEventListener('keydown', handle);
	stop = () => window.removeEventListener('keydown', handle);
}
</script>

<div class="flex h-9 w-56 shrink-0 items-center justify-between gap-2">
  <!-- Like Obsidian's hotkey chip: the remove "x" sits inside the chip, so an assigned row keeps the same width. -->
  <div class="flex h-full min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-gray-200 bg-gray-100 px-2 dark:border-slate-700 dark:bg-slate-800">
    <kbd aria-labelledby={labelledby} class="min-w-0 truncate whitespace-nowrap font-mono text-xs font-semibold text-gray-800 dark:text-slate-100">
      {capturing ? 'Listening...' : format(value)}
    </kbd>
    {#if value && !capturing}
      <button
        type="button"
        class="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-gray-500 hover:bg-gray-200 hover:text-gray-900 outline-none focus-visible:ring-2 focus-visible:ring-primary dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-100"
        aria-label={`Clear the ${label} hotkey`}
        title="Delete hotkey"
        onclick={() => onchange(undefined)}
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
      </button>
    {/if}
  </div>
  <Button
    size="sm"
    class="h-full shrink-0 cursor-pointer text-xs font-semibold bg-primary! text-black! hover:bg-primary/85! outline-none! focus:outline-none! focus:ring-0! focus-visible:ring-2! focus-visible:ring-primary!"
    aria-label={capturing ? `Cancel changing the ${label} hotkey` : `Set the ${label} hotkey, currently ${format(value)}`}
    on:click={capturing ? cancel : start}
  >
    {capturing ? 'Cancel' : 'Set'}
  </Button>
</div>
