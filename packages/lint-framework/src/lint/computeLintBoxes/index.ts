import { type Span, SuggestionKind } from 'harper.js';
import {
	type Box,
	domRectToBox,
	type IgnorableLintBox,
	isBottomEdgeInBox,
	shrinkBoxToFit,
} from '../Box';
import {
	deepActiveElement,
	eventOrigin,
	getRangeForTextSpan,
	getTextOffsetForPoint,
	hasNestedBlocks,
	leafText,
	lintText,
} from '../domUtils';
import {
	getCkEditorRoot,
	getCMRoot,
	getDraftRoot,
	getLexicalRoot,
	getSlateRoot,
	isFormEl,
} from '../editorUtils';
import { maybeComputeGoogleDocsLintBoxes } from '../googleDocsAdapter';
import TextFieldRange from '../TextFieldRange';
import {
	applySuggestion,
	type UnpackedLint,
	type UnpackedSpan,
	type UnpackedSuggestion,
	underlineSpan,
} from '../unpackLint';

/**
 * Converts a lint span into one or more on-screen boxes for the active editor.
 *
 * Most editors use the generic DOM/range-based path. Google Docs is delegated to
 * the Google Docs adapter, which handles its mirrored bridge target and editor-specific
 * geometry rules.
 */
export default function computeLintBoxes(
	el: HTMLElement,
	lint: UnpackedLint,
	rule: string,
	opts: { ignoreLint?: (hash: string) => Promise<void> },
): IgnorableLintBox[] {
	const googleDocsBoxes = maybeComputeGoogleDocsLintBoxes(el, lint, rule, opts);
	if (googleDocsBoxes != null) {
		return googleDocsBoxes;
	}

	try {
		let range: Range | TextFieldRange | null = null;

		const drawn = underlineSpan(lint);
		if (isFormEl(el)) {
			range = new TextFieldRange(el, drawn.start, drawn.end);
		} else {
			range = getRangeForTextSpan(el, drawn as Span);
		}

		if (!range) {
			return [];
		}

		const targetRects = Array.from(
			(range as Range).getClientRects ? (range as Range).getClientRects() : [],
		);
		const elBox = domRectToBox((range as Range).getBoundingClientRect());
		(range as any).detach?.();

		const boxes: IgnorableLintBox[] = [];

		let source: HTMLElement | null = null;

		if (el.tagName == undefined) {
			source = el.parentElement;
		} else {
			source = el;
		}

		if (source == null) {
			return [];
		}

		for (const targetRect of targetRects as DOMRect[]) {
			if (!isBottomEdgeInBox(targetRect, elBox)) {
				continue;
			}

			const shrunkBox = shrinkBoxToFit(targetRect, elBox);

			boxes.push({
				x: shrunkBox.x,
				y: shrunkBox.y,
				width: shrunkBox.width,
				height: shrunkBox.height,
				lint,
				source,
				rule,
				range: range instanceof Range ? range : undefined,
				applySuggestion: (sug: UnpackedSuggestion) => {
					const current = isFormEl(el)
						? (el as HTMLInputElement | HTMLTextAreaElement).value
						: lintText(el);
					replaceValue(el, lint.span, suggestionToReplacementText(sug, lint.span, current));
				},
				applyAt: (span, text) => replaceValue(el, span, text),
				ignoreLint: opts.ignoreLint ? () => opts.ignoreLint!(lint.context_hash) : undefined,
				selectSpan: () => selectSpan(el, lint.span),
				placeCaret: (offset) => placeCaret(el, offset),
				spanRects: (span) => spanRects(el, span),
			});
		}
		return boxes;
	} catch (e) {
		// If there's an error, it's likely because the element no longer exists
		return [];
	}
}

/** The client rectangles of `span` in `el`, one per line it covers. */
function spanRects(el: HTMLElement, span: { start: number; end: number }): Box[] {
	try {
		const range = isFormEl(el)
			? new TextFieldRange(el, span.start, span.end)
			: getRangeForTextSpan(el, span as Span);
		if (!range) return [];
		const rects = Array.from((range as Range).getClientRects()) as DOMRect[];
		(range as any).detach?.();
		return rects.filter((r) => r.width > 0 && r.height > 0).map(domRectToBox);
	} catch {
		return [];
	}
}

/** Transform an arbitrary suggestion to the equivalent replacement text. */
function suggestionToReplacementText(
	sug: UnpackedSuggestion,
	span: UnpackedSpan,
	source: string,
): string {
	switch (sug.kind) {
		case SuggestionKind.Replace:
			return sug.replacement_text;
		case SuggestionKind.Remove:
			return '';
		case SuggestionKind.InsertAfter:
			return source.slice(span.start, span.end) + sug.replacement_text;
	}
}

/** Replace a span of an editable's text the way its editor expects. */
export function replaceValue(
	el: HTMLElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	if (isFormEl(el)) {
		replaceFormElementValue(el as HTMLTextAreaElement | HTMLInputElement, span, replacementText);
	} else if (getLexicalRoot(el) != null) {
		replaceLexicalValue(el, span, replacementText);
	} else if (getDraftRoot(el) != null) {
		replaceDraftValue(el, span, replacementText);
	} else if (getCMRoot(el) != null) {
		replaceCodeMirrorValue(el, span, replacementText);
	} else if (getSlateRoot(el) != null || getCkEditorRoot(el) != null) {
		replaceRichTextEditorValue(el, span, replacementText);
	} else {
		replaceGenericContentEditable(el, span, replacementText);
	}

	el.dispatchEvent(new Event('change', { bubbles: true }));
}

function replaceFormElementValue(
	el: HTMLTextAreaElement | HTMLInputElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	const before = selectionOffsets(el);
	const length = el.value.length;
	el.focus();
	el.setSelectionRange(span.start, span.end);
	if (document.execCommand('insertText', false, replacementText)) {
		restoreSelectionOnHistory(el, before, length, span, replacementText.length);
	}
}

type Offsets = { start: number; end: number };

/** The editor's selection as text offsets, or null when it has no selection inside it. */
export function selectionOffsets(el: HTMLElement): Offsets | null {
	if (isFormEl(el)) {
		const field = el as HTMLTextAreaElement | HTMLInputElement;
		if (field.selectionStart == null || field.selectionEnd == null) return null;
		return { start: field.selectionStart, end: field.selectionEnd };
	}
	const sel = el.ownerDocument.defaultView?.getSelection();
	if (!sel || sel.rangeCount === 0) return null;
	const r = sel.getRangeAt(0);
	const start = getTextOffsetForPoint(el, r.startContainer, r.startOffset);
	const end = getTextOffsetForPoint(el, r.endContainer, r.endOffset);
	return start == null || end == null ? null : { start, end };
}

function textLength(el: HTMLElement): number {
	if (isFormEl(el)) return (el as HTMLTextAreaElement).value.length;
	return hasNestedBlocks(el) ? lintText(el).length : (el.textContent ?? '').length;
}

/**
 * harper+ Obsidian applies through CodeMirror, whose history puts the selection from before the
 * apply back on undo and maps it through the change on redo. The browser's native undo of our
 * insertText instead leaves the caret at the replaced word, so restore it the same way: on the
 * next undo (text back to its old length) and on redos/undos alternating after it. Any other
 * edit ends this. With `texts`, each undo/redo also gets its spaces put back (see `restoreSpaces`):
 * the browser's own repair is on its undo stack, ours is not.
 */
function restoreSelectionOnHistory(
	el: HTMLElement,
	before: Offsets | null,
	lengthBefore: number,
	span: Offsets,
	insertedLength: number,
	texts?: { undo: string; redo: string },
) {
	if (!before && !texts) return;
	const delta = insertedLength - (span.end - span.start);
	// A caret that was inside the replaced text ends up after the new text on redo.
	const mapPos = (p: number) =>
		p <= span.start ? p : p >= span.end ? p + delta : span.start + insertedLength;
	const after = before && { start: mapPos(before.start), end: mapPos(before.end) };
	let expect: 'historyUndo' | 'historyRedo' = 'historyUndo';

	// Input events go to the editing host, which in a contenteditable can be an ancestor of `el`.
	const doc = el.ownerDocument;
	const stop = () => doc.removeEventListener('input', onInput, true);
	const onInput = (e: Event) => {
		const origin = eventOrigin(e);
		if (!(origin instanceof Node) || !origin.contains(el)) return;
		const type = (e as InputEvent).inputType;
		if (type !== expect) {
			stop();
			return;
		}
		const undo = type === 'historyUndo';
		if (texts) restoreSpaces(el, undo ? texts.undo : texts.redo);
		const wantLength = undo ? lengthBefore : lengthBefore + delta;
		if (textLength(el) !== wantLength) {
			stop();
			return;
		}
		const sel = undo ? before : after;
		if (sel) selectSpan(el, sel);
		expect = undo ? 'historyRedo' : 'historyUndo';
	};
	doc.addEventListener('input', onInput, true);
}

function replaceLexicalValue(
	el: HTMLElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	const setup = selectSpanInEditor(el, span);
	if (!setup) return;

	const { doc, sel, range } = setup;

	// Direct DOM replacement
	replaceTextInRange(doc, sel, range, replacementText);

	// Notify
	el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false }));
}

function replaceDraftValue(
	el: HTMLElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	const setup = selectSpanInEditor(el, span);
	if (!setup) return;

	const { doc, sel, range } = setup;

	setTimeout(() => {
		const beforeEvt = new InputEvent('beforeinput', {
			bubbles: true,
			cancelable: true,
			inputType: 'insertText',
			data: replacementText,
		});
		el.dispatchEvent(beforeEvt);

		if (!beforeEvt.defaultPrevented) {
			replaceTextInRange(doc, sel, range, replacementText);
		}

		el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
	}, 0);
}

/** Focus the editor and select the span, without scrolling (the caller scrolls the lint into view). */
export function selectSpan(el: HTMLElement, span: { start: number; end: number }) {
	if (isFormEl(el)) {
		el.focus({ preventScroll: true });
		el.setSelectionRange(span.start, span.end);
		return;
	}
	const range = getRangeForTextSpan(el, span as Span);
	const sel = el.ownerDocument.defaultView?.getSelection();
	if (!range || !sel) return;
	const node: Node = el;
	const focusable = node instanceof HTMLElement ? node : node.parentElement;
	focusable?.focus({ preventScroll: true });
	sel.removeAllRanges();
	sel.addRange(range);
}

/** Collapse the caret at `offset`, but only when the editor already has focus (never steal it). */
function placeCaret(el: HTMLElement, offset: number) {
	const active = deepActiveElement(el.ownerDocument);
	if (!active || !(active === el || active.contains(el) || el.contains(active))) return;
	selectSpan(el, { start: offset, end: offset });
}

function selectSpanInEditor(el: HTMLElement, span: { start: number; end: number }) {
	const doc = el.ownerDocument;
	const sel = doc.defaultView?.getSelection();

	if (!sel) {
		return null;
	}

	el.focus();

	const range = getRangeForTextSpan(el, span as Span);
	if (!range) {
		return null;
	}

	sel.removeAllRanges();
	sel.addRange(range);

	return { doc, sel, range };
}

function replaceRichTextEditorValue(
	el: HTMLElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	const setup = selectSpanInEditor(el, span);
	if (!setup) return;

	const { doc, sel, range } = setup;

	const evInit: InputEventInit = {
		bubbles: true,
		cancelable: true,
		inputType: 'insertReplacementText',
		data: replacementText,
	};

	if ('StaticRange' in self) {
		evInit.targetRanges = [new StaticRange(range)];
	}

	const beforeEvt = new InputEvent('beforeinput', evInit);
	el.dispatchEvent(beforeEvt);

	if (!beforeEvt.defaultPrevented) {
		replaceTextInRange(doc, sel, range, replacementText);
		el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false }));
	}
}

function replaceCodeMirrorValue(
	el: HTMLElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	const setup = selectSpanInEditor(el, span);
	if (!setup) return;

	const { doc, sel, range } = setup;

	const evInit: InputEventInit = {
		bubbles: true,
		cancelable: true,
		inputType: 'insertReplacementText',
		data: replacementText,
	};

	if ('StaticRange' in self) {
		evInit.targetRanges = [new StaticRange(range)];
	}

	const beforeEvt = new InputEvent('beforeinput', evInit);
	el.dispatchEvent(beforeEvt);

	// CodeMirror-style editors can handle replacement during beforeinput.
	// If not handled, fall back to direct DOM replacement.
	if (!beforeEvt.defaultPrevented) {
		replaceTextInRange(doc, sel, range, replacementText);
		el.dispatchEvent(
			new InputEvent('input', {
				bubbles: true,
				cancelable: false,
				inputType: 'insertReplacementText',
				data: replacementText,
			}),
		);
	}
}

function replaceTextInRange(doc: Document, sel: Selection, range: Range, replacementText: string) {
	const startContainer = range.startContainer;
	const endContainer = range.endContainer;

	if (startContainer === endContainer && startContainer.nodeType === Node.TEXT_NODE) {
		const textNode = startContainer as Text;
		const startOffset = range.startOffset;
		const endOffset = range.endOffset;

		const oldText = textNode.textContent || '';
		const newText =
			oldText.substring(0, startOffset) + replacementText + oldText.substring(endOffset);

		textNode.textContent = newText;

		// Set cursor after replacement
		const newRange = doc.createRange();
		const cursorPosition = startOffset + replacementText.length;
		newRange.setStart(textNode, cursorPosition);
		newRange.setEnd(textNode, cursorPosition);
		sel.removeAllRanges();
		sel.addRange(newRange);
	} else {
		// Multi node range fallback
		range.deleteContents();
		const textNode = doc.createTextNode(replacementText);
		range.insertNode(textNode);

		const newRange = doc.createRange();
		newRange.setStartAfter(textNode);
		newRange.setEndAfter(textNode);
		sel.removeAllRanges();
		sel.addRange(newRange);
	}
}

function replaceGenericContentEditable(
	el: HTMLElement,
	span: { start: number; end: number },
	replacementText: string,
) {
	if (span && replacementText !== undefined) {
		const before = selectionOffsets(el);
		const length = textLength(el);
		const oldText = leafText(el);
		const setup = selectSpanInEditor(el, span);
		if (setup) {
			const { doc, sel, range } = setup;
			// insertText goes through the browser's editing pipeline, so the
			// replacement lands on the native undo stack (Cmd/Ctrl-Z works) and
			// the page gets real beforeinput/input events.
			if (doc.execCommand('insertText', false, replacementText)) {
				const newText = oldText.slice(0, span.start) + replacementText + oldText.slice(span.end);
				restoreSpaces(el, newText);
				restoreSelectionOnHistory(el, before, length, span, replacementText.length, {
					undo: oldText,
					redo: newText,
				});
				return;
			}
			replaceTextInRange(doc, sel, range, replacementText);
			el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false }));
			return;
		}
	}

	// Fallback: replace entire content. Not for a host with nested blocks: its text is only the
	// loose text beside them, and writing it back would wipe the paragraphs.
	if (hasNestedBlocks(el)) return;
	el.textContent = applySuggestion(el.innerText, span, {
		kind: SuggestionKind.Replace,
		replacement_text: replacementText,
	});
	el.dispatchEvent(new InputEvent('input', { bubbles: true }));
}

/**
 * Gecko's insertText over a word split by inline tags (`<b>cl</b><i>ais</i>`) deletes it first and
 * tidies the whitespace that the deletion leaves: a following space next to the one before the
 * word becomes U+00A0, and a space left at the end of the block is dropped ("He claims" ends up
 * "Heclaims"). Neither is undone once the new text is in, and undoing it later adds the dropped
 * space back on top of ours. harper+ Obsidian never touches characters beside a fix, so make the
 * text `want` again when the only differences are such spaces: each plain space that turned into
 * U+00A0 (unless it sits at an edge or next to other whitespace, where the U+00A0 is what keeps it
 * visible), or plain spaces dropped or added in one place. Any other difference is the editor's
 * business and is left alone.
 */
function restoreSpaces(el: HTMLElement, want: string) {
	const got = leafText(el);
	if (got === want) return;
	if (got.length === want.length) {
		restoreNbspToSpace(el, want, got);
	} else {
		restoreSpaceRun(el, want, got);
	}
}

function restoreNbspToSpace(el: HTMLElement, want: string, got: string) {
	const changed = Array.from({ length: want.length }, (_, i) => i).filter(
		(i) => want[i] !== got[i],
	);
	if (changed.some((i) => want[i] !== ' ' || got[i] !== '\u00a0')) return;
	const visibleAlone = (i: number) =>
		i > 0 && i < want.length - 1 && !/\s/.test(want[i - 1]) && !/\s/.test(want[i + 1]);
	for (const i of changed.filter(visibleAlone)) {
		const r = getRangeForTextSpan(el, { start: i, end: i + 1 } as Span);
		const node = r?.startContainer;
		if (r && node === r.endContainer && isText(node) && node.data[r.startOffset] === '\u00a0') {
			node.replaceData(r.startOffset, 1, ' ');
		}
	}
}

/** `got` and `want` differ by one run of plain spaces that only one of them has. */
function restoreSpaceRun(el: HTMLElement, want: string, got: string) {
	const shorter = Math.min(got.length, want.length);
	let head = 0;
	while (head < shorter && got[head] === want[head]) head++;
	let tail = 0;
	while (tail < shorter - head && got[got.length - 1 - tail] === want[want.length - 1 - tail]) {
		tail++;
	}
	const missing = want.slice(head, want.length - tail);
	const extra = got.slice(head, got.length - tail);
	if ((missing === '') === (extra === '') || !/^ +$/.test(missing + extra)) return;
	if (extra !== '') {
		const r = getRangeForTextSpan(el, { start: head, end: head + extra.length } as Span);
		const node = r?.startContainer;
		if (r && node === r.endContainer && isText(node)) node.deleteData(r.startOffset, extra.length);
		return;
	}
	// Put the spaces in the text node of the character before them, where they were.
	const r = getRangeForTextSpan(
		el,
		(head > 0 ? { start: head - 1, end: head } : { start: head, end: head + 1 }) as Span,
	);
	const node = head > 0 ? r?.endContainer : r?.startContainer;
	if (r && isText(node)) node.insertData(head > 0 ? r.endOffset : r.startOffset, missing);
}

/** nodeType, not instanceof Text: the editor may sit in another frame's realm. */
function isText(node: Node | undefined): node is Text {
	return node?.nodeType === Node.TEXT_NODE;
}
