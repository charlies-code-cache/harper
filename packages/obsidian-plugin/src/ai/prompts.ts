import type { Tone } from './settings';

/** A chat message in Ollama's `/api/chat` format. */
export type ChatMessage = { role: 'system' | 'user'; content: string };

export type PromptSpec = {
	/** Overrides the configured sampling temperature (scans want steadier output). */
	maxTemperature?: number;
	messages: ChatMessage[];
	/** JSON schema handed to Ollama's structured output. */
	format: object;
	/** Upper bound on generated tokens. */
	numPredict: number;
};

const SYSTEM = [
	'You are a careful writing assistant inside a grammar checker.',
	"Keep the author's meaning, voice, and facts. Never invent information.",
	'Keep Markdown, links, names, numbers, and quoted material exactly as written.',
	'Do not use em dashes. Keep straight quotes straight.',
	'Reply with JSON only.',
].join(' ');

function system(styleNote: string): ChatMessage {
	const note = styleNote.trim();
	return {
		role: 'system',
		content: note.length > 0 ? `${SYSTEM} Author preference: ${note}` : SYSTEM,
	};
}

/** What a rewrite should accomplish. */
export type RewriteGoal =
	| { kind: 'fix'; problem: string }
	| { kind: 'tone'; tone: Tone }
	| { kind: 'finding'; findingType: FindingType; reason: string };

export function goalKey(goal: RewriteGoal): string {
	switch (goal.kind) {
		case 'fix':
			return `fix:${goal.problem}`;
		case 'tone':
			return `tone:${goal.tone}`;
		case 'finding':
			return `finding:${goal.findingType}:${goal.reason}`;
	}
}

/** Bumped whenever a prompt changes, so cached results from the old prompt are not reused. */
export const PROMPT_VERSION = 2;

/** True for Harper's "This sentence is N words long." readability flag. */
export function isLongSentenceProblem(problem: string): boolean {
	return /sentence is \d+ words long/i.test(problem);
}

function goalInstruction(goal: RewriteGoal): string {
	switch (goal.kind) {
		case 'fix':
			if (isLongSentenceProblem(goal.problem)) {
				return 'The TEXT is one sentence that is too long. Split it into two or three shorter sentences at its natural breaks. Keep the author\'s own words: only change punctuation and add or adjust the few words each new sentence needs to stand on its own (such as "It" or "This"). Do not delete, summarize, or reword anything else, and keep every name, title, number, and quotation mark exactly as written.';
			}
			return `A grammar checker flagged this problem: "${goal.problem}". Edit the TEXT so the problem is gone, changing as few words as possible. If the problem is length, split or tighten it.`;
		case 'tone':
			return `Rewrite the TEXT so it sounds more ${goal.tone}, without changing what it says.`;
		case 'finding':
			return `The TEXT has a ${findingLabel(goal.findingType).toLowerCase()} problem: ${goal.reason}. Edit it to fix that, changing as few words as possible.`;
	}
}

export function rewritePrompt(
	target: string,
	context: string,
	goal: RewriteGoal,
	count: number,
	styleNote: string,
): PromptSpec {
	const contextBlock =
		context.trim().length > 0 && context.trim() !== target.trim()
			? `Surrounding paragraph, for context only (do not rewrite it):\n${context}\n\n`
			: '';
	return {
		messages: [
			system(styleNote),
			{
				role: 'user',
				content: `${goalInstruction(goal)}\nGive ${count} distinct rewrite${count === 1 ? '' : 's'}, best first. Each one must be a drop-in replacement for the TEXT only, with no commentary.\n\n${contextBlock}TEXT:\n${target}`,
			},
		],
		format: {
			type: 'object',
			properties: {
				rewrites: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: count },
			},
			required: ['rewrites'],
		},
		numPredict: 120 + Math.ceil(target.length / 3) * count,
	};
}

export type FindingType = 'grammar' | 'clarity' | 'conciseness' | 'word_choice' | 'fluency';

export function findingLabel(type: FindingType): string {
	switch (type) {
		case 'grammar':
			return 'Correctness';
		case 'clarity':
			return 'Clarity';
		case 'conciseness':
			return 'Conciseness';
		case 'word_choice':
			return 'Word choice';
		case 'fluency':
			return 'Fluency';
	}
}

export function scanPrompt(paragraph: string, types: FindingType[], styleNote: string): PromptSpec {
	// Errors first, so when two flags cover the same words the correction wins.
	const order: FindingType[] = ['grammar', 'clarity', 'conciseness', 'word_choice', 'fluency'];
	types = order.filter((t) => types.includes(t));
	const descriptions: Record<FindingType, string> = {
		grammar:
			'grammar (a clear error: a wrong or misspelled word such as "loosing" for "losing", a doubled word, subject-verb disagreement, a missing or extra word, or a year, name, or title that contradicts the rest of the text)',
		clarity: 'clarity (genuinely hard to follow or ambiguous)',
		conciseness: 'conciseness (padded or redundant wording that can be cut)',
		word_choice: 'word_choice (a vague or imprecise word with a clearly better option)',
		fluency: 'fluency (awkward or unnatural phrasing)',
	};
	return {
		messages: [
			system(styleNote),
			{
				role: 'user',
				content: [
					`Review the PARAGRAPH for these problem types only: ${types.map((t) => descriptions[t]).join('; ')}.`,
					'The paragraph may come from an outline or notes. Never flag: outline labels ("Topic sentence.", "Pivot.", "Circle back."), notes or instructions the author wrote to themself, citations and page numbers such as "(p. 37)" or "Senior (1996)", titles of works, link text, URLs, or short quotations from a film or source. Names of people, characters, and products are never errors.',
					'Never delete or swap words that carry the author\'s argument or analysis (such as "patriarchal" or "purgatory"), never remove citations, and never change verb tense unless it is clearly inconsistent within the same sentence.',
					'Flag at most 4 problems that a skilled editor would definitely change. Skip personal style, synonym swaps of equal strength, and spelling or punctuation a basic checker already catches. If the writing is fine, return an empty list.',
					'List grammar problems first. For each problem: "quote" is the exact text copied from the paragraph character for character. Keep it short: for grammar and word_choice, only the words that change plus at most one word on each side; for the other types, the shortest clause that needs editing. "fix" is the corrected replacement for the quote, changing as few words as possible and keeping the meaning. "type" is the problem type. "reason" says specifically what is wrong, in under 12 words.',
					'',
					'PARAGRAPH:',
					paragraph,
				].join('\n'),
			},
		],
		format: {
			type: 'object',
			properties: {
				issues: {
					type: 'array',
					maxItems: 4,
					items: {
						type: 'object',
						properties: {
							quote: { type: 'string' },
							fix: { type: 'string' },
							type: { type: 'string', enum: types },
							reason: { type: 'string' },
						},
						required: ['quote', 'fix', 'type', 'reason'],
					},
				},
			},
			required: ['issues'],
		},
		numPredict: 600,
		maxTemperature: 0.2,
	};
}

export type ToneReport = {
	tones: string[];
	formality: string;
	confidence: string;
	summary: string;
};

export function tonePrompt(text: string, styleNote: string): PromptSpec {
	return {
		messages: [
			system(styleNote),
			{
				role: 'user',
				content: `Describe how the TEXT sounds to a reader.\n"tones": up to 3 one-word tone labels, strongest first (for example confident, friendly, formal, casual, tentative, urgent, enthusiastic, critical).\n"formality": one of very casual, casual, neutral, formal, very formal.\n"confidence": one of tentative, neutral, confident.\n"summary": one sentence under 20 words about the overall impression.\n\nTEXT:\n${text}`,
			},
		],
		format: {
			type: 'object',
			properties: {
				tones: { type: 'array', items: { type: 'string' }, maxItems: 3 },
				formality: { type: 'string' },
				confidence: { type: 'string' },
				summary: { type: 'string' },
			},
			required: ['tones', 'formality', 'confidence', 'summary'],
		},
		numPredict: 160,
	};
}
