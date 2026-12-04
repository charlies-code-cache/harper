import type { LintKind } from 'harper.js';
import { getContrastingTextColor } from './utils';

export type { LintKind } from 'harper.js';

// First, define the color map as a constant
const LINT_KIND_COLORS = {
	Agreement: '#228B22', // Forest green
	BoundaryError: '#8B4513', // Saddle brown
	Capitalization: '#540D6E', // Deep purple
	Eggcorn: '#FF8C00', // Dark orange
	Enhancement: '#0EAD69', // Green
	Formatting: '#7D3C98', // Amethyst purple
	Grammar: '#9B59B6', // Medium purple
	Malapropism: '#C71585', // Medium violet red
	Miscellaneous: '#3BCEAC', // Turquoise
	Nonstandard: '#008B8B', // Dark cyan
	Punctuation: '#D4850F', // Dark orange
	Readability: '#2E8B57', // Sea green
	Redundancy: '#4682B4', // Steel blue
	Regionalism: '#C061CB', // Vibrant purple
	Repetition: '#00A67C', // Green-cyan
	Spelling: '#EE4266', // Pink-red
	Style: '#FFD23F', // Yellow
	Typo: '#FF6B35', // Vibrant orange-red
	Usage: '#1E90FF', // Dodger blue
	WordChoice: '#228B22', // Forest green
	WordOrder: '#4D4DFF', // Royal blue
} as const satisfies Record<LintKind, string>;

/**
 * Underline colors of the harper+ Obsidian plugin (`obsidianAi.ts` UNDERLINE_GROUPS), which
 * override its per-kind colors: soft pink for correctness, light blue for clarity, green for
 * engagement, lavender for delivery.
 */
const UNDERLINE_GROUP_COLORS: [LintKind[], string][] = [
	[
		[
			'Agreement',
			'BoundaryError',
			'Capitalization',
			'Eggcorn',
			'Grammar',
			'Malapropism',
			'Punctuation',
			'Spelling',
			'Typo',
		],
		'#ef8a98',
	],
	[['Readability', 'Redundancy', 'Repetition', 'WordOrder'], '#8fb0f7'],
	[['WordChoice', 'Enhancement', 'Style'], '#6fcf9e'],
	[['Usage', 'Nonstandard', 'Regionalism', 'Formatting', 'Miscellaneous'], '#b79cf3'],
];

/** The underline color for a lint kind; light blue for kinds outside the groups, as in Obsidian. */
export function lintKindUnderlineColor(lintKindKey: string): string {
	return (
		UNDERLINE_GROUP_COLORS.find(([kinds]) => kinds.includes(lintKindKey as LintKind))?.[1] ??
		'#8fb0f7'
	);
}

/**
 * harper+ Obsidian's per-category colors (`lint.ts` UNDERLINE_COLORS). With the `web` style it
 * draws them, at alpha `b3`, as a 2px inset shadow along the bottom of the lint.
 */
const WEB_SHADOW_COLORS: [LintKind[], string][] = [
	[
		[
			'Agreement',
			'BoundaryError',
			'Capitalization',
			'Eggcorn',
			'Grammar',
			'Malapropism',
			'Punctuation',
			'Spelling',
			'Typo',
		],
		'#e5484d',
	],
	[['Readability', 'Redundancy', 'Repetition', 'WordOrder'], '#4a7cf0'],
	[['WordChoice', 'Enhancement', 'Style'], '#15a46b'],
	[['Usage', 'Nonstandard', 'Regionalism', 'Formatting', 'Miscellaneous'], '#8a5cf5'],
];

/** The `web` style's inset shadow color for a lint kind, alpha included, as in Obsidian. */
export function lintKindWebShadowColor(lintKindKey: string): string {
	const color =
		WEB_SHADOW_COLORS.find(([kinds]) => kinds.includes(lintKindKey as LintKind))?.[1] ?? '#4a7cf0';
	return `${color}b3`;
}

// Export the array of all lint kind names
export const LINT_KINDS = Object.keys(LINT_KIND_COLORS) as LintKind[];

// The main function that uses the map
export function lintKindColor(lintKindKey: string): string {
	const color = LINT_KIND_COLORS[lintKindKey as LintKind];
	if (!color) {
		throw new Error(`Unexpected lint kind: ${lintKindKey}`);
	}
	return color;
}

export function lintKindTextColor(lintKindKeyOrColor: string): 'black' | 'white' {
	const color = LINT_KIND_COLORS[lintKindKeyOrColor as LintKind] ?? lintKindKeyOrColor;
	return getContrastingTextColor(color);
}
