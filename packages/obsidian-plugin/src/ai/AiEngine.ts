import { wordDiff } from './diff';
import {
	type FindingType,
	goalKey,
	isLongSentenceProblem,
	PROMPT_VERSION,
	type PromptSpec,
	type RewriteGoal,
	rewritePrompt,
	scanPrompt,
	type ToneReport,
	tonePrompt,
} from './prompts';
import {
	type Adaptation,
	adaptAfterError,
	modelLabel,
	NO_ADAPTATION,
	OPENROUTER_API,
	type OpenRouterModel,
	openRouterBody,
	openRouterHeaders,
	parseModels,
	parseZdrIds,
} from './openrouter';
import { type AiSettings, activeModel } from './settings';
import {
	cleanRewrites,
	droppedNames,
	dropsProtectedText,
	hash,
	isFinishedSentence,
	isNoiseSpan,
	locate,
	proseParagraphs,
} from './text';

/** Minimal HTTP transport, injected so the engine never touches Obsidian or `fetch` directly. */
export type HttpTransport = (req: {
	url: string;
	method: 'GET' | 'POST';
	body?: string;
	headers?: Record<string, string>;
}) => Promise<{ status: number; json: any }>;

export type Status<T> =
	| { state: 'pending' }
	| { state: 'ready'; value: T }
	| { state: 'error'; message: string };

export type Priority = 'hover' | 'tone' | 'scan' | 'prefetch';

const PRIORITY_RANK: Record<Priority, number> = { hover: 3, tone: 2, scan: 1, prefetch: 0 };

/** Background jobs nobody asked about for this long are dropped from the queue. */
const STALE_MS = 60_000;
const CACHE_LIMIT = 500;

type Job = {
	key: string;
	priority: Priority;
	requestedAt: number;
	run: () => Promise<void>;
};

/** One AI-detected problem, positioned in the text that was scanned. */
export type Finding = {
	from: number;
	to: number;
	quote: string;
	type: FindingType;
	reason: string;
	/** The scan's own correction for `quote`, also stored as the first rewrite. */
	fix: string;
	/** Hash of the flagged text, used for ignoring. */
	id: string;
	/** The paragraph the finding came from, used as rewrite context. */
	paragraph: string;
};

/** Talks to Ollama, queues requests so only one generation runs at a time, and caches every result. */
export default class AiEngine {
	private http: HttpTransport;
	private getSettings: () => AiSettings;
	private cache = new Map<string, Status<unknown>>();
	private listeners = new Map<string, Set<() => void>>();
	private queue: Job[] = [];
	private running = false;
	/** When each unscanned paragraph was first seen, per caller scope (see `scan`). */
	private firstSeen = new Map<string, Map<string, number>>();
	private scanTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private liveScanKeys = new Set<string>();
	private onBattery = false;

	constructor(http: HttpTransport, getSettings: () => AiSettings) {
		this.http = http;
		this.getSettings = getSettings;
		this.restore();
		this.watchPower();
	}

	/** Tracks whether the laptop is unplugged (Chromium's Battery Status API). */
	private watchPower() {
		const nav = globalThis.navigator as { getBattery?: () => Promise<any> } | undefined;
		nav
			?.getBattery?.()
			.then((battery) => {
				const update = () => {
					this.onBattery = battery.charging === false;
				};
				update();
				battery.addEventListener?.('chargingchange', update);
			})
			.catch(() => {
				// No battery information: behave as if plugged in.
			});
	}

	/** Whether unrequested model work (scans, prefetch, automatic tone) may run right now. */
	public backgroundAllowed(): boolean {
		return !(this.settings.pauseOnBattery && this.onBattery);
	}

	private static STORAGE_KEY = 'harper-plus-ai-cache-v2';
	private saveTimer: ReturnType<typeof setTimeout> | null = null;

	/** Loads finished results saved by an earlier session, so flags come back instantly. */
	private restore() {
		try {
			const raw = globalThis.localStorage?.getItem(AiEngine.STORAGE_KEY);
			if (!raw) return;
			for (const [key, value] of JSON.parse(raw) as [string, unknown][]) {
				this.cache.set(key, { state: 'ready', value });
			}
		} catch {
			// Storage is optional.
		}
	}

	private schedulePersist() {
		if (this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			try {
				const ready = [...this.cache.entries()]
					.filter(([, s]) => s.state === 'ready')
					.slice(-CACHE_LIMIT)
					.map(([k, s]) => [k, (s as { value: unknown }).value]);
				globalThis.localStorage?.setItem(AiEngine.STORAGE_KEY, JSON.stringify(ready));
			} catch {
				// Storage is optional.
			}
		}, 2000);
	}

	private get settings(): AiSettings {
		return this.getSettings();
	}

	/** Drops every cached result, e.g. after the model or prompt settings change. */
	public clearCache() {
		this.cache.clear();
		this.queue = [];
		this.firstSeen.clear();
	}

	/** Forgets a caller scope's idle timers, e.g. when its browser tab closes. */
	public forgetScope(scope: string) {
		this.firstSeen.delete(scope);
		clearTimeout(this.scanTimers.get(scope));
		this.scanTimers.delete(scope);
	}

	public subscribe(key: string, cb: () => void): () => void {
		let set = this.listeners.get(key);
		if (!set) {
			set = new Set();
			this.listeners.set(key, set);
		}
		set.add(cb);
		return () => set?.delete(cb);
	}

	private emit(key: string) {
		for (const cb of this.listeners.get(key) ?? []) {
			try {
				cb();
			} catch (e) {
				console.error('Harper Plus listener failed', e);
			}
		}
	}

	private remember(key: string, status: Status<unknown>) {
		this.cache.delete(key);
		this.cache.set(key, status);
		while (this.cache.size > CACHE_LIMIT) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.delete(oldest);
		}
		this.emit(key);
		if (status.state === 'ready') this.schedulePersist();
	}

	public peek<T>(key: string): Status<T> | undefined {
		return this.cache.get(key) as Status<T> | undefined;
	}

	/** Returns the cached status for `key`, queuing `produce` if there is none yet. */
	private request<T>(key: string, priority: Priority, produce: () => Promise<T>): Status<T> {
		const cached = this.cache.get(key) as Status<T> | undefined;
		if (cached && cached.state !== 'pending') return cached;

		const existing = this.queue.find((j) => j.key === key);
		if (existing) {
			existing.requestedAt = Date.now();
			if (PRIORITY_RANK[priority] > PRIORITY_RANK[existing.priority]) existing.priority = priority;
			return { state: 'pending' };
		}
		if (cached?.state === 'pending') return cached;

		this.cache.set(key, { state: 'pending' });
		this.queue.push({
			key,
			priority,
			requestedAt: Date.now(),
			run: async () => {
				try {
					this.remember(key, { state: 'ready', value: await produce() });
				} catch (e) {
					this.remember(key, { state: 'error', message: errorMessage(e, this.settings) });
				}
			},
		});
		void this.pump();
		return { state: 'pending' };
	}

	private async pump() {
		if (this.running) return;
		this.running = true;
		try {
			while (this.queue.length > 0) {
				const now = Date.now();
				const background = this.backgroundAllowed();
				this.queue = this.queue.filter((j) => {
					// Only speculative prefetches expire; scans and hovers always finish.
					// On battery (when paused) queued scans and prefetches are dropped until plugged in.
					const keep =
						j.priority === 'hover' ||
						j.priority === 'tone' ||
						(background && (j.priority !== 'prefetch' || now - j.requestedAt < STALE_MS));
					if (!keep) this.cache.delete(j.key);
					return keep;
				});
				this.queue.sort(
					(a, b) =>
						PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || b.requestedAt - a.requestedAt,
				);
				const job = this.queue.shift();
				if (!job) break;
				await job.run();
			}
		} finally {
			this.running = false;
		}
	}

	private async chat(spec: PromptSpec): Promise<any> {
		const s = this.settings;
		const temperature = Math.min(s.temperature, spec.maxTemperature ?? s.temperature);
		const content =
			s.provider === 'openrouter'
				? await this.chatOpenRouter(spec, temperature)
				: await this.chatOllama(spec, temperature);
		try {
			return JSON.parse(content);
		} catch {
			const m = /\{[\s\S]*\}/.exec(content);
			if (m) return JSON.parse(m[0]);
			throw new Error('The model did not return valid JSON');
		}
	}

	private async chatOllama(spec: PromptSpec, temperature: number): Promise<string> {
		const s = this.settings;
		const res = await this.http({
			url: `${trimUrl(s.ollamaUrl)}/api/chat`,
			method: 'POST',
			body: JSON.stringify({
				model: s.model,
				messages: spec.messages,
				stream: false,
				format: spec.format,
				// Thinking models (qwen3, deepseek-r1) would otherwise spend seconds reasoning first.
				think: false,
				// Harper Plus battery fix: was 15m, which kept the model resident (8 GB for
				// gemma3:12b) long after the last request.
				keep_alive: this.onBattery ? '2m' : '5m',
				options: { temperature, num_predict: spec.numPredict },
			}),
		});
		if (res.status !== 200) {
			throw new Error(res.json?.error ?? `Ollama returned HTTP ${res.status}`);
		}
		return res.json?.message?.content ?? '';
	}

	/** Dollars spent on OpenRouter since Obsidian started, from each response's `usage.cost`. */
	public sessionCost = 0;
	public lastCost: number | null = null;
	/** Per-model request workarounds learned from OpenRouter errors this session. */
	private adaptations = new Map<string, Adaptation>();

	private async chatOpenRouter(spec: PromptSpec, temperature: number): Promise<string> {
		const s = this.settings;
		if (s.openrouterApiKey.trim() === '') throw new Error('Add an OpenRouter API key in settings');
		if (s.openrouterModel.trim() === '') throw new Error('Choose an OpenRouter model in settings');
		const model = s.openrouterModel.trim();
		let adapt = this.adaptations.get(model) ?? NO_ADAPTATION;
		let res: { status: number; json: any };
		for (;;) {
			res = await this.http({
				url: `${OPENROUTER_API}/chat/completions`,
				method: 'POST',
				headers: openRouterHeaders(s),
				body: JSON.stringify(openRouterBody(s, spec, temperature, adapt)),
			});
			if (res.status === 200) break;
			const next = adaptAfterError(s, res.status, String(res.json?.error?.message ?? ''), adapt);
			if (next == null) break;
			// Remember the workaround so later requests to this model skip the failing attempt.
			adapt = next;
			this.adaptations.set(model, adapt);
		}
		if (res.status !== 200) {
			const err = res.json?.error;
			const raw = err?.metadata?.raw ? ` (${String(err.metadata.raw).slice(0, 200)})` : '';
			throw new Error(
				err?.message
					? `OpenRouter: ${err.message}${raw}`
					: `OpenRouter returned HTTP ${res.status}`,
			);
		}
		const cost = Number(res.json?.usage?.cost);
		if (Number.isFinite(cost)) {
			this.lastCost = cost;
			this.sessionCost += cost;
		}
		const choice = res.json?.choices?.[0];
		if (choice?.error?.message) throw new Error(`OpenRouter: ${choice.error.message}`);
		const content = choice?.message?.content;
		if (typeof content !== 'string' || content.trim() === '') {
			throw new Error(
				choice?.finish_reason === 'length'
					? 'The model ran out of tokens'
					: 'The model returned an empty answer',
			);
		}
		return content;
	}

	/** Structured-output models on OpenRouter, limited to ones with a ZDR endpoint when ZDR is on. */
	public async listOpenRouterModels(): Promise<{ id: string; label: string }[]> {
		const res = await this.http({ url: `${OPENROUTER_API}/models`, method: 'GET' });
		if (res.status !== 200) throw new Error(`OpenRouter returned HTTP ${res.status}`);
		let zdr: Set<string> | null = null;
		if (this.settings.openrouterZdr) {
			const z = await this.http({ url: `${OPENROUTER_API}/endpoints/zdr`, method: 'GET' });
			if (z.status === 200) zdr = parseZdrIds(z.json);
		}
		return parseModels(res.json, zdr).map((m: OpenRouterModel) => ({
			id: m.id,
			label: modelLabel(m),
		}));
	}

	/** Lists installed model names from Ollama's `/api/tags`. */
	public async listModels(url?: string): Promise<string[]> {
		const res = await this.http({
			url: `${trimUrl(url ?? this.settings.ollamaUrl)}/api/tags`,
			method: 'GET',
		});
		if (res.status !== 200) throw new Error(`Ollama returned HTTP ${res.status}`);
		return ((res.json?.models ?? []) as { name: string }[]).map((m) => m.name).sort();
	}

	public rewriteKey(target: string, goal: RewriteGoal): string {
		const s = this.settings;
		return `rw${PROMPT_VERSION}:${activeModel(s)}:${s.rewriteCount}:${hash(s.styleNote)}:${hash(goalKey(goal))}:${hash(target)}`;
	}

	public requestRewrites(
		target: string,
		context: string,
		goal: RewriteGoal,
		priority: Priority,
	): { key: string; status: Status<string[]> } {
		const key = this.rewriteKey(target, goal);
		const status = this.request<string[]>(key, priority, async () => {
			const s = this.settings;
			const out = await this.chat(
				rewritePrompt(target, context, goal, s.rewriteCount, s.styleNote),
			);
			let rewrites = cleanRewrites(target, out?.rewrites, s.rewriteCount);
			if (goal.kind === 'fix' && isLongSentenceProblem(goal.problem)) {
				rewrites = keepFaithfulSplits(target, rewrites);
			}
			if (rewrites.length === 0) throw new Error('No rewrites came back');
			return rewrites;
		});
		return { key, status };
	}

	public toneKey(text: string): string {
		return `tone:${activeModel(this.settings)}:${hash(text)}`;
	}

	public requestTone(
		text: string,
		priority: Priority = 'tone',
	): { key: string; status: Status<ToneReport> } {
		const key = this.toneKey(text);
		const status = this.request<ToneReport>(key, priority, async () => {
			const out = await this.chat(tonePrompt(text.slice(0, 6000), this.settings.styleNote));
			return {
				tones: Array.isArray(out?.tones) ? out.tones.map(String).slice(0, 3) : [],
				formality: String(out?.formality ?? ''),
				confidence: String(out?.confidence ?? ''),
				summary: String(out?.summary ?? ''),
			};
		});
		return { key, status };
	}

	/** Problem types the scan looks for under the current settings. */
	public scanTypes(): FindingType[] {
		const s = this.settings;
		const types: FindingType[] = [];
		if (s.clarity || s.wordChoice) types.push('grammar');
		if (s.clarity) types.push('clarity', 'conciseness');
		if (s.wordChoice) types.push('word_choice', 'fluency');
		return types;
	}

	/**
	 * Returns cached findings for `text` and queues scans for paragraphs that have settled.
	 * `onChange` fires whenever new findings arrive or a paragraph becomes ready to scan.
	 * A paragraph holding the caret (`caret`, an offset into `text`) whose last sentence is
	 * unfinished waits `unfinishedIdleMs` instead of `scanIdleMs`, so mid-sentence pauses do not
	 * trigger a scan but stopping for a while still does.
	 * `scope` names the caller: paragraphs that vanish from one scope's text stop waiting, while
	 * other scopes' (another browser tab or field sharing this engine) keep their idle timers.
	 */
	public scan(
		text: string,
		onChange: () => void,
		caret: number | null = null,
		scope = '',
	): Finding[] {
		const s = this.settings;
		const types = this.scanTypes();
		if (!s.enabled || types.length === 0) return [];

		const findings: Finding[] = [];
		const now = Date.now();
		let soonest = Number.POSITIVE_INFINITY;
		const paragraphs = proseParagraphs(text).slice(0, s.maxParagraphsPerNote);
		const live = new Set<string>();
		let firstSeen = this.firstSeen.get(scope);
		if (!firstSeen) {
			firstSeen = new Map();
			this.firstSeen.set(scope, firstSeen);
		}

		for (const p of paragraphs) {
			const key = `scan${PROMPT_VERSION}:${activeModel(s)}:${types.join(',')}:${hash(s.styleNote)}:${hash(p.text)}`;
			this.liveScanKeys.add(key);
			live.add(key);
			const cached = this.peek<Omit<Finding, 'from' | 'to'>[]>(key);
			if (cached?.state === 'ready') {
				for (const f of cached.value) {
					const r = locate(p.text, f.quote);
					if (r) findings.push({ ...f, from: p.from + r.from, to: p.from + r.to });
				}
				continue;
			}
			if (cached) continue;
			if (!this.backgroundAllowed()) continue;

			const seen = firstSeen.get(key) ?? now;
			firstSeen.set(key, seen);
			const waited = now - seen;
			const writing =
				caret != null && caret >= p.from && caret <= p.to && !isFinishedSentence(p.text);
			const idle = writing ? unfinishedIdleMs(s) : s.scanIdleMs;
			if (waited < idle) {
				soonest = Math.min(soonest, idle - waited);
				continue;
			}
			const unsubscribe = this.subscribe(key, () => {
				unsubscribe();
				onChange();
			});
			this.request(key, 'scan', async () => {
				const out = await this.chat(scanPrompt(p.text, types, this.settings.styleNote));
				const issues: Omit<Finding, 'from' | 'to'>[] = [];
				for (const issue of Array.isArray(out?.issues) ? out.issues : []) {
					if (typeof issue?.quote !== 'string' || !types.includes(issue.type)) continue;
					const r = locate(p.text, issue.quote);
					if (!r || isNoiseSpan(p.text, r)) continue;
					const quote = p.text.slice(r.from, r.to);
					const fix = cleanRewrites(quote, [issue.fix], 1)[0];
					if (fix == null || droppedNames(quote, fix).length > 0) continue;
					const words = quote.split(/\s+/).length;
					if (words < 2 && issue.type !== 'word_choice' && issue.type !== 'grammar') continue;
					// A "small" fix that rewrites most of its quote is really a different suggestion.
					if (
						(issue.type === 'word_choice' || issue.type === 'grammar') &&
						removedShare(quote, fix) > 0.7 &&
						words > 3
					)
						continue;
					if (dropsProtectedText(quote, fix)) continue;
					// A correction that only deletes words is a style cut, unless it removes a doubled word.
					if (issue.type === 'grammar' && isPureCut(quote, fix)) continue;
					// Punctuation-only edits are Harper's job unless the scan calls them an error.
					if (issue.type !== 'grammar' && letters(quote) === letters(fix)) continue;
					// One flag per stretch of text; the model lists errors first, so the first one wins.
					if (
						issues.some((o) => {
							const or = locate(p.text, o.quote);
							return or != null && or.from < r.to && or.to > r.from;
						})
					)
						continue;
					issues.push({
						quote,
						fix,
						type: issue.type,
						reason: String(issue.reason ?? '').trim(),
						id: hash(quote),
						paragraph: p.text,
					});
				}
				return issues;
			});
		}

		for (const key of firstSeen.keys()) {
			if (!live.has(key)) firstSeen.delete(key);
		}

		if (Number.isFinite(soonest)) {
			clearTimeout(this.scanTimers.get(scope));
			this.scanTimers.set(scope, setTimeout(onChange, soonest + 50));
		}

		const ignored = new Set(s.ignored);
		const visible = findings.filter((f) => !ignored.has(f.id));
		// The scan already wrote a correction, so cards and underlines use it without a second call.
		for (const f of visible) {
			const key = this.rewriteKey(f.quote, findingGoal(f));
			if (!this.cache.has(key)) this.cache.set(key, { state: 'ready', value: [f.fix] });
		}
		return visible;
	}
}

/**
 * How long a paragraph whose last sentence is still being written must sit unchanged before it is
 * scanned: long enough that the author has stopped writing, not just paused mid-thought.
 */
export function unfinishedIdleMs(s: Pick<AiSettings, 'scanIdleMs'>): number {
	return Math.max(s.scanIdleMs * 3, 6000);
}

/** The rewrite goal for a finding's card. */
export function findingGoal(f: Pick<Finding, 'type' | 'reason'>): RewriteGoal {
	return { kind: 'finding', findingType: f.type, reason: f.reason };
}

function isPureCut(before: string, after: string): boolean {
	const parts = wordDiff(before, after);
	if (parts.some((p) => p.kind === 'ins') || !parts.some((p) => p.kind === 'del')) return false;
	return !/\b(\w+)\s+\1\b/i.test(before);
}

function letters(s: string): string {
	return s.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
}

/** Share of `before` that `after` deletes, from 0 to 1. */
function removedShare(before: string, after: string): number {
	const removed = wordDiff(before, after)
		.filter((p) => p.kind === 'del')
		.reduce((n, p) => n + p.text.length, 0);
	return before.length === 0 ? 1 : removed / before.length;
}

/**
 * Keeps sentence splits that only re-punctuate the original, dropping ones that cut names or more
 * than a few words. Falls back to the most faithful one so the card is never empty.
 */
function keepFaithfulSplits(original: string, rewrites: string[]): string[] {
	const words = (s: string) => s.match(/[\p{L}\p{N}'’]+/gu)?.map((w) => w.toLowerCase()) ?? [];
	const lost = (r: string) => {
		const pool = words(r);
		let n = 0;
		for (const w of words(original)) {
			const i = pool.indexOf(w);
			if (i >= 0) pool.splice(i, 1);
			else n++;
		}
		return n;
	};
	const limit = Math.max(3, Math.round(words(original).length * 0.12));
	const ok = rewrites.filter((r) => lost(r) <= limit && droppedNames(original, r).length === 0);
	if (ok.length > 0) return ok;
	const best = [...rewrites].sort((a, b) => lost(a) - lost(b))[0];
	return best ? [best] : [];
}

function trimUrl(url: string): string {
	return url.trim().replace(/\/+$/, '');
}

function errorMessage(e: unknown, s: AiSettings): string {
	const msg = e instanceof Error ? e.message : String(e);
	if (/ECONNREFUSED|Failed to fetch|NetworkError|net::|ERR_CONNECTION|ENOTFOUND/i.test(msg)) {
		return s.provider === 'openrouter'
			? 'OpenRouter is not reachable (offline?)'
			: `Ollama is not reachable at ${s.ollamaUrl}`;
	}
	return msg;
}
