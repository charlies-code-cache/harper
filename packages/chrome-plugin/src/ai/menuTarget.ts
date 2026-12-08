import { isFormEl, selectSpan } from 'lint-framework';
import { editableField } from './editSelection';

/** Missing from TypeScript 5.6's DOM types, and from older browsers. */
type CaretDocument = {
	caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
};

/** Selects the word a right-click landed on. */
type SelectWord = () => void;

/**
 * On macOS, Obsidian (Chromium) selects the word under a right-click outside the selection, so its
 * menu rewrites that word. Firefox leaves the selection alone. This remembers the clicked word and
 * returns a function that selects it, to be called only when one of Harper's menu items is picked:
 * the browser's own items (Paste and so on) keep the browser's selection.
 */
export function trackMenuTarget(): SelectWord {
	let selectWord: SelectWord | null = null;
	if (navigator.platform.startsWith('Mac')) {
		document.addEventListener(
			'contextmenu',
			(e) => {
				selectWord = clickedWord(e);
			},
			true,
		);
	}
	return () => {
		selectWord?.();
		selectWord = null;
	};
}

/** Null when the click is inside the selection or not on a word. */
function clickedWord(e: MouseEvent): SelectWord | null {
	const field = editableField(e.composedPath()[0] ?? null, true);
	const pos = field && (document as CaretDocument).caretPositionFromPoint?.(e.clientX, e.clientY);
	if (!field || !pos) return null;
	const { offsetNode: node, offset } = pos;

	if (isFormEl(field)) {
		if (node !== field) return null;
		const { selectionStart: start, selectionEnd: end } = field;
		if (start != null && end != null && start < end && start <= offset && offset <= end) {
			return null;
		}
		const word = wordAt(field.value, offset);
		return word && (() => selectSpan(field, word));
	}

	if (!(node instanceof Text) || !field.contains(node)) return null;
	const sel = window.getSelection();
	if (sel && !sel.isCollapsed && sel.getRangeAt(0).isPointInRange(node, offset)) return null;
	const word = wordAt(node.data, offset);
	return (
		word &&
		(() => {
			if (node.isConnected && word.end <= node.length) {
				sel?.setBaseAndExtent(node, word.start, node, word.end);
			}
		})
	);
}

function wordAt(text: string, offset: number): { start: number; end: number } | null {
	const segment = new Intl.Segmenter(undefined, { granularity: 'word' })
		.segment(text)
		.containing(offset);
	if (!segment?.isWordLike) return null;
	return { start: segment.index, end: segment.index + segment.segment.length };
}
