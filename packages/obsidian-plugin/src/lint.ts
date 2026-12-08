import {
	combineConfig,
	type EditorState,
	type Extension,
	Facet,
	RangeSet,
	StateEffect,
	StateField,
	type Transaction,
	type TransactionSpec,
} from '@codemirror/state';
import {
	Decoration,
	type DecorationSet,
	EditorView,
	hoverTooltip,
	logException,
	showTooltip,
	type Tooltip,
	tooltips,
	ViewPlugin,
	type ViewUpdate,
	WidgetType,
} from '@codemirror/view';
import elt from 'crelt';
import { wordDiff as previewDiff } from './ai/diff';
import { LINT_KIND_COLORS } from './lintKindColor';

type Severity = 'hint' | 'info' | 'warning' | 'error';

/// Describes a problem or hint for a piece of code.
export interface Diagnostic {
	/// The start position of the relevant text.
	from: number;
	/// The end position. May be equal to `from`, though actually
	/// covering text is preferable.
	to: number;
	/// The severity of the problem. This will influence how it is
	/// displayed.
	severity: Severity;
	/// When given, add an extra CSS class to parts of the code that
	/// this diagnostic applies to.
	markClass?: string;
	/// An optional source string indicating where the diagnostic is
	/// coming from. You can put the name of your linter here, if
	/// applicable.
	source?: string;
	title?: string;
	/// The message associated with this diagnostic.
	message: string;
	/// An optional custom rendering function that displays the message
	/// as a DOM node.
	renderMessage?: (view: EditorView) => Node;
	/// An optional array of actions that can be taken on this
	/// diagnostic.
	actions?: readonly Action[];
	/// A callback for when the user selects to "ignore" the diagnostic.
	ignore?: () => void;
	/// A callback for when the user selects to "disable" the source of the diagnostic.
	disable?: () => void;
	/// Harper Plus: optional extra content (AI rewrites) rendered under the actions.
	/// `current` returns the diagnostic's current mapped range, or null if it is gone.
	renderExtra?: (
		view: EditorView,
		current: () => { from: number; to: number } | null,
	) => { primary: Node; more: Node | null } | null;
	/// Harper Plus: diagnostics that share a group are one suggestion shown under several underlines.
	group?: string;
}

/// An action associated with a diagnostic.
export interface Action {
	/// The label to show to the user. Should be relatively short.
	name: string;
	/// The value to pass the title property of the button.
	title: string;
	/// Optional kind marker for keyboard command routing.
	kind?: 'suggestion' | 'dictionary';
	/// Harper Plus: before/after text, drawn as a Grammarly-style inline diff.
	preview?: { before: string; after: string };
	/// The function to call when the user activates this action. Is
	/// given the diagnostic's _current_ position, which may have
	/// changed since the creation of the diagnostic, due to editing.
	apply: (view: EditorView, from: number, to: number) => void;
}

type DiagnosticFilter = (diagnostics: readonly Diagnostic[], state: EditorState) => Diagnostic[];

interface LintConfig {
	/// Time to wait (in milliseconds) after a change before running
	/// the linter. Defaults to 750ms.
	delay?: number;
	/// Optional predicate that can be used to indicate when diagnostics
	/// need to be recomputed. Linting is always re-done on document
	/// changes.
	needsRefresh?: null | ((update: ViewUpdate) => boolean);
	/// Optional filter to determine which diagnostics produce markers
	/// in the content.
	markerFilter?: null | DiagnosticFilter;
	/// Filter applied to a set of diagnostics shown in a tooltip. No
	/// tooltip will appear if the empty set is returned.
	tooltipFilter?: null | DiagnosticFilter;
	/// Can be used to control what kind of transactions cause lint
	/// hover tooltips associated with the given document range to be
	/// hidden. By default any transaction that changes the line
	/// around the range will hide it. Returning null falls back to this
	/// behavior.
	hideOn?: (tr: Transaction, from: number, to: number) => boolean | null;
	/// When enabled (defaults to off), this will cause the lint panel
	/// to automatically open when diagnostics are found, and close when
	/// all diagnostics are resolved or removed.
	autoPanel?: boolean;
}

class SelectedDiagnostic {
	constructor(
		readonly from: number,
		readonly to: number,
		readonly diagnostic: Diagnostic,
	) {}
}

class LintState {
	constructor(
		readonly diagnostics: DecorationSet,
		readonly selected: SelectedDiagnostic | null,
		readonly commandTooltip: SelectedDiagnostic | null,
	) {}

	static init(diagnostics: readonly Diagnostic[], state: EditorState) {
		// Filter the list of diagnostics for which to create markers
		let markedDiagnostics = diagnostics;
		const diagnosticFilter = state.facet(lintConfig).markerFilter;
		if (diagnosticFilter) markedDiagnostics = diagnosticFilter(markedDiagnostics, state);

		const ranges = Decoration.set(
			markedDiagnostics.map((d: Diagnostic) => {
				// For zero-length ranges or ranges covering only a line break, create a widget
				return d.from == d.to || (d.from == d.to - 1 && state.doc.lineAt(d.from).to == d.from)
					? Decoration.widget({
							widget: new DiagnosticWidget(d),
							diagnostic: d,
						}).range(d.from)
					: Decoration.mark({
							attributes: {
								class: `cm-lintRange cm-lintRange-${d.severity}${d.markClass ? ` ${d.markClass}` : ''}`,
							},
							diagnostic: d,
						}).range(d.from, d.to);
			}),
			true,
		);
		return new LintState(ranges, null, null);
	}
}

function findDiagnostic(
	diagnostics: DecorationSet,
	diagnostic: Diagnostic | null = null,
	after = 0,
): SelectedDiagnostic | null {
	let found: SelectedDiagnostic | null = null;
	diagnostics.between(after, 1e9, (from, to, { spec }) => {
		if (diagnostic && spec.diagnostic != diagnostic) return;
		found = new SelectedDiagnostic(from, to, spec.diagnostic);
		return false;
	});
	return found;
}

interface HarperTooltipMeta {
	harperLint?: true;
	harperSource?: 'hover' | 'keyboard';
	harperDiagnostics?: readonly Diagnostic[];
	harperDiagnostic?: Diagnostic;
}

function hideTooltip(tr: Transaction, tooltip: Tooltip) {
	const from = tooltip.pos;
	const to = tooltip.end || from;
	if (tr.effects.some((e) => e.is(setCommandTooltipEffect))) return true;
	const result = tr.state.facet(lintConfig).hideOn(tr, from, to);
	if (result != null) return result;
	const line = tr.startState.doc.lineAt(tooltip.pos);
	return !!(
		tr.effects.some((e) => e.is(setDiagnosticsEffect)) ||
		tr.changes.touchesRange(line.from, Math.max(line.to, to))
	);
}

function maybeEnableLint(state: EditorState, effects: readonly StateEffect<unknown>[]) {
	return state.field(lintState, false)
		? effects
		: effects.concat(StateEffect.appendConfig.of(lintExtensions));
}

/// Returns a transaction spec which updates the current set of
/// diagnostics, and enables the lint extension if if wasn't already
/// active.
export function setDiagnostics(
	state: EditorState,
	diagnostics: readonly Diagnostic[],
): TransactionSpec {
	return {
		effects: maybeEnableLint(state, [setDiagnosticsEffect.of(diagnostics)]),
	};
}

/// The state effect that updates the set of active diagnostics. Can
/// be useful when writing an extension that needs to track these.
export const setDiagnosticsEffect = StateEffect.define<readonly Diagnostic[]>();

/// Harper Plus: dispatch this effect to re-run the linter (e.g. when AI findings arrive).
export const aiRefreshEffect = StateEffect.define<null>();

const movePanelSelection = StateEffect.define<SelectedDiagnostic | null>();
const setCommandTooltipEffect = StateEffect.define<SelectedDiagnostic | null>();

const lintState = StateField.define<LintState>({
	create() {
		return new LintState(Decoration.none, null, null);
	},
	update(value, tr) {
		if (tr.docChanged && value.diagnostics.size) {
			const mapped = value.diagnostics.map(tr.changes);
			value = new LintState(mapped, null, null);
		}

		for (const effect of tr.effects) {
			if (effect.is(setDiagnosticsEffect)) {
				value = LintState.init(effect.value, tr.state);
			} else if (effect.is(movePanelSelection)) {
				value = new LintState(value.diagnostics, effect.value, value.commandTooltip);
			} else if (effect.is(setCommandTooltipEffect)) {
				value = new LintState(value.diagnostics, value.selected, effect.value);
			}
		}

		return value;
	},
	provide: (f) => [EditorView.decorations.from(f, (s) => s.diagnostics)],
});

function createLintTooltip(
	state: EditorState,
	diagnostics: readonly Diagnostic[],
	from: number,
	to: number,
	source: 'hover' | 'keyboard',
): Tooltip {
	return {
		pos: from,
		end: to,
		above: state.doc.lineAt(from).to < to,
		strictSide: false,
		create(view) {
			return { dom: diagnosticsTooltip(view, diagnostics) };
		},
		harperLint: true,
		harperSource: source,
		harperDiagnostics: diagnostics,
		harperDiagnostic: diagnostics[0],
	} as Tooltip & HarperTooltipMeta;
}

function lintTooltip(view: EditorView, pos: number, side: -1 | 1) {
	const { diagnostics, commandTooltip } = view.state.field(lintState);
	let found: Diagnostic[] = [];
	let stackStart = 2e8;
	let stackEnd = 0;
	diagnostics.between(pos - (side < 0 ? 1 : 0), pos + (side > 0 ? 1 : 0), (from, to, { spec }) => {
		if (
			pos >= from &&
			pos <= to &&
			(from == to || ((pos > from || side > 0) && (pos < to || side < 0)))
		) {
			found.push(spec.diagnostic);
			stackStart = Math.min(from, stackStart);
			stackEnd = Math.max(to, stackEnd);
		}
	});

	const diagnosticFilter = view.state.facet(lintConfig).tooltipFilter;
	if (diagnosticFilter) found = diagnosticFilter(found, view.state);

	if (commandTooltip) {
		const hoveringAnotherDiagnostic = found.some((d) => d !== commandTooltip.diagnostic);
		if (hoveringAnotherDiagnostic) {
			view.dispatch({
				effects: [setCommandTooltipEffect.of(null), movePanelSelection.of(null)],
			});
		}
		return null;
	}

	if (!found.length) return null;

	return createLintTooltip(view.state, found, stackStart, stackEnd, 'hover');
}

function diagnosticsTooltip(view: EditorView, diagnostics: readonly Diagnostic[]) {
	const seen = new Set<string>();
	const unique = diagnostics.filter((d) => {
		const key = d.group ?? `${d.from}:${d.to}:${d.source}:${d.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return elt(
		'ul',
		{ class: 'cm-tooltip-lint' },
		unique.slice(0, 2).map((d) => renderCard(view, d)),
	);
}

const ICON_TRASH =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const ICON_DOTS =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const ICON_BOOK =
	'<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5V5a2 2 0 0 1 2-2h14v15H6.5A2.5 2.5 0 0 0 4 20.5 2.5 2.5 0 0 0 6.5 23H20"/></svg>';

function iconRow(icon: string, label: string, onClick: () => void, cls = '') {
	const row = elt('div', { class: `hp-row ${cls}`, role: 'button', tabindex: '-1' });
	const ic = elt('span', { class: 'hp-row-icon' });
	ic.innerHTML = icon;
	row.append(ic, elt('span', {}, label));
	row.addEventListener('mousedown', (e) => {
		e.preventDefault();
		e.stopPropagation();
	});
	row.addEventListener('click', (e) => {
		e.preventDefault();
		e.stopPropagation();
		onClick();
	});
	return row;
}

/// Harper Plus: inline before/after diff, struck-out removals and bold insertions.
function diffNode(before: string, after: string): Node {
	const out = elt('span', { class: 'harper-plus-diff' });
	for (const part of previewDiff(before, after)) {
		if (part.kind === 'same') out.append(document.createTextNode(part.text));
		else if (part.kind === 'del')
			out.append(elt('del', { class: 'harper-plus-diff-del' }, part.text));
		else {
			if (out.lastChild?.nodeName === 'DEL') out.append(document.createTextNode(' '));
			out.append(elt('ins', { class: 'harper-plus-diff-ins' }, part.text));
		}
	}
	return out;
}

/// Harper Plus: a compact, Grammarly-style suggestion card. The best fix is shown large; the
/// explanation, alternatives, tones, and rule controls wait behind "See more".
function renderCard(view: EditorView, diagnostic: Diagnostic) {
	const current = () => {
		const found = findDiagnostic(view.state.field(lintState).diagnostics, diagnostic);
		return found ? { from: found.from, to: found.to } : null;
	};
	const card = elt('li', { class: 'hp-card cm-diagnostic' });
	card.append(elt('div', { class: 'hp-card-header' }, diagnostic.title ?? ''));

	const body = elt('div', { class: 'hp-card-body' });
	const suggestions = (diagnostic.actions ?? []).filter((a) => a.kind !== 'dictionary');
	for (const action of suggestions.slice(0, 3)) {
		const button = elt('button', {
			type: 'button',
			class: 'hp-suggestion',
			title: action.title,
		});
		button.append(
			action.preview ? diffNode(action.preview.before, action.preview.after) : action.name,
		);
		let fired = false;
		const click = (e: Event) => {
			e.preventDefault();
			if (fired) return;
			fired = true;
			const found = findDiagnostic(view.state.field(lintState).diagnostics, diagnostic);
			if (found) action.apply(view, found.from, found.to);
		};
		button.addEventListener('mousedown', click);
		body.append(button);
	}
	const extra = diagnostic.renderExtra?.(view, current) ?? null;
	if (extra) body.append(extra.primary);

	const message = elt(
		'div',
		{ class: 'hp-card-message' },
		diagnostic.renderMessage ? diagnostic.renderMessage(view) : diagnostic.message,
	);
	const showMessageNow = suggestions.length === 0;
	if (showMessageNow) card.append(message);
	card.append(body);

	const more = elt('div', { class: 'hp-card-more' });
	more.style.display = 'none';
	if (!showMessageNow) more.append(message);
	if (extra?.more) more.append(extra.more);
	if (diagnostic.disable) {
		more.append(iconRow('', 'Disable this rule', () => diagnostic.disable?.(), 'hp-row-small'));
	}

	const rows = elt('div', { class: 'hp-card-rows' });
	if (diagnostic.ignore) rows.append(iconRow(ICON_TRASH, 'Dismiss', () => diagnostic.ignore?.()));
	const dictionary = (diagnostic.actions ?? []).find((a) => a.kind === 'dictionary');
	if (dictionary) {
		rows.append(
			iconRow(ICON_BOOK, 'Add to dictionary', () => {
				const found = findDiagnostic(view.state.field(lintState).diagnostics, diagnostic);
				if (found) dictionary.apply(view, found.from, found.to);
			}),
		);
	}
	const toggle = iconRow(ICON_DOTS, 'See more', () => {
		const open = more.style.display === 'none';
		more.style.display = open ? '' : 'none';
		(toggle.lastChild as HTMLElement).textContent = open ? 'See less' : 'See more';
		view.requestMeasure();
	});
	rows.append(toggle);
	card.append(more, rows);
	return card;
}

/// The type of a function that produces diagnostics.
export type LintSource = (
	view: EditorView,
) => readonly Diagnostic[] | Promise<readonly Diagnostic[]>;

const lintPlugin = ViewPlugin.fromClass(
	class {
		lintTime: number;
		timeout: ReturnType<typeof setTimeout>;
		set = true;

		constructor(readonly view: EditorView) {
			const { delay } = view.state.facet(lintConfig);
			this.lintTime = Date.now() + delay;
			this.run = this.run.bind(this);
			this.timeout = setTimeout(this.run, delay);
		}

		run() {
			clearTimeout(this.timeout);
			const now = Date.now();
			if (now < this.lintTime - 10) {
				this.timeout = setTimeout(this.run, this.lintTime - now);
			} else {
				this.set = false;
				const { state } = this.view;
				const { sources } = state.facet(lintConfig);
				if (sources.length)
					Promise.all(sources.map((source) => Promise.resolve(source(this.view)))).then(
						(annotations) => {
							const all = annotations.reduce((a, b) => a.concat(b));
							if ((window as any).app) {
								(window as any).app.workspace.trigger('harper:lint-updated', all, this.view);
							}
							if (this.view.state.doc == state.doc)
								this.view.dispatch(setDiagnostics(this.view.state, all));
						},
						(error) => {
							logException(this.view.state, error);
						},
					);
			}
		}

		update(update: ViewUpdate) {
			const config = update.state.facet(lintConfig);
			if (
				update.docChanged ||
				update.transactions.some((tr) => tr.effects.some((e) => e.is(aiRefreshEffect))) ||
				config != update.startState.facet(lintConfig) ||
				config.needsRefresh?.(update)
			) {
				this.lintTime = Date.now() + config.delay;
				if (!this.set) {
					this.set = true;
					this.timeout = setTimeout(this.run, config.delay);
				}
			}
		}

		force() {
			if (this.set) {
				this.lintTime = Date.now();
				this.run();
			}
		}

		destroy() {
			clearTimeout(this.timeout);
		}
	},
);

const lintConfig = Facet.define<
	{ source: LintSource | null; config: LintConfig },
	Required<LintConfig> & { sources: readonly LintSource[] }
>({
	combine(input) {
		return {
			sources: input.map((i) => i.source).filter((x) => x != null) as readonly LintSource[],
			...combineConfig(
				input.map((i) => i.config),
				{
					delay: 750,
					markerFilter: null,
					tooltipFilter: null,
					needsRefresh: null,
					hideOn: () => null,
				},
				{
					needsRefresh: (a, b) => (!a ? b : !b ? a : (u) => a(u) || b(u)),
				},
			),
		};
	},
});

/// Given a diagnostic source, this function returns an extension that
/// enables linting with that source. It will be called whenever the
/// editor is idle (after its content changed). If `null` is given as
/// source, this only configures the lint extension.
export function linter(source: LintSource | null, config: LintConfig = {}): Extension {
	return [lintConfig.of({ source, config }), lintPlugin, lintExtensions];
}

/// Forces any linters [configured](#lint.linter) to run when the
/// editor is idle to run right away.
export function forceLinting(view: EditorView) {
	const plugin = view.plugin(lintPlugin);
	if (plugin) plugin.force();
}

function assignKeys(actions: readonly Action[] | undefined) {
	const assigned: string[] = [];
	if (actions)
		// biome-ignore lint/suspicious/noLabelVar: reasons
		actions: for (const { name } of actions) {
			for (let i = 0; i < name.length; i++) {
				const ch = name[i];
				if (/[a-zA-Z]/.test(ch) && !assigned.some((c) => c.toLowerCase() == ch.toLowerCase())) {
					assigned.push(ch);
					continue actions;
				}
			}
			assigned.push('');
		}
	return assigned;
}

function renderDiagnostic(view: EditorView, diagnostic: Diagnostic, inPanel: boolean) {
	const keys = inPanel ? assignKeys(diagnostic.actions) : [];
	return elt(
		'li',
		{
			class: `cm-diagnostic cm-diagnostic-${diagnostic.severity}${diagnostic.markClass ? ` ${diagnostic.markClass}` : ''}`,
		},
		elt('span', { class: 'cm-diagnosticTitle' }, diagnostic.title),
		elt(
			'span',
			{ class: 'cm-diagnosticText' },
			diagnostic.renderMessage ? diagnostic.renderMessage(view) : diagnostic.message,
		),
		elt(
			'span',
			{ class: 'cm-diagnosticActionCont' },
			diagnostic.actions?.map((action, i) => {
				let fired = false;
				const click = (e: Event) => {
					e.preventDefault();
					if (fired) return;
					fired = true;
					const found = findDiagnostic(view.state.field(lintState).diagnostics, diagnostic);
					if (found) action.apply(view, found.from, found.to);
				};
				const { name, title } = action;
				const keyIndex = keys[i] ? name.indexOf(keys[i]) : -1;
				const nameElt =
					keyIndex < 0
						? name
						: [
								name.slice(0, keyIndex),
								elt('u', name.slice(keyIndex, keyIndex + 1)),
								name.slice(keyIndex + 1),
							];
				return elt(
					'button',
					{
						type: 'button',
						class: 'cm-diagnosticAction',
						onclick: click,
						onmousedown: click,
						'aria-label': ` ${title}${keyIndex < 0 ? '' : ` (access key "${keys[i]})"`}.`,
					},
					nameElt,
				);
			}),
		),
		elt('div', { class: 'cm-diagnosticRow' }, [
			diagnostic.ignore &&
				elt(
					'div',
					{
						class: 'cm-diagnosticIgnore',
						onclick: (e: MouseEvent) => {
							e.preventDefault();
							if (diagnostic.ignore) {
								diagnostic.ignore();
							}
						},
					},
					'Ignore Diagnostic',
				),
			diagnostic.disable &&
				elt(
					'div',
					{
						class: 'cm-diagnosticDisable',
						onclick: (e: MouseEvent) => {
							e.preventDefault();
							if (diagnostic.disable) {
								diagnostic.disable();
							}
						},
						title: `Disable ${diagnostic.source}`,
					},
					'Disable Rule',
				),
		]),
	);
}

class DiagnosticWidget extends WidgetType {
	constructor(readonly diagnostic: Diagnostic) {
		super();
	}

	eq(other: DiagnosticWidget) {
		return other.diagnostic == this.diagnostic;
	}

	toDOM() {
		return elt('span', {
			class: `cm-lintPoint cm-lintPoint-${this.diagnostic.severity}${this.diagnostic.markClass ? ` ${this.diagnostic.markClass}` : ''}`,
		});
	}
}

function svg(content: string, attrs = `viewBox="0 0 40 40"`) {
	return `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${encodeURIComponent(content)}</svg>')`;
}

function underline(color: string) {
	return svg(
		`<path d="m0 2.5 l2 -1.5 l1 0 l2 1.5 l1 0" stroke="${color}" fill="none" stroke-width="1"/>`,
		`width="6" height="3"`,
	);
}

/// Harper Plus: Grammarly-style categories. Red is correctness, blue clarity, green engagement,
/// purple delivery.
const UNDERLINE_COLORS: Record<string, string> = {
	Agreement: '#e5484d',
	BoundaryError: '#e5484d',
	Capitalization: '#e5484d',
	Eggcorn: '#e5484d',
	Grammar: '#e5484d',
	Malapropism: '#e5484d',
	Punctuation: '#e5484d',
	Spelling: '#e5484d',
	Typo: '#e5484d',
	Readability: '#4a7cf0',
	Redundancy: '#4a7cf0',
	Repetition: '#4a7cf0',
	WordOrder: '#4a7cf0',
	WordChoice: '#15a46b',
	Enhancement: '#15a46b',
	Style: '#15a46b',
	Usage: '#8a5cf5',
	Nonstandard: '#8a5cf5',
	Regionalism: '#8a5cf5',
	Formatting: '#8a5cf5',
	Miscellaneous: '#8a5cf5',
};

const lintKindRangeThemeStraight = Object.fromEntries(
	Object.keys(LINT_KIND_COLORS).map((lintKind) => {
		const color = UNDERLINE_COLORS[lintKind] ?? '#4a7cf0';
		return [
			`.cm-lintRange.harper-lintRange-${lintKind}.harper-web-style`,
			{
				backgroundImage: 'none',
				boxShadow: `inset 0 -2px 0 ${color}b3`,
				backgroundColor: `${color}14`,
			},
		];
	}),
);

const lintKindRangeThemeSquiggly = Object.fromEntries(
	Object.keys(LINT_KIND_COLORS).map((lintKind) => {
		const color = UNDERLINE_COLORS[lintKind] ?? '#4a7cf0';
		return [
			`.cm-lintRange.harper-lintRange-${lintKind}.harper-squiggly-style`,
			{
				backgroundImage: 'none',
				textDecoration: `underline ${color}b3`,
				textDecorationThickness: '2px',
				textUnderlineOffset: '4px',
				textDecorationSkipInk: 'none',
			},
		];
	}),
);

const lintKindDiagnosticTheme = Object.fromEntries(
	Object.entries(LINT_KIND_COLORS).map(([lintKind, color]) => [
		`.cm-diagnostic.harper-lintRange-${lintKind} .cm-diagnosticTitle`,
		{ boxShadow: `inset 0 -2px ${color}` },
	]),
);

const lintKindPointTheme = Object.fromEntries(
	Object.entries(LINT_KIND_COLORS).map(([lintKind, color]) => [
		`.cm-lintPoint.harper-lintRange-${lintKind}`,
		{ '&:after': { borderBottomColor: color } },
	]),
);

const baseTheme = EditorView.baseTheme({
	'.cm-diagnostic': {
		padding: '4px',
		marginLeft: '0px',
		display: 'flex',
		flexDirection: 'column',
		whiteSpace: 'pre-wrap',
		maxHeight: 'calc(100% - var(--header-height)) !important',
	},

	'.cm-diagnosticTitle': {
		boxShadow: 'inset 0 -2px #DB2B39',
		width: 'max-content',
		fontWeight: 'bold',
	},

	'.cm-diagnosticText': {
		marginTop: '8px',
	},

	'.cm-diagnosticText p': {
		margin: '0px',
		padding: '0px',
		display: 'inline',
	},

	'.cm-diagnosticText code': {
		fontFamily: 'var(--font-monospace)',
		borderRadius: '0.25rem',
		backgroundColor: 'var(--background-secondary) !important',
		border:
			'1px solid rgb(from var(--background-secondary) calc(255 - r) calc(255 - g) calc(255 - b))',
		padding: '0.25rem',
	},

	'.cm-diagnosticActionCont': {
		display: 'flex',
		flexWrap: 'wrap',
		justifyContent: 'flex-start',
		alignItems: 'flex-start',
		alignContent: 'flex-start',
		gap: 'var(--size-4-2)',
	},

	'.cm-diagnosticRow': {
		display: 'flex',
		flexDirection: 'row',
		justifyContent: 'space-between',
	},

	'.cm-diagnosticAction': {
		font: 'inherit',
		border: 'none',
		marginTop: '8px',
		display: 'flex',
		alignItems: 'center',
		gap: 'var(--size-4-2)',
		padding: 'var(--size-4-1) var(--size-4-2)',
		cursor: 'var(--cursor)',
		fontSize: 'var(--font-ui-small)',
		borderRadius: 'var(--radius-s)',
		whiteSpace: 'nowrap',
	},

	'.cm-tooltip': {
		padding: 'var(--size-2-3) !important',
		border: '1px solid var(--background-modifier-border-hover) !important',
		backgroundColor: 'var(--background-secondary) !important',
		borderRadius: 'var(--radius-m) !important',
		boxShadow: 'var(--shadow-s) !important',
		zIndex: 'var(--layer-menu) !important',
		userSelect: 'none !important',
		overflow: 'hidden !important',
	},

	'.cm-diagnosticSource': {
		fontSize: '70%',
		opacity: 0.7,
	},

	'.cm-diagnosticIgnore': {
		padding: 'var(--size-4-1) 0px',
		fontSize: 'var(--font-ui-small)',
	},

	'.cm-diagnosticIgnore:hover': {
		textDecoration: 'underline',
	},

	'.cm-diagnosticDisable': {
		padding: 'var(--size-4-1) 0px',
		fontSize: 'var(--font-ui-small)',
	},

	'.cm-diagnosticDisable:hover': {
		textDecoration: 'underline',
	},

	'.cm-lintRange': {
		paddingBottom: '0.7px',
	},

	'.cm-lintRange-error.harper-web-style': {
		borderBottom: '2px solid #dd1111',
		backgroundColor: '#dd111122',
	},
	'.cm-lintRange-warning.harper-web-style': {
		borderBottom: '2px solid #ffa500',
		backgroundColor: '#ffa50022',
	},
	'.cm-lintRange-info.harper-web-style': {
		borderBottom: '2px solid #999999',
		backgroundColor: '#99999922',
	},
	'.cm-lintRange-hint.harper-web-style': {
		borderBottom: '2px solid #6666dd',
		backgroundColor: '#6666dd22',
	},

	'.cm-lintRange-error.harper-squiggly-style': {
		backgroundImage: underline('#d11'),
		backgroundPosition: 'left bottom',
		backgroundRepeat: 'repeat-x',
	},
	'.cm-lintRange-warning.harper-squiggly-style': {
		backgroundImage: underline('orange'),
		backgroundPosition: 'left bottom',
		backgroundRepeat: 'repeat-x',
	},
	'.cm-lintRange-info.harper-squiggly-style': {
		backgroundImage: underline('#999'),
		backgroundPosition: 'left bottom',
		backgroundRepeat: 'repeat-x',
	},
	'.cm-lintRange-hint.harper-squiggly-style': {
		backgroundImage: underline('#66d'),
		backgroundPosition: 'left bottom',
		backgroundRepeat: 'repeat-x',
	},

	...lintKindRangeThemeStraight,
	...lintKindRangeThemeSquiggly,
	'.cm-lintRange-active': { backgroundColor: '#ffdd9980' },

	'.cm-tooltip-lint': {
		padding: 0,
		margin: 0,
	},

	'.cm-tooltip:has(> .cm-tooltip-lint)': {
		border: 'none !important',
		background: 'transparent !important',
		boxShadow: 'none !important',
	},
	'.hp-active-sentence': { backgroundColor: 'rgba(74,124,240,0.13)' },
	'.hp-active-word': { boxShadow: 'inset 0 -2px 0 #4a7cf0' },
	'.hp-cluster-context': { color: 'var(--text-muted, #6b7280)' },
	'.hp-card': {
		listStyle: 'none',
		width: '360px',
		maxWidth: '90vw',
		padding: '14px 18px 8px !important',
		margin: '0 0 6px 0 !important',
		borderRadius: '10px',
		background: 'var(--background-primary, #fff)',
		color: 'var(--text-normal, #1f2328)',
		border: '1px solid var(--background-modifier-border, #e5e7eb)',
		boxShadow: '0 6px 24px rgba(0,0,0,0.14)',
		whiteSpace: 'normal !important',
		fontSize: 'var(--font-text-size, 16px)',
		display: 'flex',
		flexDirection: 'column',
		gap: '6px',
	},
	'.hp-card-header': {
		fontSize: '0.82em',
		color: 'var(--text-muted, #6b7280)',
		letterSpacing: '0.01em',
	},
	'.hp-card-message': {
		fontSize: '0.9em',
		color: 'var(--text-muted, #6b7280)',
		lineHeight: '1.45',
	},
	'.hp-card-message p': { margin: 0 },
	'.hp-card-body': {
		display: 'flex',
		flexDirection: 'column',
		gap: '2px',
	},
	'.hp-suggestion, .harper-plus-ai-rewrite': {
		all: 'unset',
		display: 'block',
		cursor: 'pointer',
		fontSize: '1.12em',
		lineHeight: '1.5',
		padding: '4px 6px',
		margin: '0 -6px',
		borderRadius: '6px',
		whiteSpace: 'normal',
		color: 'var(--text-normal, #1f2328)',
	},
	'.hp-suggestion:hover, .harper-plus-ai-rewrite:hover': {
		background: 'var(--background-modifier-hover, #f3f4f6)',
	},
	'.harper-plus-ai-alt .harper-plus-ai-rewrite': { fontSize: '1em' },
	'.hp-card-rows': {
		display: 'flex',
		flexDirection: 'column',
		marginTop: '4px',
	},
	'.hp-row': {
		display: 'flex',
		alignItems: 'center',
		gap: '10px',
		padding: '6px 6px',
		margin: '0 -6px',
		borderRadius: '6px',
		cursor: 'pointer',
		color: 'var(--text-muted, #6b7280)',
		fontSize: '0.95em',
	},
	'.hp-row:hover': {
		background: 'var(--background-modifier-hover, #f3f4f6)',
		color: 'var(--text-normal, #1f2328)',
	},
	'.hp-row-icon': { display: 'inline-flex', width: '18px', justifyContent: 'center' },
	'.hp-row-small': { fontSize: '0.85em', padding: '4px 6px' },
	'.hp-card-more': {
		display: 'flex',
		flexDirection: 'column',
		gap: '6px',
		paddingTop: '6px',
		borderTop: '1px solid var(--background-modifier-border, #e5e7eb)',
	},
	'.harper-plus-ai, .harper-plus-ai-alt': {
		display: 'flex',
		flexDirection: 'column',
		gap: '2px',
	},
	'.harper-plus-ai-label': {
		fontSize: '0.8em',
		color: 'var(--text-muted, #6b7280)',
		marginTop: '2px',
	},
	'.harper-plus-diff-del': {
		color: '#d93838',
		textDecoration: 'line-through',
		textDecorationColor: '#d93838',
		backgroundColor: '#d9383814',
	},
	'.harper-plus-diff-ins': {
		color: '#4a6ee0',
		fontWeight: '600',
		textDecoration: 'none',
		backgroundColor: '#4a6ee014',
	},
	'.harper-plus-ai-loading, .harper-plus-ai-error': {
		fontSize: '0.85em',
		opacity: '0.75',
		fontStyle: 'italic',
	},
	'.harper-plus-ai-tones': {
		display: 'flex',
		flexWrap: 'wrap',
		alignItems: 'center',
		gap: '4px',
		marginTop: '2px',
	},
	'.harper-plus-ai-tones-label': {
		fontSize: '0.8em',
		opacity: '0.7',
	},
	'.harper-plus-ai-chip': {
		fontSize: '0.78em',
		padding: '1px 8px',
		height: 'auto',
		borderRadius: '999px',
		cursor: 'pointer',
	},
	'.harper-plus-ai-chip.is-active': {
		background: '#8a5cf5',
		color: 'white',
	},

	'.cm-lintPoint': {
		position: 'relative',

		'&:after': {
			content: '""',
			position: 'absolute',
			bottom: 0,
			left: '-2px',
			borderLeft: '3px solid transparent',
			borderRight: '3px solid transparent',
			borderBottom: '4px solid #d11',
		},
	},

	'.cm-lintPoint-warning': {
		'&:after': { borderBottomColor: 'orange' },
	},
	'.cm-lintPoint-info': {
		'&:after': { borderBottomColor: '#999' },
	},
	'.cm-lintPoint-hint': {
		'&:after': { borderBottomColor: '#66d' },
	},
	...lintKindPointTheme,
	...lintKindDiagnosticTheme,

	'.cm-panel.cm-panel-lint': {
		position: 'relative',
		'& ul': {
			maxHeight: '100px',
			overflowY: 'auto',
			'& [aria-selected]': {
				backgroundColor: '#ddd',
				'& u': { textDecoration: 'underline' },
			},
			'&:focus [aria-selected]': {
				background_fallback: '#bdf',
				backgroundColor: 'Highlight',
				color_fallback: 'white',
				color: 'HighlightText',
			},
			'& u': { textDecoration: 'none' },
			padding: 0,
			margin: 0,
		},
		'& [name=close]': {
			position: 'absolute',
			top: '0',
			right: '2px',
			background: 'inherit',
			border: 'none',
			font: 'inherit',
			padding: 0,
			margin: 0,
		},
	},
});

const commandTooltipField = StateField.define<readonly Tooltip[]>({
	create(state) {
		const { commandTooltip } = state.field(lintState);
		return commandTooltip
			? [
					createLintTooltip(
						state,
						[commandTooltip.diagnostic],
						commandTooltip.from,
						commandTooltip.to,
						'keyboard',
					),
				]
			: [];
	},
	update(_tooltips, tr) {
		const { commandTooltip } = tr.state.field(lintState);
		return commandTooltip
			? [
					createLintTooltip(
						tr.state,
						[commandTooltip.diagnostic],
						commandTooltip.from,
						commandTooltip.to,
						'keyboard',
					),
				]
			: [];
	},
	provide: (f) => showTooltip.computeN([f], (state) => state.field(f)),
});

/// Harper Plus: while a suggestion card is open, the sentence it rewrites gets a light highlight
/// and its edited words a stronger underline, like Grammarly.
export type ActiveHighlight = {
	sentence: { from: number; to: number };
	words: { from: number; to: number }[];
};
export const setActiveHighlight = StateEffect.define<ActiveHighlight | null>();

const activeHighlightField = StateField.define<DecorationSet>({
	create() {
		return Decoration.none;
	},
	update(value, tr) {
		value = value.map(tr.changes);
		for (const e of tr.effects) {
			if (!e.is(setActiveHighlight)) continue;
			if (e.value == null) {
				value = Decoration.none;
				continue;
			}
			const len = tr.state.doc.length;
			const ranges = [
				Decoration.mark({ class: 'hp-active-sentence' }).range(
					Math.min(e.value.sentence.from, len),
					Math.min(e.value.sentence.to, len),
				),
				...e.value.words
					.filter((w) => w.to > w.from && w.to <= len)
					.map((w) => Decoration.mark({ class: 'hp-active-word' }).range(w.from, w.to)),
			].filter((r) => r.from < r.to);
			value = Decoration.set(ranges, true);
		}
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

/// Shows the highlight now and clears it once `dom` leaves the page (the card closed).
const shownHighlight = new WeakMap<EditorView, { key: string; dom: HTMLElement }>();

/// Shows the highlight and clears it once `dom` leaves the page (the card closed).
/// Dispatching recreates keyboard tooltips (and so the card), so identical requests are ignored;
/// without that guard the card and the highlight would re-render each other forever.
export function showActiveHighlight(view: EditorView, dom: HTMLElement, value: ActiveHighlight) {
	const key = JSON.stringify(value);
	const current = shownHighlight.get(view);
	if (current?.key === key) {
		current.dom = dom;
		return;
	}
	const entry = { key, dom };
	shownHighlight.set(view, entry);
	requestAnimationFrame(() => {
		if (shownHighlight.get(view) !== entry) return;
		try {
			view.dispatch({ effects: setActiveHighlight.of(value) });
		} catch {
			return;
		}
		const timer = setInterval(() => {
			if (shownHighlight.get(view) !== entry) {
				clearInterval(timer);
				return;
			}
			if (entry.dom.isConnected) return;
			clearInterval(timer);
			shownHighlight.delete(view);
			try {
				view.dispatch({ effects: setActiveHighlight.of(null) });
			} catch {
				// The view was destroyed.
			}
		}, 300);
	});
}

const lintExtensions = [
	activeHighlightField,
	tooltips({
		position: 'absolute',
		tooltipSpace: (view) => {
			const rect = view.dom.getBoundingClientRect();
			return {
				top: rect.top,
				left: rect.left,
				bottom: rect.bottom,
				right: rect.right,
			};
		},
	}),
	lintState,
	commandTooltipField,
	EditorView.domEventHandlers({
		mousedown(event, view) {
			const { commandTooltip, selected } = view.state.field(lintState);
			if (!commandTooltip && !selected) return false;
			const target = event.target as HTMLElement | null;
			if (target?.closest('.cm-tooltip')) return false;
			view.dispatch({
				effects: [setCommandTooltipEffect.of(null), movePanelSelection.of(null)],
			});
			return false;
		},
	}),
	hoverTooltip(lintTooltip, { hideOn: hideTooltip }),
	baseTheme,
];

/// Iterate over the marked diagnostics for the given editor state,
/// calling `f` for each of them. Note that, if the document changed
/// since the diagnostics were created, the `Diagnostic` object will
/// hold the original outdated position, whereas the `to` and `from`
/// arguments hold the diagnostic's current position.
export function forEachDiagnostic(
	state: EditorState,
	f: (d: Diagnostic, from: number, to: number) => void,
) {
	const lState = state.field(lintState, false);
	if (lState?.diagnostics.size)
		for (let iter = RangeSet.iter([lState.diagnostics]); iter.value; iter.next())
			f(iter.value.spec.diagnostic, iter.from, iter.to);
}

function collectDiagnostics(diagnostics: DecorationSet): SelectedDiagnostic[] {
	const all: SelectedDiagnostic[] = [];
	diagnostics.between(0, 1e9, (from, to, { spec }) => {
		all.push(new SelectedDiagnostic(from, to, spec.diagnostic));
	});
	return all;
}

function selectedIndexOf(all: readonly SelectedDiagnostic[], selected: SelectedDiagnostic) {
	return all.findIndex(
		(d) => d.from === selected.from && d.to === selected.to && d.diagnostic === selected.diagnostic,
	);
}

function getDiagnosticForTooltipRange(
	diagnostics: DecorationSet,
	from: number,
	to: number,
): SelectedDiagnostic | null {
	let found: SelectedDiagnostic | null = null;
	diagnostics.between(from, to, (dFrom, dTo, { spec }) => {
		if (dFrom <= to && dTo >= from) {
			found = new SelectedDiagnostic(dFrom, dTo, spec.diagnostic);
			return false;
		}
	});
	return found;
}

function getActiveTooltipMatch(view: EditorView): SelectedDiagnostic | null {
	const lState = view.state.field(lintState, false);
	if (!lState) return null;
	if (lState.commandTooltip) {
		return lState.commandTooltip;
	}

	const active = view.state.facet(showTooltip) as
		| readonly ((Tooltip & HarperTooltipMeta) | null)[]
		| null;
	if (!active) return null;
	for (const tooltip of active) {
		if (!tooltip || tooltip.harperLint !== true) continue;
		const from = tooltip.pos;
		const to = tooltip.end ?? from;
		const matched = getDiagnosticForTooltipRange(lState.diagnostics, from, to);
		if (matched) return matched;
	}
	return null;
}

function getMappedDiagnostic(view: EditorView, diagnostic: Diagnostic): SelectedDiagnostic | null {
	const lState = view.state.field(lintState, false);
	if (!lState) return null;
	return findDiagnostic(lState.diagnostics, diagnostic);
}

function getSuggestionActions(diagnostic: Diagnostic): readonly Action[] {
	return (diagnostic.actions ?? []).filter((action) => action.kind !== 'dictionary');
}

function getDictionaryAction(diagnostic: Diagnostic): Action | null {
	for (const action of diagnostic.actions ?? []) {
		if (action.kind === 'dictionary') return action;
	}
	return null;
}

function clearKeyboardFocus(view: EditorView): boolean {
	const lState = view.state.field(lintState, false);
	if (!lState || (!lState.commandTooltip && !lState.selected)) return false;
	view.dispatch({
		selection: { anchor: view.state.selection.main.to },
		effects: [movePanelSelection.of(null), setCommandTooltipEffect.of(null)],
	});
	return true;
}

function hideVisibleLintTooltip(view: EditorView) {
	view.dispatch({
		effects: [setCommandTooltipEffect.of(null)],
	});
}

export function canNavigateDiagnostics(view: EditorView): boolean {
	const lState = view.state.field(lintState, false);
	return Boolean(lState?.diagnostics.size);
}

export function navigateDiagnostic(view: EditorView, direction: 'next' | 'previous'): boolean {
	const lState = view.state.field(lintState, false);
	if (!lState?.diagnostics.size) return false;
	const all = collectDiagnostics(lState.diagnostics);
	if (!all.length) return false;

	let target: SelectedDiagnostic | null = null;
	if (lState.selected) {
		const index = selectedIndexOf(all, lState.selected);
		if (index >= 0) {
			target =
				direction === 'next'
					? all[(index + 1) % all.length]
					: all[(index - 1 + all.length) % all.length];
		}
	}

	if (!target) {
		const cursor = view.state.selection.main.head;
		if (direction === 'next') {
			target = all.find((d) => d.from > cursor) ?? all[0];
		} else {
			target = [...all].reverse().find((d) => d.to < cursor) ?? all[all.length - 1];
		}
	}

	view.dispatch({
		selection: { anchor: target.from, head: target.to },
		effects: [movePanelSelection.of(target), setCommandTooltipEffect.of(target)],
	});
	return true;
}

export function canApplySuggestionFromVisibleTooltip(view: EditorView, index: number): boolean {
	const matched = getActiveTooltipMatch(view);
	if (!matched) return false;
	return getSuggestionActions(matched.diagnostic).length >= index;
}

export function applySuggestionFromVisibleTooltip(view: EditorView, index: number): boolean {
	const matched = getActiveTooltipMatch(view);
	if (!matched) return false;
	const action = getSuggestionActions(matched.diagnostic)[index - 1];
	if (!action) return false;
	const mapped = getMappedDiagnostic(view, matched.diagnostic) ?? matched;
	action.apply(view, mapped.from, mapped.to);
	hideVisibleLintTooltip(view);
	clearKeyboardFocus(view);
	return true;
}

export function canAddWordToDictionaryFromVisibleTooltip(view: EditorView): boolean {
	const matched = getActiveTooltipMatch(view);
	if (!matched) return false;
	return Boolean(getDictionaryAction(matched.diagnostic));
}

export function addWordToDictionaryFromVisibleTooltip(view: EditorView): boolean {
	const matched = getActiveTooltipMatch(view);
	if (!matched) return false;
	const action = getDictionaryAction(matched.diagnostic);
	if (!action) return false;
	const mapped = getMappedDiagnostic(view, matched.diagnostic) ?? matched;
	action.apply(view, mapped.from, mapped.to);
	hideVisibleLintTooltip(view);
	clearKeyboardFocus(view);
	return true;
}

export function canIgnoreVisibleTooltipDiagnostic(view: EditorView): boolean {
	const matched = getActiveTooltipMatch(view);
	if (!matched) return false;
	return typeof matched.diagnostic.ignore === 'function';
}

export function ignoreVisibleTooltipDiagnostic(view: EditorView): boolean {
	const matched = getActiveTooltipMatch(view);
	if (!matched || typeof matched.diagnostic.ignore !== 'function') return false;
	void matched.diagnostic.ignore();
	hideVisibleLintTooltip(view);
	clearKeyboardFocus(view);
	return true;
}

export function canDismissFocusedLintTooltip(view: EditorView): boolean {
	const lState = view.state.field(lintState, false);
	return Boolean(lState?.commandTooltip || lState?.selected);
}

export function dismissFocusedLintTooltip(view: EditorView): boolean {
	return clearKeyboardFocus(view);
}
