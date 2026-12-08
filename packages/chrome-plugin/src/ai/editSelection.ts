import { lineAround } from '@hp-ai/text';
import { isFormEl, lintText, replaceValue, selectionOffsets, selectSpan } from 'lint-framework';

/** The text a rewrite command works on: Obsidian's `selectionOrLine` result, for a web text field. */
export type EditSelection = {
	text: string;
	/** The whole line (or lines) around `text`, given to the model as context. */
	context: string;
	/** Puts focus and the original selection back in the field. */
	restore: () => void;
	/** Replaces `text`, or returns false when the field changed since. */
	replace: (replacement: string) => boolean;
};

/** The text field an event target or focused element belongs to: a textarea, a text input (when
 * `inputs`), or the outermost contenteditable host. */
export function editableField(target: EventTarget | null, inputs = false): HTMLElement | null {
	if (target instanceof HTMLTextAreaElement) return target;
	if (target instanceof HTMLInputElement) return inputs && target.type === 'text' ? target : null;
	let el =
		target instanceof HTMLElement ? target : ((target as Node | null)?.parentElement ?? null);
	if (!el?.isContentEditable) return null;
	while (el.parentElement?.isContentEditable) el = el.parentElement;
	return el;
}

/** The focused text field, or null when focus is elsewhere or the field cannot be edited. */
export function focusedField(): HTMLElement | null {
	let active = document.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	const field = editableField(active, true);
	if (field && isFormEl(field) && (field.readOnly || field.disabled)) return null;
	return field;
}

/** The selection in `field`, or the line with the caret when nothing is selected. Null when that
 * is under 3 characters, as in Obsidian. */
export function selectionOrLine(field: HTMLElement): EditSelection | null {
	if (isFormEl(field)) return spanSelection(field, field);

	const sel = field.ownerDocument.defaultView?.getSelection();
	if (!sel || sel.rangeCount === 0) return null;
	const range = sel.getRangeAt(0);
	if (!field.contains(range.commonAncestorContainer)) return null;
	const block = closestLine(range.startContainer, field);
	if (block.contains(range.endContainer)) return spanSelection(field, block);
	return rangeSelection(field, range.cloneRange(), sel.toString());
}

/** The element holding `node`'s line: its nearest ancestor that is not laid out inline. */
function closestLine(node: Node, field: HTMLElement): HTMLElement {
	let el = node instanceof HTMLElement ? node : node.parentElement;
	while (el && el !== field && /^(inline|contents)/.test(getComputedStyle(el).display)) {
		el = el.parentElement;
	}
	return el ?? field;
}

/** A selection inside one form field or one block, replaced by text offsets like a suggestion. */
function spanSelection(field: HTMLElement, el: HTMLElement): EditSelection | null {
	const read = () => (isFormEl(el) ? el.value : lintText(el));
	const before = selectionOffsets(el);
	if (before == null) return null;
	const doc = read();
	const line = lineAround(doc, before.start);
	const span = before.start === before.end ? { start: line.from, end: line.to } : before;
	const text = doc.slice(span.start, span.end);
	if (text.trim().length < 3) return null;

	const saved = isFormEl(el) ? null : savedRange(field);
	const restore = () => {
		if (isFormEl(el)) selectSpan(el, before);
		else saved?.();
	};
	return {
		text,
		context: doc.slice(line.from, Math.max(line.to, span.end)),
		restore,
		replace: (replacement) => {
			if (!el.isConnected || read().slice(span.start, span.end) !== text) return false;
			restore();
			replaceValue(el, span, replacement);
			// CodeMirror keeps a selection on the new text, and moves a caret inside the old text to its
			// start. Editors with their own document model place the caret themselves.
			const after = read();
			if (after.slice(span.start, span.start + replacement.length) === replacement) {
				const start = span.start;
				const selected = before.start !== before.end;
				const atEnd = !selected && before.start === span.end;
				const end = start + replacement.length;
				selectSpan(el, { start: atEnd ? end : start, end: selected || atEnd ? end : start });
			}
			return true;
		},
	};
}

/** A selection across several blocks, replaced through the browser's own editing (undoable). */
function rangeSelection(field: HTMLElement, range: Range, text: string): EditSelection | null {
	if (text.trim().length < 3) return null;
	const raw = range.toString();
	const restore = savedRange(field, range);
	return {
		text,
		context: text,
		restore,
		replace: (replacement) => {
			if (!field.isConnected || range.toString() !== raw) return false;
			restore();
			return field.ownerDocument.execCommand('insertText', false, replacement);
		},
	};
}

/** Remembers the selection in a contenteditable field; the result focuses it and selects it again. */
function savedRange(field: HTMLElement, range?: Range): () => void {
	const sel = field.ownerDocument.defaultView?.getSelection();
	const saved = range ?? (sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null);
	return () => {
		field.focus({ preventScroll: true });
		if (!saved || !sel || !field.contains(saved.commonAncestorContainer)) return;
		sel.removeAllRanges();
		sel.addRange(saved);
	};
}
