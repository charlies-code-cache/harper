<script lang="ts">
import { tick } from 'svelte';

/** The settings page's On/Off switch, as used by the rows above it. */
let {
	value = $bindable(),
	labelledby,
	describedby,
}: { value: boolean; labelledby: string; describedby: string } = $props();

async function onKeydown(event: KeyboardEvent) {
	const previous = ['ArrowLeft', 'ArrowUp'];
	const next = ['ArrowRight', 'ArrowDown'];
	if (!previous.includes(event.key) && !next.includes(event.key)) return;
	event.preventDefault();
	const group = event.currentTarget as HTMLElement;
	value = previous.includes(event.key);
	await tick();
	group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
}
</script>

<div class="h-9 w-48 shrink-0 rounded-lg border border-gray-200 p-1 dark:border-slate-700 dark:bg-slate-900">
  <div class="relative flex h-full w-full" role="radiogroup" aria-labelledby={labelledby} aria-describedby={describedby}>
    <div
      class="absolute inset-y-0 left-0 w-1/2 rounded-md bg-primary transition-transform duration-300 ease-out motion-reduce:transition-none"
      class:translate-x-0={value}
      class:translate-x-full={!value}
    ></div>
    {#each [true, false] as option}
      <button
        type="button"
        role="radio"
        aria-checked={value === option}
        tabindex={value === option ? 0 : -1}
        onkeydown={onKeydown}
        class="relative z-10 flex-1 cursor-pointer rounded-md py-1 text-center text-xs font-semibold transition-colors duration-200 motion-reduce:transition-none {value === option ? 'text-black' : 'text-gray-500 hover:text-gray-900 dark:text-[#d1d5db]! dark:hover:text-white!'}"
        onclick={() => (value = option)}
      >
        {option ? 'On' : 'Off'}
      </button>
    {/each}
  </div>
</div>
