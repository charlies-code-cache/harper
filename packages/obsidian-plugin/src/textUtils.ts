/** Converts the content of a text area to individual lines. */
export function stringToLines(s: string): string[] {
	return s
		.split('\n')
		.map((s) => s.trim())
		.filter((v) => v.length > 0);
}

/** Converts the content of a text area to viable dictionary values. */
export function linesToString(values: string[]): string {
	return values.map((v) => v.trim()).join('\n');
}

/**
 * Ranges of Obsidian inline tags (`#SCU/CLASC/CLASC119`, `#to-read`). Tags are labels, not
 * prose, so lints inside them are noise. A tag starts after whitespace or line start, uses
 * letters, digits, `_`, `-`, and `/`, and needs at least one non-digit (so `#1` is not a tag).
 */
export function obsidianTagRanges(text: string): { from: number; to: number }[] {
	const ranges: { from: number; to: number }[] = [];
	for (const m of text.matchAll(/(^|[\s([])#([\p{L}\p{N}_\-/]+)/gmu)) {
		if (/^[\d/]+$/.test(m[2])) continue;
		const from = (m.index ?? 0) + m[1].length;
		ranges.push({ from, to: from + 1 + m[2].length });
	}
	return ranges;
}
