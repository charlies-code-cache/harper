import type { Priority, Status } from '@hp-ai/AiEngine';
import {
	goalHeading,
	type RewriteEngine,
	renderRewriteSection,
	rewriteClusters,
	toneSummary,
} from '@hp-ai/aiUi';
import { wordDiff } from '@hp-ai/diff';
import { type FindingType, findingLabel, goalKey, type RewriteGoal } from '@hp-ai/prompts';
import { type AiSettings, TONES, withAiDefaults } from '@hp-ai/settings';
import { lineAround, sentenceAround } from '@hp-ai/text';
import { SuggestionKind } from 'harper.js';
import type {
	ActiveHighlight,
	AiCardSection,
	AiCommand,
	AiRewriteSection,
	IgnorableLintBox,
	ProviderLintOptions,
	ToneBadge,
	UnpackedLint,
	UnpackedLintGroups,
} from 'lint-framework';
import { editableField, focusedField, selectionOrLine } from './editSelection';
import { AI_SETTINGS_KEY, type AiRequest, type AiResponse, type WireFinding } from './protocol';
import { openRewriteModal } from './rewriteModal';

/** Rule names for AI findings; lint-framework hides "Report" for anything with this prefix. */
export const AI_RULE_PREFIX = 'HarperPlus';
const AI_HASH_PREFIX = 'hp:';

/** AI finding types drawn in Harper's matching lint colors. */
const FINDING_KIND: Record<FindingType, UnpackedLint['lint_kind']> = {
	grammar: 'Grammar',
	clarity: 'Readability',
	conciseness: 'Redundancy',
	word_choice: 'WordChoice',
	fluency: 'Style',
};

/** Harper lint kinds whose fix is about the whole sentence, so AI rewrites help (same as Obsidian). */
const SENTENCE_LEVEL_KINDS = new Set([
	'Readability',
	'Style',
	'Redundancy',
	'Repetition',
	'WordChoice',
	'Enhancement',
	'WordOrder',
	'Usage',
]);
const SPELLING_KINDS = new Set(['Spelling', 'Typo', 'Eggcorn', 'Malapropism']);

let settings: AiSettings = withAiDefaults(null);
chrome.storage.local
	.get(AI_SETTINGS_KEY)
	.then((s) => {
		settings = withAiDefaults(s[AI_SETTINGS_KEY]);
	})
	.catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
	if (area === 'local' && AI_SETTINGS_KEY in changes) {
		settings = withAiDefaults(changes[AI_SETTINGS_KEY].newValue);
		rewriteCache.clear();
	}
});

async function send(req: AiRequest): Promise<AiResponse | undefined> {
	try {
		return await chrome.runtime.sendMessage(req);
	} catch {
		// The background page may be restarting; the next poll retries.
		return undefined;
	}
}

// ---------- AI findings as lints ----------

/** Re-lints once no card is open (set by `onAiFindingsChanged`). */
let relintWhenIdle: () => void = () => {};
/** Whether a card is open (set by `onAiFindingsChanged`). */
let cardIsOpen: () => boolean = () => false;

/**
 * Runs `relint` whenever the background says AI findings changed, as Obsidian's onChange re-lints,
 * and when a rewrite lands that splits a lint. Like Obsidian it waits while a card is open,
 * because re-linting closes it.
 */
export function onAiFindingsChanged(relint: () => void, cardOpen: () => boolean) {
	cardIsOpen = cardOpen;
	let queued = false;
	const later = () => {
		if (cardOpen()) {
			setTimeout(later, 1500);
			return;
		}
		queued = false;
		relint();
	};
	relintWhenIdle = () => {
		if (queued) return;
		queued = true;
		later();
	};
	chrome.runtime.onMessage.addListener((msg: AiResponse | undefined) => {
		if (msg?.kind !== 'aiChanged') return;
		scanCache.clear();
		relintWhenIdle();
	});
}

/** One scan request per text per second at most; LintFramework re-lints on every keystroke. */
const scanCache = new Map<string, { at: number; result: Promise<WireFinding[]> }>();

function scanFindings(text: string, domain: string, field?: string): Promise<WireFinding[]> {
	const now = Date.now();
	const hit = scanCache.get(text);
	if (hit && now - hit.at < 1000) return hit.result;
	const result = send({ kind: 'aiScan', domain, text, field }).then((r) =>
		r?.kind === 'aiScan' ? r.findings : [],
	);
	scanCache.set(text, { at: now, result });
	if (scanCache.size > 50) scanCache.delete(scanCache.keys().next().value!);
	return result;
}

function escapeHtml(s: string): string {
	return s.replace(
		/[&<>"']/g,
		(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
	);
}

/** AI findings by id, for their cards; refreshed by every scan. */
const findingsById = new Map<string, WireFinding>();

/** The rewrite goal for a finding's card (Obsidian's `findingGoal`). */
function findingGoal(f: WireFinding): RewriteGoal {
	return { kind: 'finding', findingType: f.type, reason: f.reason };
}

/**
 * Obsidian's `splitForDisplay` for a finding: one underline (and card) per edit its fix makes,
 * so only the changed words are underlined; the whole quote when the fix rewrites too much.
 * Each piece's hash carries its edit (`hp:<id>#<from>-<to>`, offsets into the quote).
 */
function findingLints(f: WireFinding, text: string): UnpackedLint[] {
	const whole = findingToLint(f, text);
	const clusters = rewriteClusters(f.quote, f.fix);
	if (clusters == null) return [whole];
	return clusters.map((c) => {
		const lead = c.before.length - c.before.trimStart().length;
		const trail = c.before.length - c.before.trimEnd().length;
		const start = f.from + c.from + lead;
		const end = Math.max(start + 1, f.from + c.to - trail);
		return {
			...whole,
			span: { start, end },
			problem_text: text.slice(start, end),
			suggestions: [{ kind: SuggestionKind.Replace, replacement_text: c.after.trim() }],
			context_hash: `${whole.context_hash}#${c.from}-${c.to}`,
		};
	});
}

/** The finding id and focused edit encoded in an AI lint's hash by `findingLints`. */
function parseAiHash(hash: string): { id: string; focus: { from: number; to: number } | null } {
	const [id, edit] = hash.slice(AI_HASH_PREFIX.length).split('#');
	const m = edit?.match(/^(\d+)-(\d+)$/);
	return { id, focus: m ? { from: Number(m[1]), to: Number(m[2]) } : null };
}

/** Same title and message as Obsidian's `findingToDiagnostic`. */
function findingToLint(f: WireFinding, text: string): UnpackedLint {
	findingsById.set(f.id, f);
	// The scan already wrote a correction, so the card shows it without a second call (as AiEngine does).
	const key = rewriteKey(f.quote, findingGoal(f));
	if (!rewriteCache.has(key)) rewriteCache.set(key, { state: 'ready', value: [f.fix] });
	const message =
		f.reason.length > 0 ? f.reason : `Possible ${findingLabel(f.type).toLowerCase()} issue.`;
	return {
		span: { start: f.from, end: f.to },
		message_html: `<p>${escapeHtml(message)}</p>`,
		problem_text: f.quote,
		lint_kind: FINDING_KIND[f.type],
		lint_kind_pretty: goalHeading(findingGoal(f)),
		suggestions: [{ kind: SuggestionKind.Replace, replacement_text: f.fix }],
		context_hash: AI_HASH_PREFIX + f.id,
		source: text,
		severity: 'info',
	};
}

/** Wraps Harper's lint provider so AI findings arrive as extra lint groups. */
export function withAiLints(
	harper: (text: string, domain: string, options?: any) => Promise<UnpackedLintGroups>,
): (text: string, domain: string, options?: ProviderLintOptions) => Promise<UnpackedLintGroups> {
	return async (text, domain, providerOptions) => {
		const { scanScope, ...options } = providerOptions ?? {};
		const groups = await harper(text, domain, providerOptions && options);
		if (!settings.enabled || text.length < 40 || options?.language === 'typst') {
			return splitLints(groups);
		}
		if (settings.timing === 'prefetch') prefetchRewrites(groups, domain);
		if (!settings.clarity && !settings.wordChoice) return splitLints(groups);

		const findings = await scanFindings(text, domain, scanScope);
		if (findings.length === 0) return splitLints(groups);

		const harperLints = Object.values(groups).flat();
		const merged: UnpackedLintGroups = { ...groups };
		for (const f of findings) {
			if (text.slice(f.from, f.to) !== f.quote) continue;
			// An AI flag on words Harper already flags would only stack a second underline.
			const overlaps = harperLints.some(
				(h) => f.from < h.span.end && f.to > h.span.start && h.span.end - h.span.start < 60,
			);
			if (overlaps) continue;
			const rule = `${AI_RULE_PREFIX}${findingLabel(f.type).replace(/\W/g, '')}`;
			merged[rule] = [...(merged[rule] ?? []), ...findingLints(f, text)];
		}
		return splitLints(merged);
	};
}

/**
 * The rest of Obsidian's `splitForDisplay`, for Harper lints. A lint whose card is an AI rewrite
 * (no Harper fix) gets one underline per edit once the rewrite is known, or its whole sentence when
 * the rewrite changes too much to split; until then, and for any other lint longer than four
 * words, only its first three words are underlined. Fixes and the card still cover the whole lint.
 */
function splitLints(groups: UnpackedLintGroups): UnpackedLintGroups {
	const out: UnpackedLintGroups = {};
	for (const [rule, lints] of Object.entries(groups)) {
		out[rule] = rule.startsWith(AI_RULE_PREFIX)
			? lints
			: lints.flatMap((lint) => splitLint(lint, rule));
	}
	return out;
}

/** Rewrite keys whose lints have been split; they stay split even while a card is open. */
const settled = new Set<string>();

function splitLint(lint: UnpackedLint, rule: string): UnpackedLint[] {
	if (lint.suggestions.length === 0 && wantsRewrites(lint, rule)) {
		const { job, span, key } = jobFor(lint);
		const status = rewriteCache.get(key);
		// LintFramework re-lints often, but a split that closed an open card would be jarring:
		// like Obsidian, which does not re-lint while a card is open, wait for it to close.
		if (status?.state === 'ready' && (settled.has(key) || !cardIsOpen())) {
			settled.add(key);
			// `underline` is relative to the lint, the edits to its sentence.
			const rel = span.start - lint.span.start;
			const clusters = rewriteClusters(job.target, status.value[0]);
			if (clusters == null) {
				return [{ ...lint, underline: { start: rel, end: rel + job.target.length } }];
			}
			return clusters.map((c) => {
				const lead = c.before.length - c.before.trimStart().length;
				const trail = c.before.length - c.before.trimEnd().length;
				const start = rel + c.from + lead;
				return { ...lint, underline: { start, end: Math.max(start + 1, rel + c.to - trail) } };
			});
		}
		if (status == null) watchRewrite(key, job);
	}
	const underline = anchorRange(lint.problem_text);
	return [underline ? { ...lint, underline } : lint];
}

/** Obsidian's `anchorRange`: the first three words of a flag longer than four, else undefined. */
function anchorRange(problem: string): { start: number; end: number } | undefined {
	const words = [...problem.matchAll(/\S+/g)];
	if (words.length <= 4) return undefined;
	const third = words[2];
	return { start: 0, end: third.index! + third[0].length };
}

/** The edit of a split lint's AI rewrite that its underline marks (Obsidian's per-piece `focus`). */
function focusFor(lint: UnpackedLint): { from: number; to: number } | null {
	const u = lint.underline;
	const { job, span, key } = jobFor(lint);
	const status = rewriteCache.get(key);
	if (u == null || status?.state !== 'ready') return null;
	const clusters = rewriteClusters(job.target, status.value[0]);
	const pos = u.start - (span.start - lint.span.start);
	const c = [...(clusters ?? [])].reverse().find((c) => c.from <= pos);
	return c ? { from: c.from, to: c.to } : null;
}

const watched = new Set<string>();

/**
 * Obsidian's `watchKey`: re-lints once a queued rewrite lands so its edits get their own
 * underlines. Rewrites nobody asked for yet are not watched (the next lint pass looks again).
 */
function watchRewrite(key: string, job: RewriteJob) {
	if (watched.has(key)) return;
	watched.add(key);
	const step = async () => {
		if (!rewriteCache.has(key)) {
			const r = await send({ kind: 'aiPeekRewrites', target: job.target, goal: fixGoal(job) });
			const status = r?.kind === 'aiPeek' ? r.status : null;
			if (status?.state === 'pending') {
				setTimeout(step, 1000);
				return;
			}
			watched.delete(key);
			if (status == null || rewriteCache.has(key)) return;
			rewriteCache.set(key, status);
			for (const cb of rewriteListeners.get(key) ?? []) cb();
		} else watched.delete(key);
		relintWhenIdle();
	};
	// Give a prefetch or hover request sent in this lint pass time to reach the background.
	setTimeout(step, 500);
}

/** Routes "Dismiss" on an AI finding to the AI ignore list; returns false for Harper lints. */
export async function ignoreAiFinding(hash: string): Promise<boolean> {
	if (!hash.startsWith(AI_HASH_PREFIX)) return false;
	await send({ kind: 'aiIgnore', id: parseAiHash(hash).id });
	scanCache.clear();
	return true;
}

/** "Disable rule" on an AI finding turns off that family of AI checks; false for Harper rules. */
export async function disableAiRule(ruleId: string): Promise<boolean> {
	if (!ruleId.startsWith(AI_RULE_PREFIX)) return false;
	const family = ruleId.slice(AI_RULE_PREFIX.length);
	const patch: Partial<AiSettings> = /Word|Fluen/.test(family)
		? { wordChoice: false }
		: { clarity: false };
	const next = withAiDefaults({ ...settings, ...patch });
	await chrome.storage.local.set({ [AI_SETTINGS_KEY]: next });
	scanCache.clear();
	return true;
}

// ---------- AI rewrites on Harper's own popups ----------

type RewriteJob = { target: string; context: string; problem: string };

const rewriteCache = new Map<string, Status<string[]>>();
const inflight = new Set<string>();
const prefetched = new Set<string>();

function plain(html: string): string {
	const div = document.createElement('div');
	div.innerHTML = html;
	return (div.textContent ?? '').trim();
}

function wantsRewrites(lint: UnpackedLint, rule: string): boolean {
	if (!settings.enabled || !settings.rewrites) return false;
	if (rule.startsWith(AI_RULE_PREFIX) || SPELLING_KINDS.has(lint.lint_kind)) return false;
	return settings.rewriteScope === 'all' || SENTENCE_LEVEL_KINDS.has(lint.lint_kind);
}

/**
 * Where the lint really sits in `lint.source`. LintFramework shifts CodeMirror spans by the
 * number of preceding line breaks, so search forward for the offset that matches.
 */
function sourceSpan(lint: UnpackedLint): { start: number; end: number; delta: number } {
	const { start, end } = lint.span;
	const len = end - start;
	for (let k = 0; k <= 200; k++) {
		const s = start + k;
		if (lint.source.slice(s, s + len) !== lint.problem_text) continue;
		const breaks = (lint.source.slice(0, s).match(/\n/g) ?? []).length;
		if (k === 0 || breaks === k) return { start: s, end: s + len, delta: k };
	}
	return { start, end, delta: 0 };
}

function jobFor(lint: UnpackedLint) {
	const at = sourceSpan(lint);
	const sentence = sentenceAround(lint.source, at.start, at.end);
	const line = lineAround(lint.source, at.start);
	const job: RewriteJob = {
		target: lint.source.slice(sentence.from, sentence.to),
		context: lint.source.slice(line.from, line.to),
		problem: plain(lint.message_html) || lint.lint_kind_pretty,
	};
	// Span in the element's own coordinates, for applying the rewrite.
	const span = { start: sentence.from - at.delta, end: sentence.to - at.delta };
	return { job, span, key: rewriteKey(job.target, fixGoal(job)) };
}

function fixGoal(job: RewriteJob): RewriteGoal {
	return { kind: 'fix', problem: job.problem };
}

/** Who to tell when a rewrite status lands, keyed like `rewriteCache`. */
const rewriteListeners = new Map<string, Set<() => void>>();

function rewriteKey(target: string, goal: RewriteGoal): string {
	return `${goalKey(goal)}\u0000${target}`;
}

function poll(
	key: string,
	job: RewriteJob & { goal?: RewriteGoal; command?: boolean },
	priority: Priority,
	onDone?: () => void,
) {
	if (inflight.has(key)) return;
	inflight.add(key);
	const step = async () => {
		const r = await send({ kind: 'aiRewrites', domain: location.hostname, ...job, priority });
		const status: Status<string[]> =
			r?.kind === 'aiRewrites' ? r.status : { state: 'error', message: 'Harper Plus is reloading' };
		if (status.state === 'pending' && priority !== 'prefetch') {
			setTimeout(step, 700);
			return;
		}
		inflight.delete(key);
		if (status.state !== 'pending') {
			rewriteCache.set(key, status);
			onDone?.();
			for (const cb of rewriteListeners.get(key) ?? []) cb();
		}
	};
	void step();
}

function prefetchRewrites(groups: UnpackedLintGroups, domain: string) {
	if (domain !== location.hostname) return;
	for (const [rule, lints] of Object.entries(groups)) {
		for (const lint of lints) {
			if (!wantsRewrites(lint, rule)) continue;
			const { job, key } = jobFor(lint);
			if (prefetched.has(key) || rewriteCache.has(key)) continue;
			prefetched.add(key);
			poll(key, job, 'prefetch');
		}
	}
}

function diffHtml(before: string, after: string): string {
	let out = '';
	let lastDel = false;
	for (const part of wordDiff(before, after)) {
		const t = escapeHtml(part.text);
		if (part.kind === 'same') out += t;
		else if (part.kind === 'del') out += `<del>${t}</del>`;
		else out += `${lastDel && /^[\p{L}\p{N}]/u.test(part.text) ? ' ' : ''}<ins>${t}</ins>`;
		lastDel = part.kind === 'del';
	}
	return out;
}

/** lint-framework calls this on every popup render for the open lint. */
export function aiRewriteSection(
	box: IgnorableLintBox,
	rerender: () => void,
): AiRewriteSection | null {
	const lint = box.lint;
	if (!box.applyAt || !wantsRewrites(lint, box.rule)) return null;
	const { job, span, key } = jobFor(lint);
	if (job.target.trim().split(/\s+/).length < 3) return null;

	const heading = 'Harper Plus rewrites';
	const status = rewriteCache.get(key);
	if (!status) {
		poll(key, job, 'hover', () => setTimeout(rerender, 0));
		return { heading, state: 'pending', options: [] };
	}
	if (status.state === 'error')
		return { heading, state: 'error', message: status.message, options: [] };
	if (status.state === 'pending') return { heading, state: 'pending', options: [] };
	return {
		heading,
		state: 'ready',
		options: status.value.map((rewrite) => ({
			html: diffHtml(job.target, rewrite),
			title: `Replace the sentence with: ${rewrite}`,
			apply: () => box.applyAt!(span, rewrite),
		})),
	};
}

/**
 * `AiEngine`'s rewrite calls for the Obsidian rewrite section, answered by the background page.
 * Statuses are polled while pending and cached here, so reopening a card is instant.
 */
const proxyEngine: RewriteEngine = {
	requestRewrites(target, context, goal, priority) {
		const key = rewriteKey(target, goal);
		const cached = rewriteCache.get(key);
		if (cached) return { key, status: cached };
		const problem = goal.kind === 'fix' ? goal.problem : '';
		poll(key, { target, context, problem, goal }, priority);
		return { key, status: { state: 'pending' } };
	},
	subscribe(key, cb) {
		let set = rewriteListeners.get(key);
		if (!set) {
			set = new Set();
			rewriteListeners.set(key, set);
		}
		set.add(cb);
		return () => set?.delete(cb);
	},
	peek<T>(key: string) {
		return rewriteCache.get(key) as Status<T> | undefined;
	},
};

/**
 * The AI part of the harper+ hover card, built by the Obsidian plugin's own
 * `renderRewriteSection` with the same options `State.ts` gives Harper lints.
 */
export function aiCardSection(
	box: IgnorableLintBox,
	onResize: () => void,
	onHighlight: (highlight: ActiveHighlight) => void,
): AiCardSection | null {
	const lint = box.lint;
	const applyAt = box.applyAt;
	if (!applyAt || !settings.enabled) return null;
	const apply = (from: number, to: number, text: string) => {
		void Promise.resolve(applyAt({ start: from, end: to }, text)).catch(console.error);
		return true;
	};
	const common = {
		engine: proxyEngine,
		settings,
		showTones: settings.toneRewrites,
		focus: null,
		apply: (t: { from: number; to: number }, text: string) => apply(t.from, t.to, text),
		applyRange: (from: number, to: number, _expected: string, text: string) =>
			apply(from, to, text),
		highlight: (
			_dom: HTMLElement,
			sentence: { from: number; to: number },
			words: { from: number; to: number }[],
		) =>
			onHighlight({
				sentence: { start: sentence.from, end: sentence.to },
				words: words.map((w) => ({ start: w.from, end: w.to })),
			}),
		onResize,
		// A rewrite that lands while the card is open splits the lint once the card closes.
		onReady: () => relintWhenIdle(),
	};

	if (box.rule.startsWith(AI_RULE_PREFIX)) {
		const { id, focus } = parseAiHash(lint.context_hash);
		const f = findingsById.get(id);
		if (!f) return null;
		// Obsidian's finding card: the flagged words are the target, the rest of the sentence frames them.
		// A split piece sits inside the quote; its shift (`delta`) places the whole quote.
		const { delta } = sourceSpan(lint);
		const at = { start: f.from, end: f.to };
		const around = sentenceAround(lint.source, at.start, at.end);
		const line = lineAround(lint.source, at.start);
		const target = {
			from: f.from - delta,
			to: f.to - delta,
			text: f.quote,
			context: lint.source.slice(line.from, line.to),
			lead: lint.source.slice(Math.min(around.from, at.start), at.start),
			trail: lint.source.slice(at.end, Math.max(around.to, at.end)),
		};
		const section = renderRewriteSection({
			...common,
			goal: findingGoal(f),
			focus,
			resolve: () => target,
		});
		return section && { ...section, replacesSuggestions: true };
	}

	if (!wantsRewrites(lint, box.rule)) return null;
	const { job, span } = jobFor(lint);
	const target = { from: span.start, to: span.end, text: job.target, context: job.context };
	return renderRewriteSection({
		...common,
		goal: fixGoal(job),
		primary: lint.suggestions.length === 0,
		focus: focusFor(lint),
		resolve: () => target,
	});
}

// ---------- Tone detection ----------

function fieldText(el: HTMLElement): string {
	return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
		? el.value
		: el.innerText;
}

/**
 * Obsidian's tone status bar item for the open note, for the text field being written in: checks
 * the tone 4 s after typing stops (500 ms after focusing a field), shows "Tone: ..." while the
 * model works and the top tones once it answers. Off with "Tone detection" or the AI switch.
 *
 * Returns the "Detect tone" command, which checks `el` now and announces the result in a notice.
 */
export function watchTone(
	show: (badge: ToneBadge | null) => void,
	notify: (text: string, duration?: number) => void,
): (el: HTMLElement) => void {
	let field: HTMLElement | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** The command asked for the check under way. */
	let announce = false;

	const detect = async () => {
		if (field == null || !field.isConnected) return;
		if (!settings.enabled || !(settings.toneDetection || announce)) {
			show(null);
			return;
		}
		const announced = announce;
		const body = fieldText(field)
			.replace(/^---\n[\s\S]*?\n---\n/, '')
			.trim();
		if (body.split(/\s+/).length < 12) {
			if (announced) notify('Write a bit more before detecting tone.');
			announce = false;
			show(null);
			return;
		}
		const domain = window.location.hostname.replace(/^www\./, '');
		const res = await send({ kind: 'aiTone', domain, text: body, announce: announced });
		const status = res?.kind === 'aiTone' ? res.status : null;
		if (status?.state !== 'pending') announce = false;
		if (announced && (status == null || status.state === 'error')) {
			notify(`Tone detection failed: ${status?.message ?? 'Harper is off on this site'}`);
		}
		// Not allowed right now (battery, site off): leave the item as it is, like Obsidian.
		if (status == null || status.state === 'error') return;
		if (status.state === 'pending') {
			show({ text: 'Tone: ...' });
			return;
		}
		const t = status.value;
		const details = `Tone: ${t.tones.join(', ') || 'unclear'}\nFormality: ${t.formality}\nConfidence: ${t.confidence}\n${t.summary}\n\nTo change it, select text and use "Rewrite with AI" from the right-click menu.`;
		show(
			settings.toneDetection
				? { text: `Tone: ${toneSummary(t.tones, t.formality)}`, title: t.summary, details }
				: null,
		);
		if (announced) notify(details, 12000);
	};

	const schedule = (el: HTMLElement, delay: number) => {
		field = el;
		if (timer) clearTimeout(timer);
		if (!settings.enabled || !settings.toneDetection) {
			show(null);
			return;
		}
		timer = setTimeout(() => void detect(), delay);
	};

	document.addEventListener(
		'input',
		(e) => {
			const el = editableField(e.target);
			if (el) schedule(el, 4000);
		},
		true,
	);
	document.addEventListener(
		'focusin',
		(e) => {
			const el = editableField(e.target);
			if (el && el !== field) schedule(el, 500);
		},
		true,
	);
	chrome.runtime.onMessage.addListener((msg: AiResponse | undefined) => {
		if (msg?.kind === 'aiToneChanged') void detect();
	});
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local' || !(AI_SETTINGS_KEY in changes)) return;
		const next = withAiDefaults(changes[AI_SETTINGS_KEY].newValue);
		if (!next.enabled || !next.toneDetection) show(null);
		else if (field) schedule(field, 500);
	});

	return (el) => {
		if (timer) clearTimeout(timer);
		field = el;
		announce = true;
		void detect();
	};
}

// ---------- Commands ----------

/** Rewrites asked for by a command: allowed with card rewrites off, and an old error is retried. */
const commandEngine: RewriteEngine = {
	...proxyEngine,
	requestRewrites(target, context, goal, priority) {
		const key = rewriteKey(target, goal);
		const cached = rewriteCache.get(key);
		if (cached && cached.state !== 'error') return { key, status: cached };
		rewriteCache.delete(key);
		const problem = goal.kind === 'fix' ? goal.problem : '';
		poll(key, { target, context, problem, goal, command: true }, priority);
		return { key, status: { state: 'pending' } };
	},
};

/**
 * The Obsidian plugin's AI commands, on the focused text field. Returns false, leaving the key to
 * the page, when AI is off or no text field has focus (Obsidian's `editorCheckCallback`).
 */
export function runAiCommand(
	command: AiCommand,
	notify: (text: string) => void,
	detectTone: (el: HTMLElement) => void,
): boolean {
	const field = settings.enabled ? focusedField() : null;
	if (field == null) return false;
	if (command === 'aiDetectTone') {
		detectTone(field);
		return true;
	}
	const tone = TONES.find((t) => command === `aiTone:${t}`);
	if (command !== 'aiRewrite' && !(tone && settings.toneRewrites)) return false;
	const sel = selectionOrLine(field);
	if (sel == null) {
		notify('Select some text (or put the cursor on a line) to rewrite.');
		return true;
	}
	const goal: RewriteGoal = tone
		? { kind: 'tone', tone }
		: { kind: 'fix', problem: 'Improve clarity and flow.' };
	openRewriteModal(commandEngine, sel, goal, notify);
	return true;
}

/** Runs the AI commands picked from the browser's right-click menu in this frame. */
export function onMenuCommand(run: (command: AiCommand) => void) {
	chrome.runtime.onMessage.addListener((msg: AiResponse | undefined) => {
		if (msg?.kind === 'aiCommand') run(msg.command);
	});
}
