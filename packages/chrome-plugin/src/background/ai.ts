import AiEngine, { type HttpTransport } from '@hp-ai/AiEngine';
import { type AiSettings, withAiDefaults } from '@hp-ai/settings';
import { AI_SETTINGS_KEY, type AiRequest, type AiResponse, isAiRequest } from '../ai/protocol';

export { isAiRequest };

let settings: AiSettings = withAiDefaults(null);

const settingsReady = chrome.storage.local
	.get(AI_SETTINGS_KEY)
	.then((stored) => {
		settings = withAiDefaults(stored[AI_SETTINGS_KEY]);
	})
	.catch((e) => console.error('Harper Plus: could not load AI settings', e));

chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || !(AI_SETTINGS_KEY in changes)) return;
	settings = withAiDefaults(changes[AI_SETTINGS_KEY].newValue);
});

async function saveSettings(patch: Partial<AiSettings>) {
	settings = withAiDefaults({ ...settings, ...patch });
	await chrome.storage.local.set({ [AI_SETTINGS_KEY]: settings });
}

const http: HttpTransport = async ({ url, method, body, headers }) => {
	const res = await fetch(url, {
		method,
		body,
		headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
	});
	let json: unknown = null;
	try {
		json = await res.json();
	} catch {
		// Non-JSON error bodies are reported by status code.
	}
	return { status: res.status, json };
};

const engine = new AiEngine(http, () => settings);

/**
 * Ollama answers 403 to any request carrying a browser-extension Origin (it only allows
 * localhost, app://, file:// and similar). Firefox still has blocking webRequest in MV3, so drop
 * the Origin header from this extension's own calls to local servers. Nothing else is touched.
 */
const webRequest = (globalThis as any).browser?.webRequest;
webRequest?.onBeforeSendHeaders?.addListener(
	(details: { originUrl?: string; requestHeaders?: { name: string }[] }) => {
		const ours = details.originUrl?.startsWith(chrome.runtime.getURL(''));
		if (!ours) return {};
		return {
			requestHeaders: details.requestHeaders?.filter((h) => h.name.toLowerCase() !== 'origin'),
		};
	},
	{ urls: ['http://localhost/*', 'http://127.0.0.1/*'] },
	['blocking', 'requestHeaders'],
);

/** Engine scopes in use, `${tabId}:${frameId}:${field}`. */
const scopes = new Set<string>();

// A closed tab's paragraphs no longer wait for a scan.
chrome.tabs?.onRemoved?.addListener((tabId) => {
	for (const scope of scopes) {
		if (scope.startsWith(`${tabId}:`)) {
			engine.forgetScope(scope);
			scopes.delete(scope);
		}
	}
});

/**
 * Handles every `ai*` message. `domainAllowed` applies Harper's per-site switch to AI work too.
 * `sender` is the content script asking: each tab, frame and field scans in its own engine scope, and is
 * told (`aiChanged`) when its findings land so it re-lints without waiting for more typing.
 */
export async function handleAiRequest(
	req: AiRequest,
	domainAllowed: (domain: string) => Promise<boolean>,
	sender?: chrome.runtime.MessageSender,
): Promise<AiResponse> {
	await settingsReady;
	switch (req.kind) {
		case 'aiScan': {
			if (!settings.enabled || !(await domainAllowed(req.domain))) {
				return { kind: 'aiScan', findings: [] };
			}
			const tabId = sender?.tab?.id;
			const frameId = sender?.frameId ?? 0;
			const scope = tabId == null ? '' : `${tabId}:${frameId}:${req.field ?? ''}`;
			if (scope) scopes.add(scope);
			const onChange = () => {
				if (tabId == null) return;
				const msg: AiResponse = { kind: 'aiChanged' };
				chrome.tabs.sendMessage(tabId, msg, { frameId }).catch(() => {});
			};
			const findings = engine
				.scan(req.text, onChange, null, scope)
				.map(({ paragraph: _p, ...f }) => f);
			return { kind: 'aiScan', findings };
		}
		case 'aiRewrites': {
			const on = settings.enabled && (settings.rewrites || req.command);
			if (!on || !(await domainAllowed(req.domain))) {
				return { kind: 'aiRewrites', status: { state: 'error', message: 'AI rewrites are off' } };
			}
			if (req.priority === 'prefetch' && !engine.backgroundAllowed()) {
				return { kind: 'aiRewrites', status: { state: 'pending' } };
			}
			const { status } = engine.requestRewrites(
				req.target,
				req.context,
				req.goal ?? { kind: 'fix', problem: req.problem },
				req.priority,
			);
			return { kind: 'aiRewrites', status };
		}
		case 'aiPeekRewrites':
			return {
				kind: 'aiPeek',
				status: engine.peek<string[]>(engine.rewriteKey(req.target, req.goal)) ?? null,
			};
		case 'aiIgnore':
			if (!settings.ignored.includes(req.id)) {
				await saveSettings({ ignored: [...settings.ignored, req.id] });
			}
			return { kind: 'unit' };
		case 'aiClearIgnored':
			await saveSettings({ ignored: [] });
			return { kind: 'unit' };
		case 'aiListModels':
			try {
				const names = await engine.listModels(req.url);
				return { kind: 'aiModels', models: names.map((n) => ({ id: n, label: n })) };
			} catch (e) {
				return { kind: 'aiModels', models: [], error: describe(e) };
			}
		case 'aiListOpenRouterModels':
			try {
				return { kind: 'aiModels', models: await engine.listOpenRouterModels() };
			} catch (e) {
				return { kind: 'aiModels', models: [], error: describe(e) };
			}
		case 'aiTest':
			return testConnection();
		case 'aiSpend':
			return { kind: 'aiSpend', usd: engine.sessionCost };
		case 'aiTone': {
			// Obsidian's scheduleTone/detectTone: automatic checks are background work, the command is not.
			const allowed = req.announce || (settings.toneDetection && engine.backgroundAllowed());
			if (!settings.enabled || !allowed || !(await domainAllowed(req.domain))) {
				return { kind: 'aiTone', status: null };
			}
			const { key, status } = engine.requestTone(req.text, req.announce ? 'hover' : 'tone');
			const tabId = sender?.tab?.id;
			if (status.state === 'pending' && tabId != null) {
				const frameId = sender?.frameId ?? 0;
				const off = engine.subscribe(key, () => {
					off();
					const msg: AiResponse = { kind: 'aiToneChanged' };
					chrome.tabs.sendMessage(tabId, msg, { frameId }).catch(() => {});
				});
			}
			return { kind: 'aiTone', status };
		}
	}
}

/** Obsidian's "Test the model": ask for a real rewrite of a wordy sample and report it. */
async function testConnection(): Promise<AiResponse> {
	const started = Date.now();
	const sample =
		'In my opinion I think that the meeting that we had was kind of not very productive.';
	const { key, status: first } = engine.requestRewrites(
		sample,
		'',
		{ kind: 'fix', problem: 'This sentence is wordy.' },
		'hover',
	);
	if (first.state === 'pending') {
		await new Promise<void>((resolve) => {
			const off = engine.subscribe(key, () => {
				off();
				resolve();
			});
		});
	}
	const s = engine.peek<string[]>(key);
	if (s?.state === 'ready') {
		const cost =
			settings.provider === 'openrouter' && engine.lastCost != null
				? `, $${engine.lastCost.toFixed(6)}`
				: '';
		return {
			kind: 'aiTest',
			ok: true,
			message: `Harper Plus works (${((Date.now() - started) / 1000).toFixed(1)}s${cost}):\n${s.value[0]}`,
		};
	}
	return {
		kind: 'aiTest',
		ok: false,
		message: `Harper Plus test failed: ${s?.state === 'error' ? describe(s.message) : 'no answer'}`,
	};
}

function describe(e: unknown): string {
	const msg = e instanceof Error ? e.message : String(e);
	return /NetworkError|Failed to fetch/i.test(msg)
		? `Cannot reach ${settings.provider === 'openrouter' ? 'OpenRouter' : settings.ollamaUrl}`
		: msg;
}
