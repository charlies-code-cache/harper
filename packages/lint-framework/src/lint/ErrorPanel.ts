import { SuggestionKind } from 'harper.js';
import { h, type VNode } from 'virtual-dom';
import harperLogoSvg from '../assets/harperLogoSvg';
import { type IgnorableLintBox, lintBoxKey, uniqueLintBoxes } from './Box';
import { scrollBoxIntoView } from './CardPopupHandler';
import { nonEditableAncestor } from './domUtils';
import {
	DIAGNOSTIC_CSS,
	type DiagnosticHandlers,
	diagnosticNode,
	type LintCardActions,
	OBSIDIAN_THEME_CSS,
} from './LintCard';
import { type LintKind, lintKindColor } from './lintKindColor';
import RenderBox from './RenderBox';

const PANEL_CSS = `
${OBSIDIAN_THEME_CSS}
.harper-ep, .harper-ep * { box-sizing:border-box; }
.harper-ep { font-family:var(--harper-font); font-size:14px; line-height:1.5; color:var(--harper-text); text-align:left; }
.harper-ep button { font:inherit; color:inherit; }
.harper-launcher {
 position:fixed; right:24px; bottom:24px; z-index:4999; pointer-events:auto;
 display:flex; align-items:center; gap:6px; height:40px; padding:0 12px 0 10px;
 border:1px solid var(--harper-border); border-radius:20px; background:var(--harper-bg);
 box-shadow:var(--harper-shadow); cursor:pointer;
}
.harper-launcher:hover { background:var(--harper-button); }
.harper-launcher svg, .harper-panel-title svg { display:block; fill:var(--harper-bg); color:var(--harper-text); }
.harper-count { min-width:22px; height:22px; padding:0 6px; border-radius:11px; background:#EE4266; color:#fff; font-size:12px; font-weight:700; line-height:22px; text-align:center; }
.harper-count.harper-clear { background:#0EAD69; }
.harper-panel {
 position:fixed; top:12px; right:12px; bottom:12px; z-index:4999; pointer-events:auto;
 width:min(340px, calc(100vw - 24px)); display:flex; flex-direction:column;
 border:1px solid var(--harper-border); border-radius:8px; background:var(--harper-bg);
 box-shadow:var(--harper-shadow); overflow:hidden;
}
.harper-panel-head { display:flex; align-items:center; gap:8px; padding:12px 12px 8px 16px; }
.harper-panel-title { display:flex; align-items:center; gap:8px; font-size:16px; font-weight:700; flex:1; }
.harper-panel-close { border:0; background:transparent; font-size:20px; line-height:20px; padding:2px 6px; border-radius:4px; cursor:pointer; color:var(--harper-muted); }
.harper-panel-close:hover { background:var(--harper-button); color:var(--harper-text); }
.harper-panel-action { border:1px solid var(--harper-border); background:transparent; border-radius:4px; padding:2px 8px; font-size:12px; line-height:18px; cursor:pointer; color:var(--harper-text); white-space:nowrap; }
.harper-panel-action:hover { background:var(--harper-button); }
.harper-filters { display:flex; flex-wrap:wrap; gap:6px; padding:0 16px 10px; border-bottom:1px solid var(--harper-border); }
.harper-chip { display:inline-flex; align-items:center; gap:6px; border:1px solid var(--harper-border); background:transparent; border-radius:14px; padding:2px 10px; font-size:12px; cursor:pointer; }
.harper-chip:hover { background:var(--harper-button); }
.harper-chip[aria-pressed="true"] { background:var(--harper-button); border-color:var(--harper-text); }
.harper-dot { width:8px; height:8px; border-radius:50%; flex:0 0 auto; }
.harper-items { flex:1; overflow-y:auto; overscroll-behavior:contain; padding:10px 12px 16px; display:flex; flex-direction:column; gap:8px; }
.harper-item { border:1px solid var(--harper-border); border-radius:8px; background:var(--harper-bg); }
.harper-item:hover, .harper-item.harper-expanded { border-color:var(--harper-muted); }
.harper-item.harper-expanded { box-shadow:var(--harper-shadow); }
.harper-item-head { display:flex; align-items:center; gap:8px; width:100%; border:0; background:transparent; padding:10px 12px; text-align:left; cursor:pointer; border-radius:8px; }
.harper-item-summary { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.harper-problem { font-weight:600; }
.harper-problem.harper-replaced { text-decoration:line-through; color:var(--harper-muted); font-weight:400; }
.harper-arrow { color:var(--harper-muted); margin:0 4px; }
.harper-fix { font-weight:600; }
.harper-item-kind { flex:0 0 auto; font-size:12px; color:var(--harper-muted); }
.harper-item-body { padding:0 8px 8px; font-size:16px; }
.harper-empty { margin:auto; padding:32px 16px; text-align:center; color:var(--harper-muted); }
.harper-empty strong { display:block; color:var(--harper-text); font-size:16px; margin-bottom:4px; }
.harper-focus { position:fixed; pointer-events:none; z-index:4998; border-radius:3px; }
.harper-ep button:focus-visible { outline:2px solid var(--harper-text); outline-offset:1px; }
${DIAGNOSTIC_CSS}
`;

/** Summary line text: what the fix will do to the flagged word. */
function fixSummary(box: IgnorableLintBox): { replaced: boolean; fix: string | null } {
	const first = box.lint.suggestions[0];
	if (!first) return { replaced: false, fix: null };
	switch (first.kind) {
		case SuggestionKind.Remove:
			return { replaced: true, fix: null };
		case SuggestionKind.InsertAfter:
			return { replaced: false, fix: `${box.lint.problem_text}${first.replacement_text}` };
		default:
			return { replaced: true, fix: first.replacement_text };
	}
}

/**
 * A Grammarly-style list of every lint on the page. A floating button shows the count and opens
 * a panel on the right; each card shows the flagged text and its fix, expands into the same
 * diagnostic as the hover card, and outlines its text in the page.
 */
export default class ErrorPanel {
	private boxes: IgnorableLintBox[] = [];
	private enabled = false;
	private panelOpen = false;
	private expandedKey: string | null = null;
	private hoverKey: string | null = null;
	private filter: LintKind | 'all' = 'all';
	private renderBox: RenderBox;
	private readonly actions: LintCardActions;
	private readonly handlers: () => DiagnosticHandlers;
	private readonly ignoreAll?: (boxes: IgnorableLintBox[]) => Promise<void>;

	constructor(
		actions: LintCardActions,
		handlers: () => DiagnosticHandlers,
		ignoreAll?: (boxes: IgnorableLintBox[]) => Promise<void>,
	) {
		this.actions = actions;
		this.handlers = handlers;
		this.ignoreAll = ignoreAll;
		this.renderBox = new RenderBox(() => nonEditableAncestor(document.body));
		const host = this.renderBox.getShadowHost();
		host.popover = 'manual';
		host.style.pointerEvents = 'none';
		host.style.border = 'none';
		host.style.background = 'transparent';
		host.style.padding = '0';
		host.style.margin = '0';
		host.style.overflow = 'visible';
	}

	public setEnabled(enabled: boolean) {
		this.enabled = enabled;
		this.render();
	}

	public update(boxes: IgnorableLintBox[]) {
		this.boxes = boxes;
		const items = uniqueLintBoxes(boxes);
		const keys = new Set(items.map(lintBoxKey));
		if (this.expandedKey && !keys.has(this.expandedKey)) this.expandedKey = null;
		if (this.hoverKey && !keys.has(this.hoverKey)) this.hoverKey = null;
		if (this.filter !== 'all' && !items.some((box) => box.lint.lint_kind === this.filter)) {
			this.filter = 'all';
		}
		this.render();
	}

	/**
	 * Obsidian's "Toggle spellcheck sidebar" command: open or close the panel.
	 * Returns false when the panel is turned off in the settings.
	 */
	public toggle(): boolean {
		if (!this.enabled) return false;
		this.panelOpen = !this.panelOpen;
		this.hoverKey = null;
		this.render();
		return true;
	}

	/** Obsidian's "Ignore all errors in the open file" command. Asks first, like the panel button. */
	public ignoreAllCommand(): boolean {
		if (!this.ignoreAll) return false;
		this.confirmIgnoreAll(uniqueLintBoxes(this.boxes));
		return true;
	}

	/** Follow the hover card: expand the matching item when the panel is open. */
	public reveal(keys: string[]) {
		if (!this.panelOpen || keys.length === 0) return;
		this.expandedKey = keys[0];
		this.filter = 'all';
		this.render();
		requestAnimationFrame(() => {
			this.renderBox
				.getShadowHost()
				.shadowRoot?.querySelector('.harper-expanded')
				?.scrollIntoView({ block: 'nearest' });
		});
	}

	private visibleItems(): IgnorableLintBox[] {
		const items = uniqueLintBoxes(this.boxes);
		return this.filter === 'all'
			? items
			: items.filter((box) => box.lint.lint_kind === this.filter);
	}

	/** After acting on a card, open the next one, the way Grammarly walks through suggestions. */
	private wrapHandlers(): DiagnosticHandlers {
		const inner = this.handlers();
		const advance = (box: IgnorableLintBox) => {
			const items = this.visibleItems();
			const index = items.findIndex((item) => lintBoxKey(item) === lintBoxKey(box));
			const next = items[index + 1] ?? items[index - 1];
			this.expandedKey = next ? lintBoxKey(next) : null;
		};
		return {
			apply: (box, suggestion) => {
				advance(box);
				inner.apply(box, suggestion);
			},
			ignore: (box) => {
				advance(box);
				inner.ignore(box);
			},
			addToDictionary: (box) => {
				advance(box);
				inner.addToDictionary(box);
			},
			disableRule: (box) => {
				advance(box);
				inner.disableRule(box);
			},
		};
	}

	/** Same wording and confirmation as the Obsidian plugin's "Ignore all errors in file". */
	private confirmIgnoreAll(all: IgnorableLintBox[]) {
		if (!this.ignoreAll) return;
		if (!window.confirm(`Are you sure you want to ignore ${all.length} errors from Harper?`))
			return;
		this.expandedKey = null;
		void this.ignoreAll(all);
	}

	private toggleItem(box: IgnorableLintBox) {
		const key = lintBoxKey(box);
		this.expandedKey = this.expandedKey === key ? null : key;
		if (this.expandedKey) scrollBoxIntoView(box);
		this.render();
	}

	private itemNode(box: IgnorableLintBox, handlers: DiagnosticHandlers): VNode {
		const key = lintBoxKey(box);
		const expanded = key === this.expandedKey;
		const { replaced, fix } = fixSummary(box);
		const color = lintKindColor(box.lint.lint_kind);
		return h(
			'div',
			{
				key,
				className: `harper-item${expanded ? ' harper-expanded' : ''}`,
				onmouseenter: () => {
					this.hoverKey = key;
					this.render();
				},
				onmouseleave: () => {
					if (this.hoverKey !== key) return;
					this.hoverKey = null;
					this.render();
				},
			},
			[
				h(
					'button',
					{
						type: 'button',
						className: 'harper-item-head',
						attributes: { 'aria-expanded': String(expanded) },
						onclick: () => this.toggleItem(box),
					},
					[
						h('span', { className: 'harper-dot', style: { background: color } }, []),
						h('span', { className: 'harper-item-summary' }, [
							h(
								'span',
								{ className: `harper-problem${replaced ? ' harper-replaced' : ''}` },
								box.lint.problem_text,
							),
							...(fix
								? [
										h('span', { className: 'harper-arrow' }, '→'),
										h('span', { className: 'harper-fix' }, fix),
									]
								: []),
						]),
						h('span', { className: 'harper-item-kind' }, box.lint.lint_kind_pretty),
					],
				),
				...(expanded
					? [
							h('div', { className: 'harper-item-body' }, [
								h('ul', { className: 'harper-diag-list' }, [
									diagnosticNode(box, this.actions, handlers),
								]),
							]),
						]
					: []),
			],
		);
	}

	private panelNode(): VNode {
		const all = uniqueLintBoxes(this.boxes);
		const items = this.visibleItems();
		const handlers = this.wrapHandlers();
		const kinds = new Map<LintKind, { pretty: string; count: number }>();
		for (const box of all) {
			const entry = kinds.get(box.lint.lint_kind);
			if (entry) entry.count++;
			else kinds.set(box.lint.lint_kind, { pretty: box.lint.lint_kind_pretty, count: 1 });
		}
		const chip = (value: LintKind | 'all', label: string, count: number) =>
			h(
				'button',
				{
					type: 'button',
					className: 'harper-chip',
					attributes: { 'aria-pressed': String(this.filter === value) },
					onclick: () => {
						this.filter = value;
						this.render();
					},
				},
				[
					...(value === 'all'
						? []
						: [
								h(
									'span',
									{ className: 'harper-dot', style: { background: lintKindColor(value) } },
									[],
								),
							]),
					`${label} ${count}`,
				],
			);

		return h(
			'div',
			{
				className: 'harper-panel',
				attributes: { role: 'complementary', 'aria-label': 'Harper suggestions' },
			},
			[
				h('div', { className: 'harper-panel-head' }, [
					h('div', { className: 'harper-panel-title' }, [
						h('span', { innerHTML: harperLogoSvg, attributes: { 'aria-hidden': 'true' } }, []),
						'Harper',
						h(
							'span',
							{ className: `harper-count${all.length === 0 ? ' harper-clear' : ''}` },
							String(all.length),
						),
					]),
					...(this.ignoreAll && all.length > 0
						? [
								h(
									'button',
									{
										type: 'button',
										className: 'harper-panel-action',
										title: 'Ignore all errors on this page',
										onclick: () => this.confirmIgnoreAll(all),
									},
									'Ignore all',
								),
							]
						: []),
					h(
						'button',
						{
							type: 'button',
							className: 'harper-panel-close',
							title: 'Close',
							attributes: { 'aria-label': 'Close' },
							onclick: () => {
								this.panelOpen = false;
								this.hoverKey = null;
								this.render();
							},
						},
						'×',
					),
				]),
				...(all.length > 0
					? [
							h('div', { className: 'harper-filters' }, [
								chip('all', 'All', all.length),
								...[...kinds.entries()].map(([kind, { pretty, count }]) =>
									chip(kind, pretty, count),
								),
							]),
						]
					: []),
				h(
					'div',
					{ className: 'harper-items' },
					items.length > 0
						? items.map((box) => this.itemNode(box, handlers))
						: [
								// Same wording as the Obsidian plugin's sidebar.
								h('div', { className: 'harper-empty' }, [
									h('strong', {}, 'No grammar errors found!'),
								]),
							],
				),
			],
		);
	}

	private launcherNode(count: number): VNode {
		return h(
			'button',
			{
				type: 'button',
				className: 'harper-launcher',
				title:
					count === 1
						? '1 suggestion. Open the Harper panel'
						: `${count} suggestions. Open the Harper panel`,
				onclick: () => {
					this.panelOpen = true;
					this.render();
				},
			},
			[
				h('span', { innerHTML: harperLogoSvg, attributes: { 'aria-hidden': 'true' } }, []),
				h(
					'span',
					{ className: `harper-count${count === 0 ? ' harper-clear' : ''}` },
					count === 0 ? '✓' : String(count),
				),
			],
		);
	}

	/** Outline the lint the user is looking at in the panel, like Grammarly does. */
	private focusNodes(): VNode[] {
		const key = this.hoverKey ?? this.expandedKey;
		if (!this.panelOpen || !key) return [];
		return this.boxes
			.filter((box) => lintBoxKey(box) === key)
			.map((box, index) => {
				const color = lintKindColor(box.lint.lint_kind);
				return h(
					'div',
					{
						key: `focus-${index}`,
						className: 'harper-focus',
						style: {
							left: `${box.x - 2}px`,
							top: `${box.y - 1}px`,
							width: `${box.width + 4}px`,
							height: `${box.height + 2}px`,
							background: `${color}33`,
							boxShadow: `0 0 0 2px ${color}`,
						},
					},
					[],
				);
			});
	}

	private render() {
		const host = this.renderBox.getShadowHost();
		const count = uniqueLintBoxes(this.boxes).length;
		// Google Docs always gets the button, so you can see Harper is running.
		const isDocs = document.querySelector('.kix-appview-editor') != null;
		const showLauncher = this.enabled && !this.panelOpen && (count > 0 || isDocs);
		const children: VNode[] = [];
		if (this.enabled && this.panelOpen) children.push(...this.focusNodes(), this.panelNode());
		if (showLauncher) children.push(this.launcherNode(count));
		this.renderBox.render(
			h('div', { className: 'harper-ep harper-theme' }, [h('style', {}, PANEL_CSS), ...children]),
		);
		const visible = children.length > 0;
		host.style.setProperty('visibility', visible ? 'visible' : 'hidden', 'important');
		if (visible && host.isConnected && !host.matches(':popover-open')) host.showPopover();
		if (!visible && host.isConnected && host.matches(':popover-open')) host.hidePopover();
	}
}
