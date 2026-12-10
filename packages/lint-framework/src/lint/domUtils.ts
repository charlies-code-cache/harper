import type { Span } from 'harper.js';
import { isBoxInScreen } from './Box';

/**
 * Turn a `NodeList` into a normal JavaScript array.
 * @param collection
 */
export function extractFromHTMLCollection(collection: HTMLCollection): Element[] {
	const elements: Element[] = [];
	for (let i = 0; i < collection.length; i++) {
		const el = collection.item(i);
		if (el) elements.push(el);
	}
	return elements;
}

/**
 * Turn a `NodeList` into a normal JavaScript array.
 * @param list
 */
export function extractFromNodeList<T extends Node>(list: NodeListOf<T>): T[] {
	const elements: T[] = [];

	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		elements.push(item);
	}

	return elements;
}

export function getNodesFromQuerySelector(element: Element, query: string) {
	return extractFromNodeList(element.querySelectorAll(query));
}

/** Get a node's closest ancestor that has `display: block`. */
export function getClosestBlockAncestor(leaf: Node, root: Element): Element | null {
	let current: Node | null = leaf;

	while (current) {
		if (current instanceof Element) {
			if (getComputedStyle(current).display === 'block') {
				return current;
			}

			if (current === root) {
				break;
			}
		}

		current = current.parentNode;
	}

	return null;
}

/**
 * Walk up from `el` to the first element that is not editable, so render boxes are never inserted
 * into the edited content itself (e.g. a designMode or contenteditable `<body>`), where they would
 * be serialized with it and trigger mutation observers watching it.
 */
export function nonEditableAncestor(el: HTMLElement): HTMLElement {
	let node: HTMLElement | null = el;

	while (node?.isContentEditable) {
		node = node.parentElement;
	}

	return node ?? el.ownerDocument.documentElement;
}

/** The parent element, stepping out of an open shadow root to its host. */
export function composedParent(node: Node): Element | null {
	const parent = node.parentNode;
	if (parent instanceof ShadowRoot) return parent.host;
	return parent instanceof Element ? parent : null;
}

/** The focused element, looking inside open shadow roots (`document.activeElement` stops at the host). */
export function deepActiveElement(doc: Document = document): Element | null {
	let active = doc.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	return active;
}

/** The node an event started on. `event.target` is retargeted to the host outside a shadow root. */
export function eventOrigin(event: Event): EventTarget | null {
	return event.composedPath()[0] ?? event.target;
}

/**
 * The effective CSS `zoom` of a node: the product of its own and its ancestors' `zoom`. Lengths
 * set on the element are multiplied by it on screen. 1 where the browser lacks `currentCSSZoom`.
 */
export function cssZoom(node: Node | null | undefined): number {
	const zoom = (node as (Element & { currentCSSZoom?: number }) | null | undefined)?.currentCSSZoom;
	return typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * Where Harper's UI hosts go. While a modal `<dialog>` is open everything outside it is inert, so a
 * card hosted on `<body>` would show but take no clicks; host it inside the topmost modal dialog
 * (the one holding focus, else the last one) instead.
 */
export function uiParent(doc: Document = document): HTMLElement {
	let modals: HTMLDialogElement[] = [];
	try {
		modals = Array.from(doc.querySelectorAll<HTMLDialogElement>('dialog:modal'));
	} catch {
		// `:modal` is not supported.
	}
	const active = doc.activeElement;
	const focused = modals.filter((dialog) => active != null && dialog.contains(active));
	const top = focused[focused.length - 1] ?? modals[modals.length - 1];
	return nonEditableAncestor(top ?? doc.body);
}

/**
 * Flatten a provided node, and its children into a single array.
 * @param node
 */
export function leafNodes(node: Node): Node[] {
	const out: Node[] = [];

	const children = extractFromNodeList(node.childNodes);

	if (children.length === 0) {
		return [node];
	}

	for (const child of children) {
		const sub = leafNodes(child);
		sub.forEach((v) => {
			out.push(v);
		});
	}

	return out;
}

const BLOCK_TAGS =
	'p, div, li, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, pre, table, section, article, figure';

/**
 * The leaves whose text a target lints, in order. A `null` entry stands for a line break.
 *
 * Normally that is every leaf. A target that holds nested blocks (an editing host whose caret
 * left the last `<p>`, so typed text lands in a bare text node beside the paragraphs) lints only
 * its own loose text: the nested blocks are targets of their own. Each run of skipped blocks
 * counts as one line break, so loose text before and after them never joins into one word.
 */
export function lintLeaves(target: Node): (Node | null)[] {
	const leaves = leafNodes(target);
	if (!(target instanceof Element) || !hasNestedBlocks(target)) {
		return leaves;
	}
	const out: (Node | null)[] = [];
	let skipped = false;
	for (const leaf of leaves) {
		if (getClosestBlockAncestor(leaf, target) !== target) {
			skipped = true;
			continue;
		}
		if (skipped && out.length > 0) out.push(null);
		skipped = false;
		out.push(leaf);
	}
	return out;
}

/** Whether `target` lints only its own loose text (see `lintLeaves`). A CodeMirror content
 * element never does: its `.cm-line` divs are its lines, not targets of their own. */
export function hasNestedBlocks(target: Node): boolean {
	return (
		target instanceof Element &&
		!target.classList.contains('cm-content') &&
		target.querySelector(BLOCK_TAGS) != null
	);
}

/** The text a contenteditable target lints, counted the way `getRangeForTextSpan` maps it back. */
export function lintText(target: HTMLElement): string {
	return hasNestedBlocks(target) ? leafText(target) : target.innerText;
}

/** The text `getRangeForTextSpan` counts in `target`, exactly as the DOM holds it (unlike innerText). */
export function leafText(target: Node): string {
	return lintLeaves(target)
		.map((leaf) =>
			leaf == null || (leaf.nodeName === 'BR' && !(leaf as Element).closest('.cm-line'))
				? '\n'
				: leaf.nodeName === 'BR'
					? ''
					: (leaf.textContent ?? ''),
		)
		.join('');
}

/**
 * Given an element and a Span of text inside it, compute the Range that represents the region of the DOM represented.
 * Accounts for `<br>` elements which `innerText` converts to newlines.
 * CodeMirror spans already exclude line breaks, so its placeholder `<br>` elements count as zero.
 * @param target
 * @param span
 */
export function getRangeForTextSpan(target: Element, span: Span): Range | null {
	const children = lintLeaves(target);

	const range = document.createRange();
	let traversed = 0;

	let startFound = false;

	for (let i = 0; i < children.length; i++) {
		const child = children[i] as HTMLElement | null;

		if (child == null) {
			traversed += 1;
			continue;
		}

		if (child.nodeName === 'BR') {
			traversed += child.closest('.cm-line') ? 0 : 1;
			continue;
		}

		const childText = child.textContent ?? '';

		if (traversed + childText.length > span.start && !startFound) {
			range.setStart(child, span.start - traversed);
			startFound = true;
		}

		if (startFound && traversed + childText.length >= span.end) {
			range.setEnd(child, span.end - traversed);
			return range;
		}

		traversed += childText?.length ?? 0;
	}

	return null;
}

/**
 * The reverse of `getRangeForTextSpan`: the text offset inside `target` of the DOM point
 * (`node`, `offset`), counted the same way (leaf text, one per `<br>` outside CodeMirror).
 */
export function getTextOffsetForPoint(target: Element, node: Node, offset: number): number | null {
	if (!target.contains(node)) return null;
	const point = document.createRange();
	point.setStart(node, offset);
	point.collapse(true);

	let traversed = 0;
	for (const child of lintLeaves(target)) {
		if (child == null) {
			traversed += 1;
			continue;
		}
		if (child === node && child.nodeType === Node.TEXT_NODE) return traversed + offset;
		if (point.comparePoint(child, 0) >= 0) return traversed;
		if (child.nodeName === 'BR') {
			traversed += (child as Element).closest('.cm-line') ? 0 : 1;
			continue;
		}
		traversed += child.textContent?.length ?? 0;
	}
	return traversed;
}

const sharedRange: Range | null = typeof document !== 'undefined' ? document.createRange() : null;

/** Check if a node represents a heading (native heading tags or role="heading"). */
export function isHeading(node: Node): boolean {
	if (!(node instanceof Element)) return false;

	const tag = node.tagName.toLowerCase();
	if (/^h[1-6]$/.test(tag)) return true;

	const role = node.getAttribute('role');
	return role?.toLowerCase() === 'heading';
}

/** Check if an element is visible to the user.
 *
 * It is coarse and meant for performance improvements, not precision.*/
export function isVisible(node: Node): boolean {
	try {
		if (!node || !(node as any).ownerDocument) return false;

		if (node instanceof Element) {
			if (!node.isConnected) return false;

			// Google Docs integration uses an off-screen bridge element that is intentionally
			// hidden from users. Treat it as visible when its editor container is on-screen.
			if (node.getAttribute('data-harper-google-docs-target') === 'true') {
				const editor = node.closest('.kix-appview-editor') as HTMLElement | null;
				if (!editor) return false;
				return isBoxInScreen(editor.getBoundingClientRect());
			}

			const rect = node.getBoundingClientRect();
			if (!isBoxInScreen(rect)) return false;
			const cv = (node as any).checkVisibility;
			if (typeof cv === 'function') return cv.call(node);
			const cs = getComputedStyle(node);
			if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
			return true;
		}

		if (!sharedRange) return false;
		const parent = (node as any).parentElement as Element | null;
		if (parent && !parent.isConnected) return false;
		sharedRange.selectNode(node);
		const rect = sharedRange.getBoundingClientRect();
		return isBoxInScreen(rect);
	} catch {
		return false;
	}
}
