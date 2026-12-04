import type { Status } from '@hp-ai/AiEngine';
import { wordDiff } from '@hp-ai/diff';
import { type FindingType, findingLabel } from '@hp-ai/prompts';
import { type AiSettings, withAiDefaults } from '@hp-ai/settings';
import { lineAround, sentenceAround } from '@hp-ai/text';
import { SuggestionKind } from 'harper.js';
import type {
	AiRewriteSection,
	IgnorableLintBox,
	UnpackedLint,
	UnpackedLintGroups,
} from 'lint-framework';
import { AI_SETTINGS_KEY, type AiRequest, type AiResponse, type WireFinding } from './protocol';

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

/** One scan request per text per second at most; LintFramework re-lints on every keystroke. */
const scanCache = new Map<string, { at: number; result: Promise<WireFinding[]> }>();

function scanFindings(text: string, domain: string): Promise<WireFinding[]> {
	const now = Date.now();
	const hit = scanCache.get(text);
	if (hit && now - hit.at < 1000) return hit.result;
	const result = send({ kind: 'aiScan', domain, text }).then((r) =>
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

function findingToLint(f: WireFinding, text: string): UnpackedLint {
	return {
		span: { start: f.from, end: f.to },
		message_html: `<p>${escapeHtml(f.reason || findingLabel(f.type))}</p>`,
		problem_text: f.quote,
		lint_kind: FINDING_KIND[f.type],
		lint_kind_pretty: `AI: ${findingLabel(f.type)}`,
		suggestions: [{ kind: SuggestionKind.Replace, replacement_text: f.fix }],
		context_hash: AI_HASH_PREFIX + f.id,
		source: text,
	};
}

/** Wraps Harper's lint provider so AI findings arrive as extra lint groups. */
export function withAiLints(
	harper: (text: string, domain: string, options?: any) => Promise<UnpackedLintGroups>,
): (text: string, domain: string, options?: any) => Promise<UnpackedLintGroups> {
	return async (text, domain, options) => {
		const groups = await harper(text, domain, options);
		if (!settings.enabled || text.length < 40 || options?.language === 'typst') {
			return groups;
		}
		if (settings.timing === 'prefetch') prefetchRewrites(groups, domain);
		if (!settings.clarity && !settings.wordChoice) return groups;

		const findings = await scanFindings(text, domain);
		if (findings.length === 0) return groups;

		const harperLints = Object.values(groups).flat();
		const merged: UnpackedLintGroups = { ...groups };
		for (const f of findings) {
			if (text.slice(f.from, f.to) !== f.quote) continue;
			// An AI flag on words Harper already flags would only stack a second underline.
			const overlaps = harperLints.some(
				(h) =>
					f.from < h.span.end && f.to > h.span.start && h.span.end - h.span.start < 60,
			);
			if (overlaps) continue;
			const rule = `${AI_RULE_PREFIX}${findingLabel(f.type).replace(/\W/g, '')}`;
			(merged[rule] ??= []).push(findingToLint(f, text));
		}
		return merged;
	};
}

/** Routes "Dismiss" on an AI finding to the AI ignore list; returns false for Harper lints. */
export async function ignoreAiFinding(hash: string): Promise<boolean> {
	if (!hash.startsWith(AI_HASH_PREFIX)) return false;
	await send({ kind: 'aiIgnore', id: hash.slice(AI_HASH_PREFIX.length) });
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
	return { job, span, key: `${job.problem}\u0000${job.target}` };
}

function poll(key: string, job: RewriteJob, priority: 'hover' | 'prefetch', onDone?: () => void) {
	if (inflight.has(key)) return;
	inflight.add(key);
	const step = async () => {
		const r = await send({ kind: 'aiRewrites', domain: location.hostname, ...job, priority });
		const status: Status<string[]> =
			r?.kind === 'aiRewrites' ? r.status : { state: 'error', message: 'Harper Plus is reloading' };
		if (status.state === 'pending' && priority === 'hover') {
			setTimeout(step, 700);
			return;
		}
		inflight.delete(key);
		if (status.state !== 'pending') {
			rewriteCache.set(key, status);
			onDone?.();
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
	if (status.state === 'error') return { heading, state: 'error', message: status.message, options: [] };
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
