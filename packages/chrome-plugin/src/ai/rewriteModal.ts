import type { Status } from '@hp-ai/AiEngine';
import { goalHeading, type RewriteEngine, renderDiff } from '@hp-ai/aiUi';
import type { RewriteGoal } from '@hp-ai/prompts';
import { TONES, toneLabel } from '@hp-ai/settings';
import { Modal } from 'lint-framework';
import type { EditSelection } from './editSelection';

/** The Obsidian plugin's MODAL_CSS rules for the rewrite modal. */
const REWRITE_CSS = `
.harper-plus-modal-tones { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
.harper-plus-modal-original { margin-bottom:12px; }
.harper-plus-modal-list { display:flex; flex-direction:column; gap:6px; }
.modal button.harper-plus-ai-rewrite { text-align:left; white-space:normal; height:auto; line-height:1.5; padding:8px 10px; border-radius:6px; cursor:pointer; }
.harper-plus-diff-del { color:#d93838; text-decoration:line-through; background:#d9383814; }
.harper-plus-diff-ins { color:#4a6ee0; font-weight:600; text-decoration:none; background:#4a6ee014; }
`;

function child<K extends keyof HTMLElementTagNameMap>(
	parent: HTMLElement,
	tag: K,
	className = '',
	text = '',
): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	el.className = className;
	el.textContent = text;
	parent.append(el);
	return el;
}

/** The Obsidian plugin's `RewriteModal`: rewrites of `sel`, replaced by the one that is clicked. */
export function openRewriteModal(
	engine: RewriteEngine,
	sel: EditSelection,
	firstGoal: RewriteGoal,
	notify: (text: string) => void,
) {
	let off: (() => void) | undefined;
	let applied = false;
	const modal = new Modal(REWRITE_CSS, () => {
		off?.();
		// Applying a rewrite leaves its own selection.
		if (!applied) sel.restore();
	});
	const { contentEl } = modal;

	const apply = (rewrite: string) => {
		applied = sel.replace(rewrite);
		if (applied) modal.close();
		else notify('The text changed since the rewrite was requested.');
	};

	const render = (goal: RewriteGoal) => {
		contentEl.replaceChildren();
		modal.setTitle(goalHeading(goal));

		const tones = child(contentEl, 'div', 'harper-plus-modal-tones');
		for (const tone of TONES) {
			const on = goal.kind === 'tone' && goal.tone === tone;
			const chip = child(tones, 'button', on ? 'mod-cta' : '', toneLabel(tone));
			chip.type = 'button';
			chip.setAttribute('aria-pressed', String(on));
			chip.addEventListener('click', () => {
				render({ kind: 'tone', tone });
				modal.focus();
			});
		}

		const original = child(contentEl, 'div', 'harper-plus-modal-original');
		child(original, 'div', 'setting-item-name', 'Original');
		child(original, 'div', 'setting-item-description', sel.text);

		const list = child(contentEl, 'div', 'harper-plus-modal-list');
		list.setAttribute('aria-live', 'polite');
		const draw = (s: Status<string[]>) => {
			list.replaceChildren();
			if (s.state === 'pending') {
				child(list, 'p', 'setting-item-description', 'Generating rewrites...');
			} else if (s.state === 'error') {
				child(list, 'p', 'mod-warning', s.message);
			} else {
				for (const rewrite of s.value) {
					const option = child(list, 'button', 'harper-plus-ai-rewrite harper-plus-modal-option');
					option.type = 'button';
					option.append(renderDiff(sel.text, rewrite));
					option.addEventListener('click', () => apply(rewrite));
				}
			}
		};

		off?.();
		off = undefined;
		const { key, status } = engine.requestRewrites(sel.text, sel.context, goal, 'hover');
		draw(status);
		if (status.state === 'pending') {
			off = engine.subscribe(key, () => {
				const next = engine.peek<string[]>(key);
				if (next) draw(next);
			});
		}
	};

	render(firstGoal);
	modal.open();
}
