import type { ConditionalKeys, WritableKeysOf } from 'type-fest';
import { boxesOverlap, domRectToBox } from './Box';
import { cssZoom } from './domUtils';

type TextField = HTMLTextAreaElement | HTMLInputElement;

type StyleName = ConditionalKeys<
	Pick<CSSStyleDeclaration, WritableKeysOf<CSSStyleDeclaration>>,
	string
>;

/**
 * The field's computed styles that affect text layout.
 * The mirror is a child of <body>, so any inherited property missing here takes the page's
 * value, while browsers reset most of them on text fields.
 */
const COPIED_STYLES: StyleName[] = [
	'fontFamily',
	'fontSize',
	'fontWeight',
	'fontStyle',
	'fontStretch',
	'fontKerning',
	'fontSizeAdjust',
	'fontOpticalSizing',
	'fontFeatureSettings',
	'fontVariationSettings',
	'fontVariantAlternates',
	'fontVariantCaps',
	'fontVariantEastAsian',
	'fontVariantLigatures',
	'fontVariantNumeric',
	'fontVariantPosition',
	'letterSpacing',
	'wordSpacing',
	'lineHeight',
	'textTransform',
	'textAlign',
	'textAlignLast',
	'textIndent',
	'textRendering',
	'tabSize',
	'wordBreak',
	'lineBreak',
	'hyphens',
	'direction',
	'unicodeBidi',
	'writingMode',
	'paddingTop',
	'paddingRight',
	'paddingBottom',
	'paddingLeft',
	'borderTopWidth',
	'borderRightWidth',
	'borderBottomWidth',
	'borderLeftWidth',
	'overflowX',
	'overflowY',
];

/** The off-screen copy of a field that its ranges are measured in. */
type Arena = {
	mirror: HTMLDivElement;
	text: Text;
	refs: number;
	/** The field's styles as last copied, so that only changes are written to the mirror. */
	styles: Partial<Record<StyleName, string>>;
	/** Whether the styles were already copied in the current task. */
	stylesFresh: boolean;
};

/** A version of the `Range` object that works for `<textarea />` and `<input />` elements. */
export default class TextFieldRange {
	field: HTMLTextAreaElement | HTMLInputElement;
	startOffset: number;
	endOffset: number;

	// Shared arena per field to avoid repeated layout work
	private static arenas: WeakMap<TextField, Arena> = new WeakMap();

	private arena: Arena;

	/**
	 * Create a range-like object for a given text input field.
	 * @param field - A HTMLTextAreaElement or a HTMLInputElement (of type "text").
	 * @param startOffset - The starting character index.
	 * @param endOffset - The ending character index.
	 */
	constructor(
		field: HTMLTextAreaElement | HTMLInputElement,
		startOffset: number,
		endOffset: number,
	) {
		// In this case we assume the caller provided a text field
		if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) {
			throw new Error('TextFieldRange expects an HTMLTextAreaElement or HTMLInputElement');
		}
		this.field = field;
		this.startOffset = startOffset;
		this.endOffset = endOffset;
		this.arena = TextFieldRange.ensureArena(this.field);
		this.arena.refs++;
	}

	/**
	 * Creates (or reuses) an off-screen mirror element that mimics the field's styles
	 * and positions it exactly over the field.
	 */
	private static ensureArena(field: TextField): Arena {
		const existing = TextFieldRange.arenas.get(field);
		if (existing?.mirror.isConnected) return existing;
		if (existing) {
			try {
				existing.mirror.remove();
			} catch {}
			TextFieldRange.arenas.delete(field);
		}

		const mirror = document.createElement('div');
		mirror.className = 'harper-textfield-mirror';

		// Position the mirror exactly over the field.
		TextFieldRange.positionMirror(mirror, field);

		Object.assign(mirror.style, {
			boxSizing: 'border-box',
			// The border widths copied above only take effect with a visible border style.
			// Without one they compute to 0 and every range lands one border-width up and left.
			borderStyle: 'solid',
			borderColor: 'transparent',
			wordWrap: 'break-word',
			visibility: 'hidden',
			position: 'absolute',
			pointerEvents: 'none',
			// Keep page rules for plain divs from moving or resizing the mirror.
			margin: '0',
			minWidth: '0',
			maxWidth: 'none',
			minHeight: '0',
			maxHeight: 'none',
			// Style changes must land at once, or ranges are measured halfway through a transition.
			transition: 'none',
		});

		const text = document.createTextNode('');
		mirror.appendChild(text);

		// Initialize text + scroll
		text.nodeValue = field.value;
		document.body.appendChild(mirror);
		mirror.scrollTop = field.scrollTop;
		mirror.scrollLeft = field.scrollLeft;

		const arena: Arena = { mirror, text, refs: 0, styles: {}, stylesFresh: false };
		TextFieldRange.arenas.set(field, arena);
		return arena;
	}

	/**
	 * Copies the field's text styles to the mirror, since a page can restyle a field at any time.
	 * One render reads many ranges of the same field in one task, so this runs once per task.
	 */
	private static syncStyles(arena: Arena, field: TextField) {
		if (arena.stylesFresh) return;
		arena.stylesFresh = true;
		queueMicrotask(() => {
			arena.stylesFresh = false;
		});

		const computed = window.getComputedStyle(field);
		const isTextArea = field instanceof HTMLTextAreaElement;
		const styles: Arena['styles'] = {
			...Object.fromEntries(COPIED_STYLES.map((name) => [name, computed[name]])),
			// A textarea's own value, since `wrap="off"` turns wrapping off.
			whiteSpace: isTextArea ? computed.whiteSpace : 'pre',
			...(isTextArea ? { overflowX: 'auto', overflowY: 'auto' } : {}),
		};
		const changed = Object.entries(styles).filter(
			([name, value]) => arena.styles[name as StyleName] !== value,
		);
		Object.assign(arena.mirror.style, Object.fromEntries(changed));
		arena.styles = styles;
	}

	private static positionMirror(
		mirror: HTMLDivElement,
		field: HTMLTextAreaElement | HTMLInputElement,
	) {
		const fieldRect = field.getBoundingClientRect();
		const scrollTop = window.scrollY || document.documentElement.scrollTop;
		const scrollLeft = window.scrollX || document.documentElement.scrollLeft;

		// The copied styles are in the field's own CSS pixels, while its bounding rect is on
		// screen. Give the mirror the field's CSS `zoom`, so text lays out exactly as in the
		// field, and scale it for what `zoom` does not cover (`transform`, `scale`).
		// Lengths set on the mirror, `top` and `left` included, are multiplied by its zoom.
		const zoom = cssZoom(field);
		const parentZoom = cssZoom(mirror.parentElement ?? document.body);
		const width = field.offsetWidth || fieldRect.width / zoom;
		const height = field.offsetHeight || fieldRect.height / zoom;
		const scaleX = width > 0 ? fieldRect.width / (width * zoom) : 1;
		const scaleY = height > 0 ? fieldRect.height / (height * zoom) : 1;
		const scaled = Math.abs(scaleX - 1) > 0.001 || Math.abs(scaleY - 1) > 0.001;
		const zoomed = Math.abs(zoom - 1) > 0.001 || Math.abs(parentZoom - 1) > 0.001;

		Object.assign(mirror.style, {
			zoom: zoomed ? String(zoom / parentZoom) : '',
			top: `${(fieldRect.top + scrollTop) / zoom}px`,
			left: `${(fieldRect.left + scrollLeft) / zoom}px`,
			width: `${scaled || zoomed ? width : fieldRect.width}px`,
			height: `${scaled || zoomed ? height : fieldRect.height}px`,
			transform: scaled ? `scale(${scaleX}, ${scaleY})` : '',
			transformOrigin: scaled ? '0 0' : '',
		});
	}

	/**
	 * Updates the mirror to match the field as it is now.
	 */
	private syncMirror(): void {
		// Ensure styles, text, scroll, and position reflect the current field
		TextFieldRange.syncStyles(this.arena, this.field);
		this.arena.text.nodeValue = this.field.value;
		this.arena.mirror.scrollTop = this.field.scrollTop;
		this.arena.mirror.scrollLeft = this.field.scrollLeft;
		TextFieldRange.positionMirror(this.arena.mirror, this.field);
	}

	/**
	 * Returns an array of DOMRect objects corresponding to the range's visual segments.
	 * This mimics the native Range.getClientRects() method.
	 * @returns {DOMRect[]} An array of DOMRect objects.
	 */
	getClientRects(): DOMRect[] {
		this.syncMirror();

		const range = document.createRange();
		range.setStart(this.arena.text, this.startOffset);
		range.setEnd(this.arena.text, this.endOffset);

		let arr = Array.from(range.getClientRects());

		const fieldBox = domRectToBox(this.field.getBoundingClientRect());

		// Filter out rectangles that should be hidden
		arr = arr.filter((rect) => {
			const box = domRectToBox(rect);
			return boxesOverlap(box, fieldBox);
		});

		return arr;
	}

	getBoundingClientRect(): DOMRect | null {
		this.syncMirror();
		return this.arena.mirror.getBoundingClientRect();
	}

	/**
	 * Detaches (removes) the mirror element from the document.
	 */
	detach(): void {
		// Release this handle; keep the shared mirror for reuse unless the field is gone.
		this.arena.refs = Math.max(0, this.arena.refs - 1);
		// If the field is no longer in the document, clean up the arena.
		if (!document.contains(this.field)) {
			try {
				this.arena.mirror.parentNode?.removeChild(this.arena.mirror);
			} catch {}
			TextFieldRange.arenas.delete(this.field);
		}
	}
}
