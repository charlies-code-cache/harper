import type { VNode } from 'virtual-dom';
import h from 'virtual-dom/h';
import type { LintBox } from './Box';
import { composedParent, nonEditableAncestor } from './domUtils';
import {
	getCMRoot,
	getDraftRoot,
	getGhostRoot,
	getGutenbergRoot,
	getLexicalRoot,
	getMediumRoot,
	getNotionRoot,
	getP2Root,
	getPMRoot,
	getQuillJsRoot,
	getShredditComposerRoot,
	getSlateRoot,
	getTrixRoot,
} from './editorUtils';
import {
	applyGoogleDocsRenderHostStyle,
	getGoogleDocsRenderOffset,
	getGoogleDocsRenderTarget,
	isGoogleDocsSource,
	isGoogleDocsSourceSyncing,
} from './googleDocsAdapter';
import { type LintKind, lintKindUnderlineColor, lintKindWebShadowColor } from './lintKindColor';
import RenderBox, { FIXED_FRAME_MARKER_ID, type FixedFrame } from './RenderBox';
import type SourceElement from './SourceElement';

/** A class that renders highlights to a page and nothing else. Uses a virtual DOM to minimize jitter. */
export default class Highlights {
	renderBoxes: Map<SourceElement, RenderBox>;
	highlights: Map<LintKind, Highlight> | null;
	/** The `<style>` elements this instance inserted for each highlight, by element id. */
	private highlightStyles: Map<string, HTMLStyleElement> = new Map();
	/** `web` is a straight underline with a tinted background; `squiggly` is Obsidian's default. */
	private underlineStyle: UnderlineStyle = 'web';

	public setUnderlineStyle(style: UnderlineStyle) {
		if (style === this.underlineStyle) return;
		this.underlineStyle = style;
		// Rewrite the CSS Highlight API rules; overlay boxes pick the style up on the next render.
		for (const [kind, highlight] of this.highlights ?? []) {
			const style = this.highlightStyles.get(`harper-highlight-style-${kind}`);
			style?.remove();
			this.highlightStyles.delete(`harper-highlight-style-${kind}`);
			if (highlight.size > 0) this.insertHighlightStyle(`harper-${kind}`, kind);
		}
	}

	constructor() {
		this.renderBoxes = new Map();
		this.highlights = supportsCustomHighlights() ? new Map() : null;
	}

	/** Used for CSS highlight API */
	private insertHighlightStyle(tag: string, kind: LintKind) {
		// Both styles draw harper+ Obsidian's solid 3px bar; `web` adds its light blue tint.
		const textDecor = `underline ${lintKindUnderlineColor(kind)} solid 3px`;
		const backgroundColor = this.underlineStyle === 'web' ? WEB_TINT : 'transparent';

		const styleId = `harper-highlight-style-${kind}`;
		// Check for our own element rather than the id: edited content can carry an element with the
		// same id (e.g. a reply quoting a message that was sent with Harper's markup), which would
		// otherwise leave the highlight without any style.
		if (this.highlightStyles.get(styleId)?.isConnected) return;

		const style = document.createElement('style');
		style.id = styleId;
		style.textContent = `
      ::highlight(${tag}) {
        text-decoration: ${textDecor};
        text-underline-offset: 5px;
        background-color: ${backgroundColor};
      }
    `;
		document.head.appendChild(style);
		this.highlightStyles.set(styleId, style);
	}

	public renderLintBoxes(boxes: LintBox[]) {
		// Sort the lint boxes based on their source, so we can render them all together.
		const sourceToBoxes: Map<SourceElement, { boxes: LintBox[]; cpa: DOMRect | null }> = new Map();

		// Clear old highlights if they exist
		if (this.highlights) {
			for (const [_, highlight] of this.highlights) {
				highlight.clear();
			}
		}

		for (const box of boxes) {
			if (box.range && this.highlights != null) {
				let highlight = this.highlights.get(box.lint.lint_kind);

				if (highlight != null) {
					this.insertHighlightStyle(`harper-${box.lint.lint_kind}`, box.lint.lint_kind);
					highlight.add(box.range);
				} else {
					highlight = new Highlight();
					const tag = `harper-${box.lint.lint_kind}`;
					CSS.highlights.set(tag, highlight);
					this.insertHighlightStyle(tag, box.lint.lint_kind);
					highlight.add(box.range);
					this.highlights.set(box.lint.lint_kind, highlight);
				}

				continue;
			}

			let renderBox = this.renderBoxes.get(box.source);

			if (renderBox == null) {
				renderBox = new RenderBox(this.computeRenderTarget(box.source));
				this.renderBoxes.set(box.source, renderBox);
			}

			const value = sourceToBoxes.get(box.source);
			const icr = getInitialContainingRect(renderBox.getShadowHost());

			let cpa = null;

			if (cpa == null) {
				if (icr != null) {
					cpa = icr;
				}
			}

			if (value == null) {
				sourceToBoxes.set(box.source, { boxes: [box], cpa });
			} else {
				sourceToBoxes.set(box.source, { boxes: [...value.boxes, box], cpa });
			}
		}

		const updated = new Set();

		for (const [source, { boxes, cpa }] of sourceToBoxes.entries()) {
			if (isGoogleDocsSourceSyncing(source)) {
				updated.add(source);
				continue;
			}

			const renderBox = this.renderBoxes.get(source)!;

			const host = renderBox.getShadowHost();
			host.id = 'harper-highlight-host';
			const isGoogleDocs = isGoogleDocsSource(source);

			if (applyGoogleDocsRenderHostStyle(host, source)) {
				// The Google Docs adapter owns the host positioning details.
			} else if (cpa != null) {
				const hostStyle = host.style;

				hostStyle.position = 'absolute';
				hostStyle.top = '0px';
				hostStyle.left = '0px';
				hostStyle.inset = '0';
				hostStyle.pointerEvents = 'none';
				hostStyle.width = '0px';
				hostStyle.height = '0px';
				hostStyle.contain = 'none';
				hostStyle.transform = 'none';
			} else if (host.hasAttribute('style')) {
				host.removeAttribute('style');
			}

			const googleDocsRenderOffset = getGoogleDocsRenderOffset(source);
			const offset =
				googleDocsRenderOffset ?? (isGoogleDocs || cpa == null ? null : { x: cpa.x, y: cpa.y });
			const boxPosition: 'absolute' | 'fixed' = isGoogleDocs ? 'absolute' : 'fixed';

			// Lint boxes are measured in viewport pixels, but the render box lives inside the
			// source's subtree, where ancestors with `zoom`, `transform` or `scale` can move and
			// scale fixed-position content. Map the boxes through the frame we actually get.
			if (isGoogleDocs) {
				renderBox.render(this.renderTree(boxes, offset, boxPosition));
			} else {
				// The frame is measured from a marker in the previous render, so render once more
				// when it was missing or has moved since.
				const before = renderBox.measureFixedFrame();
				renderBox.render(this.renderTree(boxes, before, boxPosition));
				const after = renderBox.measureFixedFrame();
				if (after != null && !framesEqual(before, after)) {
					renderBox.render(this.renderTree(boxes, after, boxPosition));
				}
			}
			updated.add(source);
		}

		for (const [source, box] of this.renderBoxes.entries()) {
			if (!updated.has(source)) {
				if (isGoogleDocsSourceSyncing(source)) {
					continue;
				}
				box.render(h('div', {}, []));
			}
		}

		this.pruneDetachedSources();
	}

	/** Remove the render boxes for sources that aren't attached any longer. */
	private pruneDetachedSources() {
		for (const [source, box] of this.renderBoxes.entries()) {
			if (!source.isConnected) {
				box.remove();
				this.renderBoxes.delete(source);
			}
		}
	}

	private renderTree(
		boxes: LintBox[],
		frame: { x: number; y: number; scaleX?: number; scaleY?: number } | null,
		boxPosition: 'absolute' | 'fixed',
	): VNode {
		const elements = [];
		const offsetX = frame?.x ?? 0;
		const offsetY = frame?.y ?? 0;
		const scale = { x: frame?.scaleX ?? 1, y: frame?.scaleY ?? 1 };

		if (boxPosition === 'fixed') {
			elements.push(
				h(
					'div',
					{
						id: FIXED_FRAME_MARKER_ID,
						style: {
							position: 'fixed',
							left: '0px',
							top: '0px',
							width: '100px',
							height: '100px',
							visibility: 'hidden',
							pointerEvents: 'none',
						},
					},
					[],
				),
			);
		}

		for (const box of boxes) {
			const x = (box.x - offsetX) / scale.x;
			const y = (box.y - offsetY) / scale.y;
			const positionStyle =
				boxPosition === 'fixed'
					? {
							position: 'fixed',
							left: '0px',
							top: '0px',
							transform: `translate(${x}px, ${y}px)`,
						}
					: {
							position: 'absolute',
							left: `${x}px`,
							top: `${y}px`,
						};

			const boxEl = h(
				'div',
				{
					style: {
						...positionStyle,
						width: `${box.width / scale.x}px`,
						pointerEvents: 'none',
						...underlineBoxStyle(
							box.lint.lint_kind,
							box.lint.severity ?? 'error',
							this.underlineStyle,
							box.height / scale.y,
						),
					},
					id: 'harper-highlight',
					attributes: {
						'data-problem-text': box.lint.problem_text,
					},
				},
				[],
			);

			elements.push(boxEl);
		}

		return h('div', {}, elements);
	}

	/** Determines which target the render boxes should be attached to.
	 * Depends on text editor. */
	private computeRenderTarget(el: SourceElement): Node {
		const googleDocsRenderTarget = getGoogleDocsRenderTarget(el);
		if (googleDocsRenderTarget != null) {
			return googleDocsRenderTarget;
		}

		if (el.parentElement?.classList.contains('ProseMirror')) {
			return el.parentElement.parentElement!;
		}

		const queries = [
			getQuillJsRoot,
			getNotionRoot,
			getGhostRoot,
			getDraftRoot,
			getPMRoot,
			getCMRoot,
			getSlateRoot,
			getMediumRoot,
			getShredditComposerRoot,
			getLexicalRoot,
			getP2Root,
			getGutenbergRoot,
			getTrixRoot,
		];

		for (const query of queries) {
			const root = query(el);
			if (root != null) {
				return root.parentElement!;
			}
		}

		// A field placed directly in a shadow root has no parent element: render beside it there.
		return el.parentElement ? nonEditableAncestor(el.parentElement) : el.parentNode!;
	}
}

export type UnderlineStyle = 'web' | 'squiggly';

/** harper+ Obsidian's `.harper-web-style` background. */
const WEB_TINT = 'rgba(143,176,247,0.10)';
const BAR_THICKNESS = 3;
/** Obsidian's `.cm-lintRange` bottom padding, which the `web` border sits under. */
const WEB_PADDING = 0.7;
const WEB_BORDER = 2;
/** `.cm-lintRange-<severity>.harper-web-style` border colors in Obsidian's `lint.ts`. */
const WEB_BORDER_COLORS = { error: '#dd1111', info: '#999999' } as const;

/** One background layer: a solid strip of `color` from `top`, `height` tall. */
function strip(color: string, top: number, height: number): string {
	return `linear-gradient(${color}, ${color}) 0 ${top}px / 100% ${height}px no-repeat`;
}

/**
 * Overlay styles. harper+ Obsidian (`obsidianAi.ts` UNDERLINE_CSS) draws every lint, squiggly or
 * web style, as `text-decoration: underline 3px; text-underline-offset: 5px`. A box has no text,
 * so the bar is a background strip placed where that decoration lands. Measured on screen, Obsidian
 * starts the bar 4.5px below the glyph baseline; the baseline is about 0.85 of the text box height
 * down (16.2px in Gecko's 19px box for 16px text). The box grows to hold the bar.
 *
 * `web` copies the rest of Obsidian's `.harper-web-style` span, layered as it paints them under the
 * bar: 0.7px bottom padding, a 2px bottom border in the severity color, a 2px inset shadow in the
 * kind color along the bottom of the padding box, and the light blue tint over all of it.
 */
function underlineBoxStyle(
	kind: LintKind,
	severity: 'error' | 'info',
	style: UnderlineStyle,
	height: number,
): Record<string, string> {
	const barTop = 0.85 * height + 4.25;
	const layers = [strip(lintKindUnderlineColor(kind), barTop, BAR_THICKNESS)];
	let bottom = barTop + BAR_THICKNESS;
	if (style === 'web') {
		const paddingBottom = height + WEB_PADDING;
		layers.push(
			strip(WEB_BORDER_COLORS[severity], paddingBottom, WEB_BORDER),
			strip(lintKindWebShadowColor(kind), paddingBottom - WEB_BORDER, WEB_BORDER),
			strip(WEB_TINT, 0, paddingBottom + WEB_BORDER),
		);
		bottom = Math.max(bottom, paddingBottom + WEB_BORDER);
	}
	return {
		height: `${bottom}px`,
		background: layers.join(', '),
	};
}

function framesEqual(a: FixedFrame | null, b: FixedFrame): boolean {
	return (
		a != null &&
		Math.abs(a.x - b.x) < 0.5 &&
		Math.abs(a.y - b.y) < 0.5 &&
		Math.abs(a.scaleX - b.scaleX) < 0.001 &&
		Math.abs(a.scaleY - b.scaleY) < 0.001
	);
}

function getInitialContainingRect(el: HTMLElement): DOMRect | null {
	let node = composedParent(el);

	while (node && node.nodeType === 1) {
		if (isContainingBlock(node)) {
			return node.getBoundingClientRect();
		}
		node = composedParent(node);
	}

	return null;
}
/**
 * Determines whether a given element would form the containing block
 * for a descendant with `position: fixed`, based on CSS transforms,
 * filters, containment, container queries, will-change, and
 * content-visibility.
 *
 * Logs the element and the precise reason it qualifies.
 */
function isContainingBlock(el: Element): boolean {
	if (!(el instanceof Element)) {
		throw new TypeError('Expected a DOM Element');
	}

	const style = window.getComputedStyle(el);

	const filter = style.getPropertyValue('filter');
	if (filter !== 'none') {
		return true;
	}

	const backdrop = style.getPropertyValue('backdrop-filter');
	if (backdrop !== 'none') {
		return true;
	}

	const transform = style.getPropertyValue('transform');
	if (transform !== 'none') {
		return true;
	}

	const perspective = style.getPropertyValue('perspective');
	if (perspective !== 'none') {
		return true;
	}

	const contain = style.getPropertyValue('contain');
	const containMatch = contain.match(/\b(layout|paint|strict|content)\b/);
	if (containMatch) {
		return true;
	}

	const willChange = style.getPropertyValue('will-change');
	if (willChange && willChange.trim() !== 'auto') {
		const declared = willChange.split(',').map((p) => p.trim());
		const triggers = ['filter', 'backdrop-filter', 'transform', 'perspective'];
		const intersection = declared.filter((p) => triggers.includes(p));
		if (intersection.length) {
			return true;
		}
	}

	const contentVis = style.getPropertyValue('content-visibility');
	if (contentVis === 'auto') {
		return true;
	}

	return false;
}

export function supportsCustomHighlights() {
	const root = globalThis.document?.documentElement;
	const disableFlag =
		root?.getAttribute?.('data-harper-disable-css-highlights') === 'true' ||
		root?.dataset?.harperDisableCssHighlights === 'true';
	if (disableFlag) {
		return false;
	}
	const isAutomated = globalThis.navigator?.webdriver === true;
	if (isAutomated) {
		return false;
	}
	if (!('CSS' in window) || typeof CSS.supports !== 'function') return false;
	const supportsSelector = CSS.supports('selector(::highlight(__x))');
	const reg = CSS?.highlights as any;
	const hasRegistry =
		!!reg && ['get', 'set', 'has', 'delete', 'clear'].every((m) => typeof reg[m] === 'function');
	const hasCtor = typeof window.Highlight === 'function';
	let canRegister = false;
	if (hasRegistry && hasCtor) {
		try {
			const h = new Highlight();
			CSS.highlights.set('__probe__', h);
			canRegister = CSS.highlights.has('__probe__');
			CSS.highlights.delete('__probe__');
		} catch {}
	}
	return supportsSelector && hasRegistry && hasCtor && canRegister;
}
