import h from 'virtual-dom/h';
import { type Box, type IgnorableLintBox, isPointInBox, lintBoxKey, uniqueLintBoxes } from './Box';
import { nonEditableAncestor } from './domUtils';
import { getCaretPosition } from './editorUtils';
import LintCard, {
	type ActiveHighlight,
	type AiCardSection,
	canAddToDictionary,
	cardKey,
	type DiagnosticHandlers,
	keepPressFromPage,
	type LintCardActions,
} from './LintCard';
import RenderBox from './RenderBox';
import type { UnpackedSuggestion } from './unpackLint';

/** CodeMirror's default `hoverTime`, which the Obsidian plugin uses. */
const HOVER_DELAY_MS = 300;
/** CodeMirror keeps a hover tooltip open while the pointer is within this many pixels. */
const HOVER_MARGIN_PX = 4;
const NOTICE_MS = 4000;

/** Keyboard commands from the Obsidian plugin's command palette. */
export type LintCommand =
	| 'toggleAutoLint'
	| 'toggleSidebar'
	| 'ignoreAll'
	| 'next'
	| 'previous'
	| 'apply1'
	| 'apply2'
	| 'apply3'
	| 'addToDictionary'
	| 'ignore'
	| 'dismiss'
	| AiCommand;

/** The harper+ AI commands, run by the host through `runAiCommand`. */
export type AiCommand = 'aiRewrite' | 'aiDetectTone' | `aiTone:${string}`;

export type CardPopupActions = LintCardActions & {
	/** Lint again now, after something that changes the results (dictionary, ignore). */
	refresh?: () => Promise<void>;
};

type OpenCard = {
	/** Every lint shown in the card, in reading order. */
	keys: string[];
	/** The fragment the card is anchored to (a wrapped lint has one box per line). */
	anchorKey: string;
	anchorFragment: number;
	/** Opened by a click or a command: stays until dismissed rather than following the pointer. */
	pinned: boolean;
	/** The text the lints were computed from. A different text means the user edited it. */
	sourceText: string;
	/** Cards (by `cardKey`) whose "See more" section is open. */
	expanded: string[];
	/** AI sections built for this card (by `cardKey`), kept so re-renders reuse the same nodes. */
	ai: Map<string, AiCardSection | null>;
	/** The sentence an AI section is about, highlighted while the card is open. */
	highlight?: { source: Node; key: string; value: ActiveHighlight };
};

/** The documents of the frames around this one. Cross-origin ones cannot be listened to. */
function ancestorDocuments(): Document[] {
	const documents: Document[] = [];
	for (let frame: Window = window; frame !== frame.parent; ) {
		frame = frame.parent;
		try {
			documents.push(frame.document);
		} catch {
			// An inaccessible document can have an accessible ancestor.
		}
	}
	return documents;
}

function inflate(box: Box, by: number): Box {
	return { x: box.x - by, y: box.y - by, width: box.width + by * 2, height: box.height + by * 2 };
}

/**
 * Opens the Obsidian-style lint card. Hovering a highlight for 300 ms or clicking it opens the
 * card; a hover-opened card closes when the pointer leaves the highlight and the card. Lints that
 * overlap at the pointer are listed together, as in Obsidian.
 */
export default class CardPopupHandler {
	private boxes: IgnorableLintBox[] = [];
	/** Every lint box, including ones scrolled out of their editor, for next/previous. */
	private navigable: IgnorableLintBox[] = [];
	private boundSources = new Set<EventTarget>();
	private open: OpenCard | undefined;
	/** Outer frames listened to while a card is open, kept exactly for cleanup. */
	private outerDocuments: Document[] | undefined;
	private hoverEnabled = true;
	private pending:
		| { point: [number, number]; movedAt: number; timer: ReturnType<typeof setTimeout> }
		| undefined;
	private notice: { text: string; timer: ReturnType<typeof setTimeout> } | undefined;
	private renderBox: RenderBox;
	private readonly actions: CardPopupActions;
	private readonly onOpenChange: (keys: string[]) => void;

	constructor(actions: CardPopupActions, onOpenChange: (keys: string[]) => void = () => {}) {
		this.actions = actions;
		this.onOpenChange = onOpenChange;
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

	public setOpenSuggestionsOnHover(enabled: boolean): void {
		this.hoverEnabled = enabled;
		if (!enabled) this.cancelPending();
	}

	/** The lints shown in the open card, for the error panel. */
	public openKeys(): string[] {
		return this.open?.keys ?? [];
	}

	public showNotice(text: string, duration = NOTICE_MS) {
		if (this.notice) clearTimeout(this.notice.timer);
		this.notice = {
			text,
			timer: setTimeout(() => {
				this.notice = undefined;
				this.render();
			}, duration),
		};
		this.render();
	}

	private boxesAt(point: [number, number], path: EventTarget[]): IgnorableLintBox[] {
		return this.boxes.filter((box) => path.includes(box.source) && isPointInBox(point, box));
	}

	private openAt(hits: IgnorableLintBox[], anchor: IgnorableLintBox, pinned: boolean) {
		const keys = uniqueLintBoxes(hits).map(lintBoxKey);
		const anchorKey = lintBoxKey(anchor);
		const anchorIndex = this.boxes.indexOf(anchor);
		const anchorFragment =
			anchorIndex < 0
				? 0
				: this.boxes.slice(0, anchorIndex).filter((box) => lintBoxKey(box) === anchorKey).length;
		const same =
			this.open && this.open.anchorKey === anchorKey && this.open.keys.join('|') === keys.join('|');
		const expanded = same ? this.open!.expanded : [];
		this.open = {
			keys,
			anchorKey,
			anchorFragment,
			pinned,
			sourceText: anchor.lint.source,
			expanded,
			ai: same ? this.open!.ai : new Map(),
		};
		this.render();
		if (!same) this.onOpenChange(keys);
	}

	public close = () => {
		this.cancelPending();
		if (!this.open) return;
		this.open = undefined;
		this.render();
		this.onOpenChange([]);
	};

	/** Obsidian's "See more" / "See less" row. */
	private toggleMore = (key: string) => {
		if (!this.open) return;
		const { expanded } = this.open;
		this.open.expanded = expanded.includes(key)
			? expanded.filter((k) => k !== key)
			: [...expanded, key];
		this.render();
	};

	private cancelPending = () => {
		if (!this.pending) return;
		clearTimeout(this.pending.timer);
		this.pending = undefined;
	};

	private onSourcePointerMove = (event: PointerEvent) => {
		if (!this.hoverEnabled || event.buttons !== 0 || event.pointerType === 'touch') {
			this.cancelPending();
			return;
		}
		const path = event.composedPath();
		if (path.includes(this.renderBox.getShadowHost())) return;
		const point: [number, number] = [event.x, event.y];
		const hits = this.boxesAt(point, path);
		if (hits.length === 0) {
			this.cancelPending();
			return;
		}
		const keys = uniqueLintBoxes(hits).map(lintBoxKey).join('|');
		if (this.open && this.open.keys.join('|') === keys) {
			this.cancelPending();
			return;
		}
		if (this.pending) {
			// Like CodeMirror's hoverTooltip, the card opens once the pointer has rested for the delay.
			this.pending.point = point;
			this.pending.movedAt = performance.now();
			return;
		}
		this.pending = { point, movedAt: performance.now(), timer: this.armHover(HOVER_DELAY_MS) };
	};

	private armHover(ms: number): ReturnType<typeof setTimeout> {
		return setTimeout(() => {
			const pending = this.pending;
			if (!pending) return;
			const rested = performance.now() - pending.movedAt;
			if (rested < HOVER_DELAY_MS) {
				pending.timer = this.armHover(HOVER_DELAY_MS - rested);
				return;
			}
			this.pending = undefined;
			const now = this.boxes.filter((box) => isPointInBox(pending.point, box));
			if (now.length === 0 || !this.hoverEnabled) return;
			this.openAt(now, now[0], false);
		}, ms);
	}

	private onSourcePointerLeave = () => this.cancelPending();

	private onSourcePointerDown = (event: PointerEvent) => {
		const path = event.composedPath();
		if (path.includes(this.renderBox.getShadowHost())) return;
		this.cancelPending();
		const hits = this.boxesAt([event.x, event.y], path);
		if (hits.length > 0) {
			this.openAt(hits, hits[0], true);
		} else {
			this.close();
		}
	};

	/** Close a hover-opened card once the pointer is away from both the lint and the card. */
	private onDocumentPointerMove = (event: PointerEvent) => {
		if (!this.open || this.open.pinned) return;
		const path = event.composedPath();
		const point: [number, number] = [event.x, event.y];
		const card = this.cardElement();
		if (path.includes(this.renderBox.getShadowHost()) && card) return;
		if (card && isPointInBox(point, inflate(card.getBoundingClientRect(), HOVER_MARGIN_PX))) return;
		const keys = new Set(this.open.keys);
		const overLint = this.boxes.some(
			(box) => keys.has(lintBoxKey(box)) && isPointInBox(point, inflate(box, HOVER_MARGIN_PX)),
		);
		if (!overLint) this.close();
	};

	private onDocumentPointerDown = (event: PointerEvent) => {
		const path = event.composedPath();
		if (path.includes(this.renderBox.getShadowHost())) return;
		// Pointer-downs on a source are handled by its own listener.
		if (this.boxes.some((box) => path.includes(box.source))) return;
		this.close();
	};

	/** The card lives inside the frame, so a pointer that left the frame is away from both. */
	private onFramePointerLeave = () => {
		if (this.open && !this.open.pinned) this.close();
	};

	/** Pointer events do not cross iframe boundaries, so a card in a frame needs its own signals. */
	private syncFrameListeners(open: boolean) {
		if (window === window.parent || open === (this.outerDocuments !== undefined)) return;
		if (open) {
			this.outerDocuments = ancestorDocuments();
			for (const outer of this.outerDocuments) {
				outer.addEventListener('pointerdown', this.onDocumentPointerDown, true);
				outer.addEventListener('pointermove', this.onFramePointerLeave, true);
			}
			document.documentElement.addEventListener('pointerleave', this.onFramePointerLeave);
			window.addEventListener('blur', this.close);
			window.addEventListener('pagehide', this.close);
		} else {
			for (const outer of this.outerDocuments ?? []) {
				outer.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
				outer.removeEventListener('pointermove', this.onFramePointerLeave, true);
			}
			this.outerDocuments = undefined;
			document.documentElement.removeEventListener('pointerleave', this.onFramePointerLeave);
			window.removeEventListener('blur', this.close);
			window.removeEventListener('pagehide', this.close);
		}
	}

	private onKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape' && this.open) {
			event.preventDefault();
			this.close();
		}
	};

	private cardElement(): HTMLElement | null {
		return this.renderBox.getShadowHost().shadowRoot?.querySelector('.harper-card') ?? null;
	}

	private openBoxes(): IgnorableLintBox[] {
		if (!this.open) return [];
		const byKey = new Map(uniqueLintBoxes(this.boxes).map((box) => [lintBoxKey(box), box]));
		return this.open.keys.flatMap((key) => byKey.get(key) ?? []);
	}

	private anchorBox(): IgnorableLintBox | undefined {
		if (!this.open) return undefined;
		const fragments = this.boxes.filter((box) => lintBoxKey(box) === this.open!.anchorKey);
		return fragments[Math.min(this.open.anchorFragment, fragments.length - 1)];
	}

	/**
	 * @param boxes The boxes that can be hovered (visible in their editor).
	 * @param navigable Every box, so next/previous can reach lints scrolled out of view.
	 */
	public updateLintBoxes(boxes: IgnorableLintBox[], navigable: IgnorableLintBox[] = boxes) {
		const sources = new Set<EventTarget>(boxes.map((box) => box.source));
		for (const source of this.boundSources) {
			if (sources.has(source)) continue;
			source.removeEventListener('pointerdown', this.onSourcePointerDown as EventListener);
			source.removeEventListener('pointermove', this.onSourcePointerMove as EventListener);
			source.removeEventListener('pointerleave', this.onSourcePointerLeave);
		}
		for (const source of sources) {
			if (this.boundSources.has(source)) continue;
			source.addEventListener('pointerdown', this.onSourcePointerDown as EventListener);
			source.addEventListener('pointermove', this.onSourcePointerMove as EventListener);
			source.addEventListener('pointerleave', this.onSourcePointerLeave);
		}
		this.boundSources = sources;
		this.boxes = boxes;
		this.navigable = navigable;

		if (this.open) {
			const anchor = this.anchorBox();
			const remaining = this.openBoxes();
			// Like CodeMirror, an edit to the text closes the card.
			if (!anchor || remaining.length === 0 || anchor.lint.source !== this.open.sourceText) {
				this.close();
				return;
			}
			const keys = remaining.map(lintBoxKey);
			if (keys.length !== this.open.keys.length) {
				this.open.keys = keys;
				this.onOpenChange(keys);
			}
		}
		this.render();
	}

	public handlers(): DiagnosticHandlers {
		return {
			apply: (box, suggestion) => this.apply(box, suggestion),
			ignore: (box) => {
				this.close();
				void box.ignoreLint?.().catch(console.error);
			},
			addToDictionary: (box) => {
				this.close();
				// Obsidian moves the caret to the end of the word before adding it.
				box.placeCaret?.(box.lint.span.end);
				void Promise.resolve(this.actions.addToUserDictionary?.([box.lint.problem_text]))
					.then(() => this.actions.refresh?.())
					.catch(console.error);
			},
			disableRule: (box) => {
				this.close();
				void Promise.resolve(this.actions.setRuleEnabled?.(box.rule, false)).catch(console.error);
			},
		};
	}

	public apply(box: IgnorableLintBox, suggestion: UnpackedSuggestion) {
		this.close();
		void Promise.resolve()
			.then(() => box.applySuggestion(suggestion))
			.catch((error) => {
				console.error(error);
				this.showNotice("Harper couldn't make that change because the text changed. Try again.");
				void this.actions.refresh?.();
			});
	}

	/** Run a keyboard command. Returns whether it did anything, so the key can be consumed. */
	public runCommand(command: LintCommand): boolean {
		const handlers = this.handlers();
		const open = this.openBoxes();
		switch (command) {
			case 'next':
			case 'previous':
				return this.jump(command === 'next' ? 1 : -1);
			case 'dismiss':
				if (!this.open) return false;
				this.close();
				return true;
			case 'apply1':
			case 'apply2':
			case 'apply3': {
				const n = Number(command.slice(-1)) - 1;
				const all = open.flatMap((box) => box.lint.suggestions.map((s) => [box, s] as const));
				const choice = all[n];
				if (!choice) return false;
				this.apply(choice[0], choice[1]);
				return true;
			}
			case 'addToDictionary': {
				const box = open.find(canAddToDictionary);
				if (!box || !this.actions.addToUserDictionary) return false;
				handlers.addToDictionary(box);
				return true;
			}
			case 'ignore': {
				const box = open.find((candidate) => candidate.ignoreLint);
				if (!box) return false;
				handlers.ignore(box);
				return true;
			}
			default:
				// Page-level commands are run by LintFramework.
				return false;
		}
	}

	/**
	 * Like Obsidian's "Jump to next/previous suggestion": select the next or previous lint after the
	 * open card, or after the caret, and open its card. Wraps around.
	 */
	private jump(direction: 1 | -1): boolean {
		const ordered = uniqueLintBoxes(this.navigable);
		if (ordered.length === 0) return false;
		let index: number;
		const current = this.open
			? ordered.findIndex((box) => lintBoxKey(box) === this.open!.anchorKey)
			: -1;
		if (current >= 0) {
			index = current + direction;
		} else {
			const caret = getCaretPosition({ selectionEdge: direction === 1 ? 'end' : 'start' });
			if (caret) {
				// Reading order on screen: the first lint below or right of the caret line.
				const after = (box: Box) =>
					box.y > caret.y + caret.height / 2 ||
					(box.y + box.height > caret.y + caret.height / 2 && box.x >= caret.x);
				const firstAfter = ordered.findIndex(after);
				index =
					direction === 1
						? firstAfter < 0
							? 0
							: firstAfter
						: (firstAfter < 0 ? ordered.length : firstAfter) - 1;
			} else {
				index = direction === 1 ? 0 : ordered.length - 1;
			}
		}
		const target = ordered[(index + ordered.length) % ordered.length];
		scrollBoxIntoView(target);
		target.selectSpan?.();
		const overlapping = this.navigable.filter(
			(box) =>
				box.source === target.source &&
				box.lint.span.start < target.lint.span.end &&
				target.lint.span.start < box.lint.span.end,
		);
		this.openAt(overlapping, target, true);
		return true;
	}

	/** The AI part of a card, built once per open card (it fills itself in when results land). */
	private aiSection(box: IgnorableLintBox): AiCardSection | null {
		const open = this.open;
		if (!open || !this.actions.aiCard) return null;
		const key = cardKey(box);
		if (!open.ai.has(key)) {
			open.ai.set(
				key,
				this.actions.aiCard(
					box,
					() => {
						if (this.open === open) this.render();
					},
					(value) => {
						if (this.open !== open) return;
						const same =
							open.highlight && JSON.stringify(open.highlight.value) === JSON.stringify(value);
						if (same) return;
						open.highlight = { source: box.source, key: lintBoxKey(box), value };
						this.render();
					},
				),
			);
		}
		return open.ai.get(key) ?? null;
	}

	/**
	 * Obsidian's `hp-active-sentence` / `hp-active-word` decorations, drawn as boxes over the
	 * text since the extension cannot style the page's own text.
	 */
	private highlightNode() {
		const highlight = this.open?.highlight;
		if (!highlight) return null;
		const box =
			this.boxes.find((b) => lintBoxKey(b) === highlight.key) ??
			this.boxes.find((b) => b.source === highlight.source);
		if (!box?.spanRects) return null;
		const { sentence, words } = highlight.value;
		const rect = (r: Box, style: Record<string, string>) =>
			h(
				'div',
				{
					style: {
						position: 'fixed',
						left: `${r.x}px`,
						top: `${r.y}px`,
						width: `${r.width}px`,
						height: `${r.height}px`,
						pointerEvents: 'none',
						...style,
					},
				},
				[],
			);
		return h('div', { key: 'harper-active-highlight', className: 'hp-active-highlight' }, [
			...box
				.spanRects(sentence)
				.map((r) => rect(r, { backgroundColor: 'rgba(74,124,240,0.13)', zIndex: '4999' })),
			...words
				.filter((w) => w.end > w.start)
				.flatMap((w) => box.spanRects!(w))
				.map((r) => {
					// Obsidian's styles.css: `text-decoration: underline 3px; text-underline-offset: 5px`,
					// measured from the text baseline.
					const top = r.y + r.height - fontDescent(box.source) + 5;
					return rect(
						{ x: r.x, y: top, width: r.width, height: 3 },
						{ backgroundColor: 'rgb(74,110,224)', zIndex: '4999' },
					);
				}),
		]);
	}

	private render() {
		const host = this.renderBox.getShadowHost();
		const children = [];
		const anchor = this.anchorBox();
		const open = this.openBoxes();
		if (this.open && anchor && open.length > 0) {
			const highlight = this.highlightNode();
			if (highlight) children.push(highlight);
			children.push(
				LintCard({
					boxes: open,
					anchor,
					actions: this.actions,
					handlers: this.handlers(),
					expanded: this.open.expanded,
					toggleMore: this.toggleMore,
					aiSection: (box) => this.aiSection(box),
				}),
			);
		}
		if (this.notice) children.push(noticeNode(this.notice.text));
		this.renderBox.render(h('div', { onmousedown: keepPressFromPage }, children));

		this.syncFrameListeners(this.open !== undefined);
		const visible = children.length > 0;
		if (visible) {
			if (this.open) {
				document.addEventListener('pointerdown', this.onDocumentPointerDown, true);
				document.addEventListener('pointermove', this.onDocumentPointerMove, true);
				window.addEventListener('keydown', this.onKeyDown, true);
			}
			host.style.setProperty('visibility', 'visible', 'important');
			if (host.isConnected && !host.matches(':popover-open')) host.showPopover();
		} else {
			host.style.setProperty('visibility', 'hidden', 'important');
			if (host.isConnected && host.matches(':popover-open')) host.hidePopover();
		}
		if (!this.open) {
			document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
			document.removeEventListener('pointermove', this.onDocumentPointerMove, true);
			window.removeEventListener('keydown', this.onKeyDown, true);
		}
	}
}

let measureCanvas: HTMLCanvasElement | undefined;

/** The font descent (baseline to bottom of a line's text box) of `source`'s text. */
function fontDescent(source: Node): number {
	const el = source instanceof Element ? source : source.parentElement;
	if (!el) return 0;
	measureCanvas ??= document.createElement('canvas');
	const ctx = measureCanvas.getContext('2d');
	if (!ctx) return 0;
	ctx.font = getComputedStyle(el).font;
	return ctx.measureText('x').fontBoundingBoxDescent ?? 0;
}

/** Obsidian's `Notice`: a short message in the top-right corner. */
function noticeNode(text: string) {
	return h(
		'div',
		{
			key: 'harper-notice',
			attributes: { role: 'status' },
			style: {
				all: 'initial',
				direction: 'ltr',
				display: 'block',
				position: 'fixed',
				top: '32px',
				right: '10px',
				zIndex: '5001',
				boxSizing: 'border-box',
				width: '300px',
				maxWidth: 'calc(100vw - 20px)',
				padding: '8px 12px',
				borderRadius: '8px',
				background: 'rgba(0,0,0,0.9)',
				color: '#fafafa',
				fontFamily:
					'ui-sans-serif,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI",Roboto,sans-serif',
				fontSize: '13px',
				lineHeight: '1.3',
				whiteSpace: 'pre-line',
				pointerEvents: 'auto',
			},
		},
		text,
	);
}

/** Scroll the nearest scrollable ancestor (or the page) so the lint is comfortably on screen. */
export function scrollBoxIntoView(box: Box & { source: Node }) {
	const margin = 80;
	let scroller: Element | null =
		box.source instanceof Element ? box.source : (box.source.parentElement ?? null);
	while (scroller) {
		const style = getComputedStyle(scroller);
		if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight)
			break;
		scroller = scroller.parentElement;
	}
	const bounds = scroller
		? scroller.getBoundingClientRect()
		: { top: 0, bottom: window.innerHeight };
	let delta = 0;
	if (box.y < bounds.top + margin) delta = box.y - bounds.top - margin;
	else if (box.y + box.height > bounds.bottom - margin)
		delta = box.y + box.height - bounds.bottom + margin;
	if (delta === 0) return;
	if (scroller) scroller.scrollBy({ top: delta });
	else window.scrollBy({ top: delta });
}
