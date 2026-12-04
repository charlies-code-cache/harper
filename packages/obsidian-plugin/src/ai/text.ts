/** Range helpers for picking what the AI rewrites. All offsets are UTF-16 indexes into `text`. */

export type Range = { from: number; to: number };

const TERMINATORS = '.!?\u2026';
const CLOSERS = '"\')]\u201d\u2019*_';

/**
 * Abbreviations whose period never ends a sentence, even before a capitalized word
 * ("Brown v. Board", "Dr. Who", "e.g. The Beatles"). Lowercase, without the final period.
 */
export const ABBREVIATIONS = new Set([
	'mr',
	'mrs',
	'ms',
	'mx',
	'dr',
	'prof',
	'gov',
	'sen',
	'gen',
	'lt',
	'col',
	'capt',
	'cmdr',
	'sgt',
	'maj',
	'adm',
	'pres',
	'mt',
	'messrs',
	'v',
	'vs',
	'cf',
	'e.g',
	'i.e',
	'viz',
	'fig',
	'figs',
	'vol',
	'vols',
	'p',
	'pp',
	'ch',
	'chap',
	'approx',
]);

/**
 * Abbreviations that often end a sentence too ("made in the U.S. The plant..."). Their period
 * only ends a sentence when a common sentence opener follows. Dotted acronyms (U.S.A., a.m.)
 * and single capital initials (John F. Kennedy) are handled the same way without being listed.
 */
export const TERMINAL_ABBREVIATIONS = new Set([
	'etc',
	'al',
	'jr',
	'sr',
	'st',
	'inc',
	'ltd',
	'co',
	'corp',
	'llc',
	'bros',
	'dept',
	'est',
	'ed',
	'eds',
	'trans',
	'rep',
	'rev',
	'hon',
	'govt',
	'misc',
	'ave',
	'blvd',
	'rd',
	'ph.d',
	'jan',
	'feb',
	'mar',
	'apr',
	'jun',
	'jul',
	'aug',
	'sep',
	'sept',
	'oct',
	'nov',
	'dec',
]);

/** Words that usually open a sentence, so "U.S. The" splits while "U.S. Army" does not. */
const SENTENCE_OPENERS = new Set([
	'the',
	'a',
	'an',
	'this',
	'that',
	'these',
	'those',
	'it',
	'its',
	'he',
	'she',
	'we',
	'they',
	'i',
	'you',
	'his',
	'her',
	'our',
	'their',
	'my',
	'your',
	'but',
	'and',
	'so',
	'yet',
	'or',
	'however',
	'in',
	'on',
	'at',
	'for',
	'as',
	'if',
	'when',
	'while',
	'after',
	'before',
	'there',
	'here',
	'then',
	'what',
	'why',
	'how',
	'who',
	'many',
	'most',
	'some',
	'all',
	'each',
	'both',
	'now',
	'also',
	'still',
	'thus',
	'therefore',
	'meanwhile',
	'although',
	'though',
	'because',
	'since',
	'today',
	'instead',
	'finally',
	'first',
	'next',
	'later',
]);

/** True when the word at `i` is a common sentence opener (and not itself an initial like "A."). */
function isOpener(text: string, i: number): boolean {
	let k = i;
	while (k < text.length && /\p{L}/u.test(text[k])) k++;
	if (k === i || text[k] === '.') return false;
	return SENTENCE_OPENERS.has(text.slice(i, k).toLowerCase());
}

/**
 * True when the period at `i` closes an abbreviation, dotted acronym, or initial, given that the
 * next word starts at `next`.
 */
export function isAbbreviation(text: string, i: number, next = i + 1): boolean {
	if (text[i] !== '.') return false;
	let k = i;
	while (k > 0 && /[\p{L}.]/u.test(text[k - 1])) k--;
	const token = text.slice(k, i);
	const lower = token.toLowerCase();
	if (lower === '' || lower.endsWith('.')) return false;
	if (ABBREVIATIONS.has(lower)) return true;
	const terminal =
		TERMINAL_ABBREVIATIONS.has(lower) ||
		/^(?:\p{L}\.)+\p{L}$/u.test(lower) ||
		/^\p{Lu}$/u.test(token);
	return terminal && !isOpener(text, next);
}

/** True when the character at `i` can begin a new sentence (so "pp. 34" or "e.g. this" do not split). */
function startsSentence(text: string, i: number): boolean {
	const ch = text[i];
	if (ch == null || ch === '\n') return true;
	return !/[a-z0-9(]/.test(ch);
}

/** True when the terminator at `i` ends a sentence: not part of "..." or "?!", an abbreviation, or a decimal. */
function endsSentence(text: string, i: number): boolean {
	if (!TERMINATORS.includes(text[i])) return false;
	let j = i + 1;
	while (j < text.length && CLOSERS.includes(text[j])) j++;
	if (j >= text.length || text[j] === '\n') return true;
	if (!/\s/.test(text[j])) return false;
	while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
	if (j >= text.length || text[j] === '\n') return true;
	return startsSentence(text, j) && !isAbbreviation(text, i, j);
}

/** Finds the sentence that contains `[from, to)`, bounded by sentence punctuation or line breaks. */
export function sentenceAround(text: string, from: number, to: number): Range {
	let start = Math.max(0, Math.min(from, text.length));
	while (start > 0) {
		const prev = text[start - 1];
		if (prev === '\n') break;
		if (/\s/.test(prev) && start >= 2) {
			let k = start - 2;
			while (k >= 0 && CLOSERS.includes(text[k])) k--;
			if (k >= 0 && endsSentence(text, k)) break;
		}
		start--;
	}
	// Skip Markdown list markers, quote markers, and leading spaces.
	const lead = /^(\s*(?:[-*+]|\d+[.)]|>)\s+)/.exec(text.slice(start, Math.max(start, from)));
	if (lead) start += lead[1].length;
	while (start < from && /\s/.test(text[start])) start++;

	let end = Math.max(start, Math.min(to, text.length));
	// A range that already ends its sentence ("...connection.") must not run on into the next one.
	while (end > start && /\s/.test(text[end - 1])) end--;
	let last = end - 1;
	while (last > start && CLOSERS.includes(text[last])) last--;
	const closed = last >= start && endsSentence(text, last);
	while (!closed && end < text.length) {
		const ch = text[end];
		if (ch === '\n') break;
		end++;
		if (endsSentence(text, end - 1)) {
			while (end < text.length && CLOSERS.includes(text[end])) end++;
			break;
		}
	}
	while (end > start && /\s/.test(text[end - 1])) end--;
	return { from: start, to: end };
}

/** The line (Markdown paragraph) that contains `pos`. */
export function lineAround(text: string, pos: number): Range {
	const from = text.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
	let to = text.indexOf('\n', pos);
	if (to < 0) to = text.length;
	return { from, to };
}

export type Paragraph = Range & { text: string };

/** Prose paragraphs worth sending to the AI scan: skips frontmatter, code, headings, tables, and short lines. */
export function proseParagraphs(text: string): Paragraph[] {
	const out: Paragraph[] = [];
	let inCode = false;
	let inFrontmatter = false;
	let offset = 0;
	const lines = text.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const from = offset;
		offset += line.length + 1;
		const trimmed = line.trim();
		if (i === 0 && trimmed === '---') {
			inFrontmatter = true;
			continue;
		}
		if (inFrontmatter) {
			if (trimmed === '---') inFrontmatter = false;
			continue;
		}
		if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
			inCode = !inCode;
			continue;
		}
		if (inCode) continue;
		if (/^(#|\||!\[|<|%%|\$\$)/.test(trimmed)) continue;
		const words = trimmed.split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
		if (words.length < 8 || trimmed.length > 2000) continue;
		out.push({ from, to: from + line.length, text: line });
	}
	return out;
}

/** Finds `quote` in `haystack`, falling back to a case and whitespace insensitive match. */
export function locate(haystack: string, quote: string): Range | null {
	const q = quote.trim().replace(/^["“]|["”]$/g, '');
	if (q.length < 3) return null;
	const exact = haystack.indexOf(q);
	if (exact >= 0) return { from: exact, to: exact + q.length };
	const escaped = q
		.split(/\s+/)
		.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
		.join('\\s+');
	const m = new RegExp(escaped, 'i').exec(haystack);
	return m ? { from: m.index, to: m.index + m[0].length } : null;
}

/** Small stable string hash (FNV-1a) for cache keys. */
export function hash(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}

/** Keeps the author's straight or curly quotes so rewrites do not show fake punctuation edits. */
export function matchQuoteStyle(original: string, rewrite: string): string {
	let out = rewrite;
	if (!/[‘’]/.test(original)) out = out.replace(/[‘’]/g, "'");
	if (!/[“”]/.test(original)) out = out.replace(/[“”]/g, '"');
	if (!/—/.test(original)) out = out.replace(/\s*—\s*/g, ', ');
	return out;
}

/** Cleans a model rewrite: trims quotes and drops results identical to the original. */
export function cleanRewrites(original: string, rewrites: unknown, count: number): string[] {
	if (!Array.isArray(rewrites)) return [];
	const seen = new Set<string>([original.trim()]);
	const out: string[] = [];
	for (const r of rewrites) {
		if (typeof r !== 'string') continue;
		let s = r.trim();
		if (s.length >= 2 && /^["“]/.test(s) && /["”]$/.test(s) && !/^["“]/.test(original.trim())) {
			s = s.slice(1, -1).trim();
		}
		s = matchQuoteStyle(original, s);
		if (s.length === 0 || seen.has(s)) continue;
		seen.add(s);
		out.push(s);
		if (out.length >= count) break;
	}
	return out;
}

/**
 * True when a scan flagged something that is not prose to edit: an outline label at the start of a
 * list item ("Topic sentence.", "Circle back."), or text inside a link, URL, or page citation.
 */
export function isNoiseSpan(paragraph: string, range: Range): boolean {
	const quote = paragraph.slice(range.from, range.to).trim();
	const before = paragraph.slice(0, range.from);
	const atItemStart = /^\s*(?:[-*+]|\d+[.)])?\s*(?:\*\*)?$/.test(before);
	const words = quote.split(/\s+/).filter(Boolean).length;
	if (atItemStart && words <= 5 && /^[^.:]+[.:](?:\*\*)?$/.test(quote)) return true;
	// The same label quoted without its period ("Apply Senior" from "Apply Senior. ...").
	if (atItemStart && words <= 4 && /^(?:\*\*)?[.:]/.test(paragraph.slice(range.to))) return true;
	const shielded =
		/\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)|https?:\/\/\S+|\((?:[^()]*,\s*)?\d{4}(?:,\s*)?(?:pp?\.\s*[\d-]+)?\)|\(pp?\.\s*[\d-]+\)/g;
	for (const m of paragraph.matchAll(shielded)) {
		const from = m.index ?? 0;
		if (range.from >= from && range.to <= from + m[0].length) return true;
	}
	return false;
}

/** Capitalized words (names, titles) that `after` drops from `before`. */
export function droppedNames(before: string, after: string): string[] {
	const stems = (s: string) =>
		new Set((s.match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => w.toLowerCase()));
	const kept = stems(after);
	const names = before.match(/(?<=[^\s.!?:"“]\s+)\p{Lu}[\p{L}]+/gu) ?? [];
	return names.filter((n) => !kept.has(n.toLowerCase()));
}

/** True when `after` drops a citation ("(p. 37)", "(Green, 2019)") or a short quoted phrase from `before`. */
export function dropsProtectedText(before: string, after: string): boolean {
	const cites = before.match(/\((?:[^()]*\d{4}[^()]*|pp?\.\s*[\d–-]+[^()]*)\)/g) ?? [];
	const quoted = (before.match(/["“][^"”]{1,60}["”]/g) ?? []).map((q) => q.slice(1, -1));
	return [...cites, ...quoted].some((c) => !after.includes(c));
}

/**
 * True when `text` ends a sentence: its last visible character (past closing quotes, brackets, and
 * emphasis) is `.`, `!`, `?`, `…`, or `:`, and a final period does not close "Dr." or "e.g.".
 * Used to tell a paragraph the author is still writing from one they finished.
 */
export function isFinishedSentence(text: string): boolean {
	let i = text.trimEnd().length - 1;
	while (i >= 0 && CLOSERS.includes(text[i])) i--;
	if (i < 0 || !(TERMINATORS + ':').includes(text[i])) return false;
	if (text[i] !== '.') return true;
	let k = i;
	while (k > 0 && /[\p{L}.]/u.test(text[k - 1])) k--;
	return !ABBREVIATIONS.has(text.slice(k, i).toLowerCase());
}

const WORD_CHAR = /[\p{L}\p{N}'’-]/u;

/**
 * The word the caret at `pos` is typing: the run of word characters around `pos`, but only when the
 * character just before the caret belongs to it (a caret after a space or period is between words).
 */
export function wordAt(text: string, pos: number): Range | null {
	if (pos <= 0 || pos > text.length || !WORD_CHAR.test(text[pos - 1])) return null;
	let from = pos;
	while (from > 0 && WORD_CHAR.test(text[from - 1])) from--;
	let to = pos;
	while (to < text.length && WORD_CHAR.test(text[to])) to++;
	return { from, to };
}
