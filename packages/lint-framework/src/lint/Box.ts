import type SourceElement from './SourceElement';
import type { UnpackedLint, UnpackedSuggestion } from './unpackLint';

export type Box = {
	/** Horizontal position in pixels */
	x: number;
	/** Vertical position in pixels */
	y: number;
	/** Width in pixels */
	width: number;
	/** Height in pixels */
	height: number;
};

export type LintBox = Box & {
	lint: UnpackedLint;
	source: SourceElement;
	/** Optionally provided to improve highlight rendering performance. */
	range?: Range;
	applySuggestion: (sug: UnpackedSuggestion) => void | Promise<void>;
	/** Harper Plus: replace an arbitrary span of the source (e.g. a whole sentence) with `text`. */
	applyAt?: (span: { start: number; end: number }, text: string) => void | Promise<void>;
	/** Select the lint's text in its editor, as Obsidian's "Jump to next suggestion" does. */
	selectSpan?: () => void;
	/** Harper Plus: collapse the caret at `offset` if the editor already has focus, as Obsidian's "Add to dictionary" does. */
	placeCaret?: (offset: number) => void;
	/** Harper Plus: the on-screen rectangles of an arbitrary span of the source, one per line. */
	spanRects?: (span: { start: number; end: number }) => Box[];
};

export type IgnorableLintBox = LintBox & {
	/** The rule that produced the lint */
	rule: string;
	ignoreLint?: () => Promise<void>;
};

/** Get a box that represents the screen. */
export function screenBox(): Box {
	return {
		x: 0,
		y: 0,
		width: window.innerWidth,
		height: window.innerHeight,
	};
}

export function isPointInBox(point: [number, number], box: Box) {
	const [x, y] = point;

	return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
}

/** Check if a box would be visible on the screen if drawn. */
export function isBoxInScreen(box: Box): boolean {
	const screen = screenBox();

	// If any corner is in the screen, the box is visible.
	if (isPointInBox([box.x, box.y], screen)) {
		return true;
	}

	if (isPointInBox([box.x + box.width, box.y], screen)) {
		return true;
	}

	if (isPointInBox([box.x + box.width, box.y + box.height], screen)) {
		return true;
	}

	if (isPointInBox([box.x, box.y + box.height], screen)) {
		return true;
	}

	return false;
}

export function boxesOverlap(a: Box, b: Box): boolean {
	return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export function domRectToBox(rect: DOMRect): Box {
	return {
		x: rect.x,
		y: rect.y,
		width: rect.width,
		height: rect.height,
	};
}

/**
 * Whether `inner`'s bottom edge lies within `outer`. Allows a sub-pixel slack: a range's bounding
 * rect can end a few hundred-thousandths of a pixel above its last line's rect, which would
 * otherwise drop the last line of a wrapped underline.
 */
export function isBottomEdgeInBox(inner: Box, outer: Box): boolean {
	const slack = 0.01;
	const grown = {
		x: outer.x - slack,
		y: outer.y - slack,
		width: outer.width + 2 * slack,
		height: outer.height + 2 * slack,
	};
	const leftBottom: [number, number] = [inner.x, inner.y + inner.height];
	const rightBottom: [number, number] = [inner.x + inner.width, inner.y + inner.height];
	return isPointInBox(leftBottom, grown) && isPointInBox(rightBottom, grown);
}

export function closestBox(target: Box, boxes: Box[]): number {
	const cx = target.x + target.width / 2;
	const cy = target.y + target.height / 2;

	let min = Number.POSITIVE_INFINITY;
	let idx = -1;

	for (let i = 0; i < boxes.length; i++) {
		const b = boxes[i];
		if (boxesOverlap(target, b)) return i;
		const bx = b.x + b.width / 2;
		const by = b.y + b.height / 2;
		const dist = Math.hypot(bx - cx, by - cy);
		if (dist < min) {
			min = dist;
			idx = i;
		}
	}
	return idx;
}

export function shrinkBoxToFit(inner: Box, outer: Box): Box {
	const nx = Math.max(inner.x, outer.x);
	const ny = Math.max(inner.y, outer.y);
	const rx = Math.min(inner.x + inner.width, outer.x + outer.width);
	const by = Math.min(inner.y + inner.height, outer.y + outer.height);
	return { x: nx, y: ny, width: Math.max(0, rx - nx), height: Math.max(0, by - ny) };
}

/**
 * The part of the viewport where content of `el` can be seen: the element's own client area
 * (when it clips) intersected with every ancestor that clips it.
 * Follows CSS containing blocks, so absolutely positioned editors are not clipped by static
 * ancestors and fixed ones only by the viewport.
 */
export function visibleClipBox(el: Element): Box {
	let clip = screenBox();
	let onlyPositioned = false;

	for (
		let node: Element | null = el;
		node && node !== document.body && node !== document.documentElement;
		node = node.parentElement
	) {
		const style = getComputedStyle(node);
		const clips = style.overflowX !== 'visible' || style.overflowY !== 'visible';

		if (clips && (node === el || !onlyPositioned || style.position !== 'static')) {
			const rect = node.getBoundingClientRect();
			clip = shrinkBoxToFit(clip, {
				x: rect.x + node.clientLeft,
				y: rect.y + node.clientTop,
				width: node.clientWidth,
				height: node.clientHeight,
			});
		}

		if (style.position === 'fixed') break;
		if (style.position === 'absolute') onlyPositioned = true;
		else if (style.position !== 'static') onlyPositioned = false;
	}

	return clip;
}

/**
 * Clip a lint box to what the user can see. Boxes whose bottom edge (where the underline is
 * drawn) is hidden are dropped; the rest are trimmed to `clip`.
 */
export function clipLintBox<T extends Box>(box: T, clip: Box): T | null {
	const bottom = box.y + box.height;
	if (bottom < clip.y || bottom > clip.y + clip.height) return null;
	if (box.x + box.width <= clip.x || box.x >= clip.x + clip.width) return null;
	return { ...box, ...shrinkBoxToFit(box, clip) };
}

const sourceIds = new WeakMap<object, number>();
let nextSourceId = 0;

/**
 * Identify one lint occurrence across re-renders: wrapped lints produce several boxes with the
 * same key, and context hashes alone are location-agnostic.
 */
export function lintBoxKey(box: IgnorableLintBox): string {
	let id = sourceIds.get(box.source);
	if (id == null) {
		id = nextSourceId++;
		sourceIds.set(box.source, id);
	}
	// Pieces of one split lint share its span and differ in what they underline.
	return `${id}:${box.rule}:${box.lint.span.start}:${box.lint.span.end}:${box.lint.underline?.start ?? ''}`;
}

/** Order lints the way a reader meets them: by source element in DOM order, then by offset. */
export function compareLintBoxes(a: IgnorableLintBox, b: IgnorableLintBox): number {
	if (a.source !== b.source) {
		const position = a.source.compareDocumentPosition(b.source);
		if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
		if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
	}
	return a.lint.span.start - b.lint.span.start || a.lint.span.end - b.lint.span.end;
}

/** One box per lint (the first fragment of a wrapped lint), in reading order. */
export function uniqueLintBoxes(boxes: IgnorableLintBox[]): IgnorableLintBox[] {
	const seen = new Set<string>();
	return boxes
		.filter((box) => {
			const key = lintBoxKey(box);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort(compareLintBoxes);
}
