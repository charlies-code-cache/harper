import { SuggestionKind } from 'harper.js';
import { h, type VNode } from 'virtual-dom';
import type { Box, IgnorableLintBox } from './Box';
import { lintKindColor } from './lintKindColor';
import type { UnpackedSuggestion } from './unpackLint';

/**
 * The Obsidian plugin's lint tooltip, rebuilt for web pages.
 *
 * Structure, wording and measurements follow `packages/obsidian-plugin/src/lint.ts`
 * (a fork of `@codemirror/lint`) rendered with Obsidian's default theme, so the browser
 * extension looks and behaves like the Obsidian plugin.
 */

export type LintCardActions = {
	addToUserDictionary?: (words: string[]) => Promise<void>;
	setRuleEnabled?: (ruleId: string, enabled: boolean) => Promise<void> | void;
};

/** Obsidian shows the dictionary button for spelling lints only. */
export function canAddToDictionary(box: IgnorableLintBox): boolean {
	return box.lint.lint_kind === 'Spelling';
}

/** Button text, matching `State.ts` in the Obsidian plugin. */
export function suggestionButtonLabel(suggestion: UnpackedSuggestion): string {
	switch (suggestion.kind) {
		case SuggestionKind.Remove:
			return 'Remove';
		case SuggestionKind.InsertAfter:
			return `Insert “${suggestion.replacement_text}” after this.`;
		default:
			return suggestion.replacement_text;
	}
}

/** Tooltip text, matching `State.ts` in the Obsidian plugin. */
export function suggestionButtonTitle(suggestion: UnpackedSuggestion): string {
	switch (suggestion.kind) {
		case SuggestionKind.Remove:
			return 'Remove';
		case SuggestionKind.InsertAfter:
			return `Insert “${suggestion.replacement_text}” after this.`;
		default:
			return `Replace with “${suggestion.replacement_text}”`;
	}
}

/** Buttons are applied on mousedown, like Obsidian, so the editor never loses its caret. */
function actionButton(label: string, title: string, run: () => void) {
	let done = false;
	const once = (event: Event) => {
		event.preventDefault();
		if (done) return;
		done = true;
		run();
	};
	return h(
		'button',
		{
			type: 'button',
			className: 'harper-diag-action',
			title,
			attributes: { 'aria-label': ` ${title}.` },
			onmousedown: once,
			onclick: once,
		},
		label,
	);
}

function textLink(className: string, label: string, title: string | undefined, run: () => void) {
	return h(
		'div',
		{
			className,
			title,
			attributes: { role: 'button', tabindex: '0' },
			onmousedown: (event: MouseEvent) => {
				event.preventDefault();
				run();
			},
			onkeydown: (event: KeyboardEvent) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					run();
				}
			},
		},
		label,
	);
}

export type DiagnosticHandlers = {
	apply: (box: IgnorableLintBox, suggestion: UnpackedSuggestion) => void;
	ignore: (box: IgnorableLintBox) => void;
	addToDictionary: (box: IgnorableLintBox) => void;
	disableRule: (box: IgnorableLintBox) => void;
};

/** One `li.cm-diagnostic` from the Obsidian tooltip. Shared with the error panel. */
export function diagnosticNode(
	box: IgnorableLintBox,
	actions: LintCardActions,
	handlers: DiagnosticHandlers,
	key?: string,
): VNode {
	const lint = box.lint;
	const color = lintKindColor(lint.lint_kind);
	const buttons = lint.suggestions.map((suggestion) =>
		actionButton(suggestionButtonLabel(suggestion), suggestionButtonTitle(suggestion), () =>
			handlers.apply(box, suggestion),
		),
	);
	if (canAddToDictionary(box) && actions.addToUserDictionary) {
		buttons.push(
			actionButton('📖', `Add “${lint.problem_text}” to your dictionary`, () =>
				handlers.addToDictionary(box),
			),
		);
	}

	const row = [];
	if (box.ignoreLint) {
		row.push(
			textLink('harper-diag-ignore', 'Ignore Diagnostic', undefined, () => handlers.ignore(box)),
		);
	}
	if (actions.setRuleEnabled && box.rule) {
		row.push(
			textLink('harper-diag-disable', 'Disable Rule', `Disable ${box.rule}`, () =>
				handlers.disableRule(box),
			),
		);
	}

	return h(
		'li',
		{ key, className: 'harper-diag', attributes: { 'data-lint-kind': lint.lint_kind } },
		[
			h(
				'span',
				{ className: 'harper-diag-title', style: { boxShadow: `inset 0 -2px ${color}` } },
				lint.lint_kind_pretty,
			),
			h('span', { className: 'harper-diag-text', innerHTML: lint.message_html }, []),
			h('span', { className: 'harper-diag-actions' }, buttons),
			h('div', { className: 'harper-diag-row' }, row),
		],
	);
}

/**
 * Obsidian's default theme ("moonstone" light, "obsidian" dark), measured from
 * Obsidian 1.15.1. Exported so the error panel uses the same palette.
 */
export const OBSIDIAN_THEME_CSS = `
:host, .harper-theme {
 --harper-bg:#f6f6f6; --harper-text:#222222; --harper-muted:#5c5c5c; --harper-border:#dadada;
 --harper-button:#e4e4e4; --harper-button-hover:#e4e4e4; --harper-code-border:#090909;
 --harper-shadow:0 1px 2px rgba(0,0,0,0.027), 0 3.4px 6.7px rgba(0,0,0,0.043), 0 15px 30px rgba(0,0,0,0.07);
 --harper-font:ui-sans-serif,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",Roboto,"Inter Variable",Inter,"Apple Color Emoji","Segoe UI Emoji","Segoe UI Symbol",sans-serif;
 --harper-mono:ui-monospace,SFMono-Regular,"Cascadia Mono","Roboto Mono","DejaVu Sans Mono","Liberation Mono",Menlo,Monaco,Consolas,"Source Code Pro",monospace;
}
@media (prefers-color-scheme:dark) {
 :host, .harper-theme {
  --harper-bg:#282828; --harper-text:#dadada; --harper-muted:#a3a3a3; --harper-border:#3f3f3f;
  --harper-button:#333333; --harper-button-hover:#333333; --harper-code-border:#d7d7d7;
  --harper-shadow:0 1px 2px rgba(0,0,0,0.12), 0 3.4px 6.7px rgba(0,0,0,0.18), 0 15px 30px rgba(0,0,0,0.3);
 }
}
`;

/** The `.cm-diagnostic*` rules from the Obsidian plugin's baseTheme. */
export const DIAGNOSTIC_CSS = `
.harper-diag-list { list-style:none; padding:0; margin:0; }
.harper-diag { padding:4px; margin:0; display:flex; flex-direction:column; white-space:pre-wrap; }
.harper-diag + .harper-diag { margin-top:4px; }
.harper-diag-title { font-weight:bold; width:max-content; max-width:100%; }
.harper-diag-text { margin-top:8px; overflow-wrap:anywhere; }
.harper-diag-text p { display:inline; margin:0; padding:0; }
.harper-diag-text code {
 font-family:var(--harper-mono); border-radius:.25rem; background-color:var(--harper-bg);
 border:1px solid var(--harper-code-border); padding:.25rem;
}
.harper-diag-actions { display:flex; flex-wrap:wrap; justify-content:flex-start; gap:8px; }
.harper-diag-action {
 font:inherit; color:inherit; border:none; margin:8px 0 0; display:flex; align-items:center; gap:8px;
 height:30px; padding:4px 8px; cursor:default; font-size:13px; line-height:1.5; border-radius:4px;
 white-space:nowrap; background-color:var(--harper-button); box-shadow:none;
}
.harper-diag-action:hover { background-color:var(--harper-button-hover); }
.harper-diag-action:focus-visible, .harper-diag-row div:focus-visible { outline:2px solid var(--harper-text); outline-offset:1px; }
.harper-diag-row { display:flex; justify-content:space-between; }
.harper-diag-ignore, .harper-diag-disable { padding:4px 0; font-size:13px; line-height:1.5; cursor:default; }
.harper-diag-ignore:hover, .harper-diag-disable:hover { text-decoration:underline; }
`;

const CARD_CSS = `
${OBSIDIAN_THEME_CSS}
.harper-card, .harper-card * { box-sizing:border-box; }
.harper-card {
 position:fixed; z-index:5000; visibility:hidden; pointer-events:auto;
 max-width:min(420px, calc(100vw - 16px)); max-height:calc(100vh - 16px); overflow:auto;
 padding:6px; border:1px solid var(--harper-border); border-radius:8px;
 background-color:var(--harper-bg); color:var(--harper-text); box-shadow:var(--harper-shadow);
 font-family:var(--harper-font); font-size:16px; line-height:1.5; font-weight:400; text-align:left;
 user-select:none; -webkit-user-select:none;
}
${DIAGNOSTIC_CSS}
`;

const VIEWPORT_MARGIN = 8;

/** CodeMirror's tooltip placement: below the start of the range, flipped above when it won't fit. */
export function cardPosition(
	anchor: Box,
	viewport: { width: number; height: number },
	card: { width: number; height: number },
) {
	const below = anchor.y + anchor.height;
	const fitsBelow = below + card.height + VIEWPORT_MARGIN <= viewport.height;
	const fitsAbove = anchor.y - card.height - VIEWPORT_MARGIN >= 0;
	const top = fitsBelow || !fitsAbove ? below : anchor.y - card.height;
	const maxTop = Math.max(VIEWPORT_MARGIN, viewport.height - card.height - VIEWPORT_MARGIN);
	const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - card.width - VIEWPORT_MARGIN);
	return {
		top: Math.max(VIEWPORT_MARGIN, Math.min(top, maxTop)),
		left: Math.max(VIEWPORT_MARGIN, Math.min(anchor.x, maxLeft)),
	};
}

/** Pairs DOM setup with cleanup; virtual-dom only calls hooks found on a prototype. */
function domHook(setup: (node: HTMLElement) => () => void) {
	let cleanup: (() => void) | undefined;
	let frame: number;
	return Object.create({
		hook(node: HTMLElement) {
			frame = requestAnimationFrame(() => {
				if (node.isConnected) cleanup = setup(node);
			});
		},
		unhook() {
			cancelAnimationFrame(frame);
			cleanup?.();
		},
	});
}

function placementHook(anchor: Box) {
	return domHook((node) => {
		const place = () => {
			if (!node.isConnected) return;
			const { top, left } = cardPosition(
				anchor,
				{ width: window.innerWidth, height: window.innerHeight },
				{ width: node.offsetWidth, height: node.offsetHeight },
			);
			node.style.top = `${top}px`;
			node.style.left = `${left}px`;
			node.style.visibility = 'visible';
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(node);
		window.addEventListener('resize', place);
		return () => {
			observer.disconnect();
			window.removeEventListener('resize', place);
		};
	});
}

/** Render the Obsidian-style tooltip for every lint under the pointer. */
export default function LintCard(props: {
	boxes: IgnorableLintBox[];
	anchor: Box;
	actions: LintCardActions;
	handlers: DiagnosticHandlers;
}): VNode {
	const { boxes, anchor, actions, handlers } = props;
	return h(
		'div',
		{
			key: 'harper-lint-card',
			className: 'harper-card harper-theme',
			attributes: { role: 'dialog', 'aria-label': 'Harper suggestions' },
			'harper-card-hook': placementHook(anchor),
		},
		[
			h('style', {}, CARD_CSS),
			h(
				'ul',
				{ className: 'harper-diag-list' },
				boxes.map((box) =>
					diagnosticNode(
						box,
						actions,
						handlers,
						`${box.rule}:${box.lint.span.start}:${box.lint.span.end}`,
					),
				),
			),
		],
	);
}
