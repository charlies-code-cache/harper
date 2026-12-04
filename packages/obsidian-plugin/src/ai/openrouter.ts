import type { PromptSpec } from './prompts';
import type { AiSettings } from './settings';

export const OPENROUTER_API = 'https://openrouter.ai/api/v1';

/** Auth plus the attribution headers OpenRouter shows on its dashboard. */
export function openRouterHeaders(s: AiSettings): Record<string, string> {
	return {
		Authorization: `Bearer ${s.openrouterApiKey.trim()}`,
		'HTTP-Referer': 'https://github.com/charlies-code-cache/harper',
		'X-Title': 'Harper Plus',
	};
}

function slugs(list: string): string[] {
	return list
		.split(',')
		.map((x) => x.trim())
		.filter((x) => x.length > 0);
}

/** The `provider` routing object built from the settings; empty fields are left out. */
export function providerPreferences(s: AiSettings): Record<string, unknown> {
	const p: Record<string, unknown> = {
		allow_fallbacks: s.openrouterAllowFallbacks,
		require_parameters: s.openrouterRequireParameters,
	};
	if (s.openrouterZdr) p.zdr = true;
	if (s.openrouterDenyDataCollection) p.data_collection = 'deny';
	if (s.openrouterSort) p.sort = s.openrouterSort;
	if (slugs(s.openrouterOrder).length) p.order = slugs(s.openrouterOrder);
	if (slugs(s.openrouterOnly).length) p.only = slugs(s.openrouterOnly);
	if (slugs(s.openrouterIgnore).length) p.ignore = slugs(s.openrouterIgnore);
	return p;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Recursively merges `extra` into `base`; arrays and scalars in `extra` replace. */
export function deepMerge(base: Record<string, unknown>, extra: Record<string, unknown>) {
	for (const [k, v] of Object.entries(extra)) {
		const cur = base[k];
		if (isPlainObject(cur) && isPlainObject(v)) deepMerge(cur, v);
		else base[k] = v;
	}
	return base;
}

/** Parses the advanced JSON field, throwing a readable error when it is malformed. */
export function parseExtraJson(raw: string): Record<string, unknown> {
	if (raw.trim() === '') return {};
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		throw new Error('Extra request JSON is not valid JSON');
	}
	if (!isPlainObject(v)) throw new Error('Extra request JSON must be an object');
	return v;
}

/**
 * Per-model workarounds learned from OpenRouter errors: some thinking models (GLM 5.3 Flash)
 * refuse `reasoning.effort: none`, and some (Claude Haiku 5.5) reject `temperature`, which with
 * "require parameter support" on leaves no endpoint at all.
 */
export type Adaptation = { minimalReasoning: boolean; dropTemperature: boolean };

export const NO_ADAPTATION: Adaptation = { minimalReasoning: false, dropTemperature: false };

/** The workaround to retry with after a failed request, or null when retrying would not help. */
export function adaptAfterError(
	s: AiSettings,
	status: number,
	message: string,
	current: Adaptation,
): Adaptation | null {
	if (
		/reasoning is mandatory/i.test(message) &&
		s.openrouterReasoning === 'none' &&
		!current.minimalReasoning
	) {
		return { ...current, minimalReasoning: true };
	}
	if (
		status === 404 &&
		/no endpoints found that can handle the requested parameters/i.test(message) &&
		!current.dropTemperature
	) {
		return { ...current, dropTemperature: true };
	}
	return null;
}

/** The OpenAI-style chat completion body for one prompt. */
export function openRouterBody(
	s: AiSettings,
	spec: PromptSpec,
	temperature: number,
	adapt: Adaptation = NO_ADAPTATION,
): Record<string, unknown> {
	const effort =
		s.openrouterReasoning === 'none' && adapt.minimalReasoning ? 'minimal' : s.openrouterReasoning;
	const body: Record<string, unknown> = {
		model: s.openrouterModel.trim(),
		messages: spec.messages,
		// Reasoning tokens count against max_tokens, so leave room when the model may think.
		max_tokens: spec.numPredict + (effort === 'none' ? 0 : 2048),
		response_format: {
			type: 'json_schema',
			json_schema: { name: 'harper_plus', strict: false, schema: spec.format },
		},
		provider: providerPreferences(s),
	};
	if (!adapt.dropTemperature) body.temperature = temperature;
	if (effort !== 'default') {
		body.reasoning = { effort, exclude: true };
	}
	return deepMerge(body, parseExtraJson(s.openrouterExtraJson));
}

export type OpenRouterModel = {
	id: string;
	/** Dollars per million input and output tokens. */
	inputPrice: number;
	outputPrice: number;
	reasoning: boolean;
};

/** Models that accept structured output, from the public `/models` listing (no key needed). */
export function parseModels(json: any, zdrIds: Set<string> | null): OpenRouterModel[] {
	const out: OpenRouterModel[] = [];
	for (const m of (json?.data ?? []) as any[]) {
		const params: string[] = m?.supported_parameters ?? [];
		if (!params.includes('response_format') && !params.includes('structured_outputs')) continue;
		if (zdrIds && !zdrIds.has(m.id)) continue;
		const inputPrice = Number(m?.pricing?.prompt ?? 0) * 1e6;
		const outputPrice = Number(m?.pricing?.completion ?? 0) * 1e6;
		if (!(inputPrice >= 0) || !(outputPrice >= 0)) continue;
		out.push({ id: m.id, inputPrice, outputPrice, reasoning: params.includes('reasoning') });
	}
	return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Model ids that have at least one zero-data-retention endpoint. */
export function parseZdrIds(json: any): Set<string> {
	return new Set(
		((json?.data ?? []) as any[]).map((e) => String(e?.model_id ?? '')).filter(Boolean),
	);
}

function price(n: number): string {
	return n < 1 ? n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : n.toFixed(2);
}

export function modelLabel(m: OpenRouterModel): string {
	return `$${price(m.inputPrice)} in / $${price(m.outputPrice)} out per M${m.reasoning ? ', reasoning' : ''}`;
}
