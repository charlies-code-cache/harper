import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import AiEngine from './AiEngine';
import { withAiDefaults } from './settings';

const ONE = 'The team made the decision to postpone the launch until next spring.';
const TWO = 'Another writer keeps typing in a different field about something else entirely.';

let calls: string[];

function engine() {
	calls = [];
	const settings = withAiDefaults({ provider: 'ollama' });
	return new AiEngine(
		async ({ body }) => {
			calls.push(String(body));
			return { status: 200, json: { message: { content: '{"issues":[]}' } } };
		},
		() => settings,
	);
}

/** Calls `scan` on `text` every 500ms for `ms`, interleaved with `other` when given. */
function keepScanning(
	e: AiEngine,
	ms: number,
	text: string,
	scope?: string,
	other?: [string, string?],
) {
	for (let t = 0; t < ms; t += 500) {
		e.scan(text, () => {}, null, scope);
		if (other) e.scan(other[0], () => {}, null, other[1]);
		vi.advanceTimersByTime(500);
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	// The engine saves finished scans; start every test with none.
	globalThis.localStorage?.clear();
});
afterEach(() => {
	vi.useRealTimers();
});

test('one scope: another text in the same scope resets the wait (Obsidian behaviour)', () => {
	const e = engine();
	keepScanning(e, 6000, ONE, undefined, [TWO]);
	expect(calls.length).toBe(0);
});

test('separate scopes keep their own idle timers', async () => {
	const e = engine();
	keepScanning(e, 6000, ONE, 'tab1', [TWO, 'tab2']);
	await vi.runOnlyPendingTimersAsync();
	expect(calls.length).toBe(2);
});

test('onChange fires once the paragraph has waited, with no further scan calls', () => {
	const e = engine();
	const onChange = vi.fn();
	e.scan(ONE, onChange, null, 'tab1');
	vi.advanceTimersByTime(3000);
	expect(onChange).toHaveBeenCalledTimes(1);
});

test('forgetScope drops a scope and its timer', () => {
	const e = engine();
	const onChange = vi.fn();
	e.scan(ONE, onChange, null, 'tab1');
	e.forgetScope('tab1');
	vi.advanceTimersByTime(3000);
	expect(onChange).not.toHaveBeenCalled();
});
