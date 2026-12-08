import { SuggestionKind } from 'harper.js';
import { h, type VNode } from 'virtual-dom';
import type { Box, IgnorableLintBox } from './Box';
import { lintKindColor } from './lintKindColor';
import { isolateCss } from './RenderBox';
import type { UnpackedSuggestion } from './unpackLint';
import { wordDiff } from './wordDiff';

/**
 * The Obsidian plugin's lint tooltip, rebuilt for web pages.
 *
 * The hover card copies `renderCard()` in the harper+ Obsidian plugin
 * (`packages/obsidian-plugin/src/lint.ts`) with its measurements from Obsidian 1.15.1's default
 * theme, so the browser extension looks and behaves like the Obsidian plugin. The error panel
 * still uses `diagnosticNode`, like Obsidian's lint panel (`renderDiagnostic`).
 */

/**
 * The harper+ AI rewrite section of a card: shown under the suggestions and in "See more".
 * `replacesSuggestions` (AI findings) drops the plain suggestion rows and shows the message up
 * top, like Obsidian's finding diagnostics, which have no actions.
 */
export type AiCardSection = { primary: Node; more: Node | null; replacesSuggestions?: boolean };

/** Source spans of the sentence an AI card rewrites and of its edited words. */
export type ActiveHighlight = {
	sentence: { start: number; end: number };
	words: { start: number; end: number }[];
};

/**
 * Builds a lint's AI section, or null when it gets none. `onResize` re-places the card after the
 * section changes size; it is called asynchronously. `onHighlight` marks the sentence the
 * rewrites are for while the card is open (Obsidian's `hp-active-sentence`).
 */
export type AiCardProvider = (
	box: IgnorableLintBox,
	onResize: () => void,
	onHighlight: (highlight: ActiveHighlight) => void,
) => AiCardSection | null;

export type LintCardActions = {
	addToUserDictionary?: (words: string[]) => Promise<void>;
	setRuleEnabled?: (ruleId: string, enabled: boolean) => Promise<void> | void;
	aiCard?: AiCardProvider;
};

/** Mounts a DOM node that renders itself (the AI section) inside the virtual-dom card. */
class NodeWidget {
	readonly type = 'Widget';
	constructor(private readonly node: Node) {}
	init(): Node {
		return this.node;
	}
	update(previous: NodeWidget, dom: Node): Node {
		return previous.node === this.node ? dom : this.node;
	}
	destroy() {}
}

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

/**
 * Root handler that keeps a press on Harper's UI from reaching the page. React holds back `select`
 * events while it thinks the mouse is down, so an editor such as Draft.js would miss the selection
 * a mousedown apply makes and put the caret before the new text.
 */
export const keepPressFromPage = (event: MouseEvent) => event.stopPropagation();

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

const ICON_TRASH =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const ICON_DOTS =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const ICON_BOOK =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5V5a2 2 0 0 1 2-2h14v15H6.5A2.5 2.5 0 0 0 4 20.5 2.5 2.5 0 0 0 6.5 23H20"/></svg>';

/** The text after the fix, as the Obsidian plugin's `State.ts` builds `preview.after`. */
export function suggestionPreviewAfter(problem: string, suggestion: UnpackedSuggestion): string {
	switch (suggestion.kind) {
		case SuggestionKind.Remove:
			return '';
		case SuggestionKind.InsertAfter:
			return problem + suggestion.replacement_text;
		default:
			return suggestion.replacement_text;
	}
}

/** Obsidian's `diffNode`: struck-out removals and bold insertions. */
function diffNode(before: string, after: string): VNode {
	const children: (VNode | string)[] = [];
	let lastWasDel = false;
	for (const part of wordDiff(before, after)) {
		if (part.kind === 'same') children.push(part.text);
		else if (part.kind === 'del') children.push(h('del', { className: 'hp-diff-del' }, part.text));
		else {
			if (lastWasDel) children.push(' ');
			children.push(h('ins', { className: 'hp-diff-ins' }, part.text));
		}
		lastWasDel = part.kind === 'del';
	}
	return h('span', { className: 'hp-diff' }, children);
}

/** Obsidian's `iconRow`: an icon and a label, run on click without moving the caret. */
function iconRow(icon: string, label: string, run: () => void, extraClass = ''): VNode {
	return h(
		'div',
		{
			className: `hp-row ${extraClass}`.trim(),
			attributes: { role: 'button', tabindex: '-1' },
			onmousedown: (event: MouseEvent) => {
				event.preventDefault();
				event.stopPropagation();
			},
			onclick: (event: MouseEvent) => {
				event.preventDefault();
				event.stopPropagation();
				run();
			},
		},
		[h('span', { className: 'hp-row-icon', innerHTML: icon }, []), h('span', {}, label)],
	);
}

/** A suggestion is applied on mousedown, like Obsidian, so the editor never loses its caret. */
function suggestionButton(box: IgnorableLintBox, suggestion: UnpackedSuggestion, run: () => void) {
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
			className: 'hp-suggestion',
			title: suggestionButtonTitle(suggestion),
			onmousedown: once,
			onclick: once,
		},
		[diffNode(box.lint.problem_text, suggestionPreviewAfter(box.lint.problem_text, suggestion))],
	);
}

/** One `li.hp-card` from the harper+ Obsidian tooltip (`renderCard`). */
export function cardNode(
	box: IgnorableLintBox,
	actions: LintCardActions,
	handlers: DiagnosticHandlers,
	more: { open: boolean; toggle: () => void },
	key?: string,
	ai: AiCardSection | null = null,
): VNode {
	const lint = box.lint;
	const suggestions = ai?.replacesSuggestions ? [] : lint.suggestions.slice(0, 3);
	const message = h('div', { className: 'hp-card-message', innerHTML: lint.message_html }, []);
	const showMessageNow = suggestions.length === 0;

	const moreChildren: VNode[] = [];
	if (!showMessageNow) moreChildren.push(message);
	if (ai?.more) moreChildren.push(new NodeWidget(ai.more) as unknown as VNode);
	if (actions.setRuleEnabled && box.rule) {
		moreChildren.push(
			iconRow('', 'Disable this rule', () => handlers.disableRule(box), 'hp-row-small'),
		);
	}

	const rows: VNode[] = [];
	if (box.ignoreLint) rows.push(iconRow(ICON_TRASH, 'Dismiss', () => handlers.ignore(box)));
	if (canAddToDictionary(box) && actions.addToUserDictionary) {
		rows.push(iconRow(ICON_BOOK, 'Add to dictionary', () => handlers.addToDictionary(box)));
	}
	rows.push(iconRow(ICON_DOTS, more.open ? 'See less' : 'See more', more.toggle));

	return h('li', { key, className: 'hp-card', attributes: { 'data-lint-kind': lint.lint_kind } }, [
		h('div', { className: 'hp-card-header' }, lint.lint_kind_pretty),
		...(showMessageNow ? [message] : []),
		h('div', { className: 'hp-card-body' }, [
			...suggestions.map((suggestion) =>
				suggestionButton(box, suggestion, () => handlers.apply(box, suggestion)),
			),
			...(ai ? [new NodeWidget(ai.primary) as unknown as VNode] : []),
		]),
		h(
			'div',
			{ className: 'hp-card-more', style: { display: more.open ? '' : 'none' } },
			moreChildren,
		),
		h('div', { className: 'hp-card-rows' }, rows),
	]);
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
 font-family:var(--harper-mono); border-radius:4px; background-color:var(--harper-bg);
 border:1px solid var(--harper-code-border); padding:4px;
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

/**
 * The harper+ Obsidian card CSS (`.hp-card*` in the plugin's baseTheme), with Obsidian's theme
 * variables resolved: `--background-primary`, `--text-normal`, `--text-muted`,
 * `--background-modifier-border` and `--background-modifier-hover` for the default light
 * ("moonstone") and dark ("obsidian") themes.
 */
// Tone chips: Obsidian's `button` look; line-height is Chromium's "normal" for the system font (Gecko's is taller).
const CARD_CSS = `
:host, .harper-theme {
 --hp-bg:#ffffff; --hp-text:#222222; --hp-muted:#5c5c5c; --hp-border:#e0e0e0; --hp-hover:rgba(34,34,34,0.075); --hp-button:#e4e4e4;
 --harper-font:ui-sans-serif,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",Roboto,"Inter Variable",Inter,"Apple Color Emoji","Segoe UI Emoji","Segoe UI Symbol",sans-serif;
 --harper-mono:ui-monospace,SFMono-Regular,"Cascadia Mono","Roboto Mono","DejaVu Sans Mono","Liberation Mono",Menlo,Monaco,Consolas,"Source Code Pro",monospace;
}
@media (prefers-color-scheme:dark) {
 :host, .harper-theme {
  --hp-bg:#1c1c1c; --hp-text:#dadada; --hp-muted:#b3b3b3; --hp-border:#363636; --hp-hover:rgba(218,218,218,0.075); --hp-button:#333333;
 }
}
${isolateCss('.harper-card')}
.harper-card, .harper-card * { box-sizing:border-box; }
.harper-card {
 position:fixed; z-index:5000; visibility:hidden; pointer-events:auto;
 max-height:calc(100vh - 16px); overflow:auto; padding:0; margin:0; border:none; background:transparent;
 color:var(--hp-text); font-family:var(--harper-font); font-size:16px; line-height:1.5; font-weight:400;
 text-align:left; user-select:none; -webkit-user-select:none;
}
.hp-card-list { list-style:none; padding:0; margin:0; }
.hp-card {
 list-style:none; width:360px; max-width:90vw; padding:14px 18px 8px; margin:0 0 6px 0; border-radius:10px;
 background:var(--hp-bg); color:var(--hp-text); border:1px solid var(--hp-border);
 box-shadow:0 6px 24px rgba(0,0,0,0.14); white-space:normal; font-size:16px;
 display:flex; flex-direction:column; gap:6px;
}
.hp-card-header { font-size:0.82em; color:var(--hp-muted); letter-spacing:0.01em; }
.hp-card-message { font-size:0.9em; color:var(--hp-muted); line-height:1.45; overflow-wrap:anywhere; }
.hp-card-message p { margin:0; }
.hp-card-message code { font-family:var(--harper-mono); }
.hp-card-body { display:flex; flex-direction:column; gap:2px; }
.hp-suggestion, .harper-plus-ai-rewrite {
 all:unset; display:block; cursor:pointer; font-size:1.12em; line-height:1.5; padding:4px 6px; margin:0 -6px;
 border-radius:6px; white-space:normal; color:var(--hp-text);
}
.hp-suggestion:hover, .harper-plus-ai-rewrite:hover { background:var(--hp-hover); }
.harper-plus-ai-alt .harper-plus-ai-rewrite { font-size:1em; }
.hp-cluster-context { color:var(--hp-muted); }
.hp-suggestion:focus-visible, .hp-row:focus-visible { outline:2px solid var(--hp-text); outline-offset:1px; }
.hp-card-rows { display:flex; flex-direction:column; margin-top:4px; }
.hp-row {
 display:flex; align-items:center; gap:10px; padding:6px 6px; margin:0 -6px; border-radius:6px; cursor:pointer;
 color:var(--hp-muted); font-size:0.95em;
}
.hp-row:hover { background:var(--hp-hover); color:var(--hp-text); }
.hp-row-icon { display:inline-flex; width:18px; justify-content:center; }
.hp-row-small { font-size:0.85em; padding:4px 6px; }
.hp-card-more { display:flex; flex-direction:column; gap:6px; padding-top:6px; border-top:1px solid var(--hp-border); }
.harper-plus-ai, .harper-plus-ai-alt { display:flex; flex-direction:column; gap:2px; }
.harper-plus-ai-label { font-size:0.8em; color:var(--hp-muted); margin-top:2px; }
.harper-plus-ai-loading, .harper-plus-ai-error { font-size:0.85em; opacity:0.75; font-style:italic; }
.harper-plus-ai-tones { display:flex; flex-wrap:wrap; align-items:center; gap:4px; margin-top:2px; }
.harper-plus-ai-chip {
 font:inherit; font-size:0.78em; line-height:1.162; padding:1px 8px; height:auto; margin:0; border:none; border-radius:999px;
 cursor:pointer; background:var(--hp-button); color:var(--hp-text); box-shadow:none;
}
.harper-plus-ai-chip.is-active { background:#8a5cf5; color:white; }
.hp-diff-del, .harper-plus-diff-del { color:#d93838; text-decoration:line-through; text-decoration-color:#d93838; background-color:#d9383814; }
.hp-diff-ins, .harper-plus-diff-ins { color:#4a6ee0; font-weight:600; text-decoration:none; background-color:#4a6ee014; }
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

/** Render the harper+ Obsidian tooltip: a card for each of the first two lints under the pointer. */
export default function LintCard(props: {
	boxes: IgnorableLintBox[];
	anchor: Box;
	actions: LintCardActions;
	handlers: DiagnosticHandlers;
	/** Keys (from `cardKey`) of the cards whose "See more" section is open. */
	expanded?: readonly string[];
	toggleMore?: (key: string) => void;
	aiSection?: (box: IgnorableLintBox) => AiCardSection | null;
}): VNode {
	const {
		boxes,
		anchor,
		actions,
		handlers,
		expanded = [],
		toggleMore = () => {},
		aiSection = () => null,
	} = props;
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
				{ className: 'hp-card-list' },
				boxes.slice(0, 2).map((box) => {
					const key = cardKey(box);
					return cardNode(
						box,
						actions,
						handlers,
						{ open: expanded.includes(key), toggle: () => toggleMore(key) },
						key,
						aiSection(box),
					);
				}),
			),
		],
	);
}

export function cardKey(box: IgnorableLintBox): string {
	return `${box.rule}:${box.lint.span.start}:${box.lint.span.end}:${box.lint.underline?.start ?? ''}`;
}
