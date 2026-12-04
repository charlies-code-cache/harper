/** When AI rewrites are generated. */
export type AiTiming = 'hover' | 'prefetch';

/** Which Harper lints get AI rewrites underneath their own suggestions. */
export type AiRewriteScope = 'sentence' | 'all';

/** Where generations run: the local Ollama server or OpenRouter's hosted models. */
export type AiProvider = 'ollama' | 'openrouter';

/** OpenRouter provider sort order; empty means OpenRouter's default load balancing. */
export type OpenRouterSort = '' | 'price' | 'throughput' | 'latency';

/** How much a reasoning model may think first; `default` leaves it to the model. */
export type OpenRouterReasoning = 'default' | 'none' | 'minimal' | 'low';

export type AiSettings = {
	/** Master switch for every Harper Plus AI feature. */
	enabled: boolean;
	provider: AiProvider;
	ollamaUrl: string;
	/** Ollama model name. */
	model: string;
	/** OpenRouter API key (sk-or-...). */
	openrouterApiKey: string;
	/** OpenRouter model slug, e.g. `anthropic/claude-haiku-5.5`. */
	openrouterModel: string;
	/** Only route to endpoints with a zero data retention policy (`provider.zdr`). */
	openrouterZdr: boolean;
	/** Skip providers that may store or train on prompts (`provider.data_collection: deny`). */
	openrouterDenyDataCollection: boolean;
	openrouterSort: OpenRouterSort;
	/** Comma-separated provider slugs to try first (`provider.order`). */
	openrouterOrder: string;
	/** Comma-separated provider slugs to allow exclusively (`provider.only`). */
	openrouterOnly: string;
	/** Comma-separated provider slugs to never use (`provider.ignore`). */
	openrouterIgnore: string;
	openrouterAllowFallbacks: boolean;
	/** Only use providers that support every parameter sent, including structured output. */
	openrouterRequireParameters: boolean;
	openrouterReasoning: OpenRouterReasoning;
	/** Advanced: a JSON object deep-merged into every request body. */
	openrouterExtraJson: string;
	timing: AiTiming;
	/** Feature 1: rewrites on Harper's own popups. */
	rewrites: boolean;
	rewriteScope: AiRewriteScope;
	/** Feature 2: AI lints for wordy or unclear sentences. */
	clarity: boolean;
	/** Feature 3: tone detection for the open note. */
	toneDetection: boolean;
	/** Feature 3: tone rewrite chips and commands. */
	toneRewrites: boolean;
	/** Feature 4: AI lints for weak words and awkward phrasing. */
	wordChoice: boolean;
	/** How many rewrites to ask for (1 to 3). */
	rewriteCount: number;
	/** Sampling temperature passed to Ollama. */
	temperature: number;
	/** How long a paragraph must stay unchanged before the AI scans it, in milliseconds. */
	scanIdleMs: number;
	/** Upper bound on how many paragraphs one note can have scanned. */
	maxParagraphsPerNote: number;
	/** Optional extra instruction appended to every prompt (e.g. "Keep a casual voice"). */
	styleNote: string;
	/** Ignored AI findings, keyed by a hash of the flagged text. */
	ignored: string[];
	/** On battery, skip paragraph scans, rewrite prefetching, and automatic tone detection. */
	pauseOnBattery: boolean;
};

export const DEFAULT_AI_SETTINGS: AiSettings = {
	enabled: true,
	provider: 'ollama',
	ollamaUrl: 'http://localhost:11434',
	model: 'gemma3:12b',
	openrouterApiKey: '',
	openrouterModel: 'anthropic/claude-haiku-5.5',
	openrouterZdr: true,
	openrouterDenyDataCollection: true,
	openrouterSort: 'price',
	openrouterOrder: '',
	openrouterOnly: '',
	openrouterIgnore: '',
	openrouterAllowFallbacks: true,
	openrouterRequireParameters: true,
	openrouterReasoning: 'none',
	openrouterExtraJson: '',
	timing: 'hover',
	rewrites: true,
	rewriteScope: 'sentence',
	clarity: true,
	toneDetection: true,
	toneRewrites: true,
	wordChoice: true,
	rewriteCount: 3,
	temperature: 0.5,
	scanIdleMs: 2500,
	maxParagraphsPerNote: 40,
	styleNote: '',
	ignored: [],
	pauseOnBattery: true,
};

export function withAiDefaults(partial: Partial<AiSettings> | undefined | null): AiSettings {
	const merged = { ...DEFAULT_AI_SETTINGS, ...(partial ?? {}) };
	merged.rewriteCount = Math.min(3, Math.max(1, Math.round(merged.rewriteCount)));
	merged.ignored = [...(merged.ignored ?? [])];
	if (merged.provider !== 'openrouter') merged.provider = 'ollama';
	return merged;
}

/** Every OpenRouter request setting, so changing one (a new key, another reasoning level) clears cached errors. */
export function openRouterIdentity(s: AiSettings): string {
	return JSON.stringify([
		s.openrouterApiKey,
		s.openrouterZdr,
		s.openrouterDenyDataCollection,
		s.openrouterSort,
		s.openrouterOrder,
		s.openrouterOnly,
		s.openrouterIgnore,
		s.openrouterAllowFallbacks,
		s.openrouterRequireParameters,
		s.openrouterReasoning,
		s.openrouterExtraJson,
	]);
}

/** The model that answers, qualified by provider so cached results never mix. */
export function activeModel(s: AiSettings): string {
	return s.provider === 'openrouter' ? `openrouter:${s.openrouterModel}` : s.model;
}

/** Tones offered for tone rewrites. */
export const TONES = [
	'formal',
	'casual',
	'confident',
	'friendly',
	'concise',
	'diplomatic',
	'persuasive',
] as const;

export type Tone = (typeof TONES)[number];

export function toneLabel(tone: Tone): string {
	return tone.charAt(0).toUpperCase() + tone.slice(1);
}
