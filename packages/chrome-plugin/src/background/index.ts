import { withAiDefaults } from '@hp-ai/settings';
import {
	createBinaryModuleFromUrl,
	type Dialect,
	type LintConfig,
	LocalLinter,
	unpackWeirpackBytes,
} from 'harper.js';
import { type UnpackedLintGroups, unpackLint } from 'lint-framework';
import { AI_SETTINGS_KEY } from '../ai/protocol';
import { keepEnabledRules, withExtensionDefaults, withoutExtensionDefaults } from '../defaultRules';
import {
	DESKTOP_SYNC_KEY,
	DESKTOP_SYNC_STATUS_KEY,
	DESKTOP_SYNC_URL,
	type DesktopSyncStatus,
	sameJson,
} from '../desktopSync';
import type { PopupState } from '../PopupState';
import {
	ActivationKey,
	type AddToUserDictionaryRequest,
	type AddWeirpackRequest,
	type ClearIgnoredLintsResponse,
	createUnitResponse,
	type GetActivationKeyResponse,
	type GetConfigRequest,
	type GetConfigResponse,
	type GetConfiguredDomainsResponse,
	type GetDefaultStatusResponse,
	type GetDelayRequest,
	type GetDelayResponse,
	type GetDialectRequest,
	type GetDialectResponse,
	type GetDomainStatusRequest,
	type GetDomainStatusResponse,
	type GetEnabledDomainsResponse,
	type GetHotkeyResponse,
	type GetInstalledOnRequest,
	type GetInstalledOnResponse,
	type GetIsolateEnglishResponse,
	type GetLintDescriptionsRequest,
	type GetLintDescriptionsResponse,
	type GetReviewedRequest,
	type GetReviewedResponse,
	type GetStructuredConfigResponse,
	type GetUserDictionaryResponse,
	type GetWeirpacksResponse,
	type Hotkey,
	type IgnoreLintRequest,
	type LintRequest,
	type LintResponse,
	type OpenReportErrorRequest,
	type PostFormDataRequest,
	type PostFormDataResponse,
	type RemoveWeirpackRequest,
	type Request,
	type ResetDomainRequest,
	type Response,
	type SetActivationKeyRequest,
	type SetConfigRequest,
	type SetDefaultDomainsStatusRequest,
	type SetDefaultStatusRequest,
	type SetDelayRequest,
	type SetDialectRequest,
	type SetDomainStatusRequest,
	type SetDomainStatusResponse,
	type SetHotkeyRequest,
	type SetIsolateEnglishRequest,
	type SetReviewedRequest,
	type SetUserDictionaryRequest,
	type UnitResponse,
	type WeirpackMeta,
} from '../protocol';
import { handleAiRequest, isAiRequest } from './ai';
import { setupContextMenu } from './contextMenu';
import { detectBrowserDialect } from './detectDialect';

console.log('background is running');

setupContextMenu();

// Harper Plus: the fork does not open upstream's install/uninstall pages.

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
	// Harper Plus: content scripts message constantly while the user writes, so this keeps the
	// settings fresh exactly when they matter.
	maybeSyncWithDesktop();
	const handled = isAiRequest(request)
		? handleAiRequest(
				request,
				(domain) => shouldLintForRequest({ kind: 'lint', domain, text: '' }, sender),
				sender,
			)
		: handleRequest(request, sender);
	handled.then(sendResponse).catch((e) => {
		console.error('Harper Plus request failed', e);
		sendResponse(undefined);
	});

	return true;
});

/** Read the current popup state and the tab that triggered it from storage. */
async function getReportTabState() {
	const result = await chrome.storage.local.get(['popupState', 'reportTabId']);
	return {
		popupPage: result.popupState?.page as string | undefined,
		reportTabId: result.reportTabId as number | undefined,
	};
}

/** Reset the popup back to the main page, clearing any in-progress report. */
async function clearReportState(): Promise<void> {
	await chrome.storage.local.set({ popupState: { page: 'main' } });
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
	const { popupPage, reportTabId } = await getReportTabState();
	if (popupPage === 'report-error' && reportTabId !== tabId) {
		await clearReportState();
	}
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
	if (!changeInfo.url) return;
	const { popupPage, reportTabId } = await getReportTabState();
	if (popupPage === 'report-error' && reportTabId === tabId) {
		await clearReportState();
	}
});

let linter: LocalLinter;
const WEIRPACKS_KEY = 'weirpacks';
const linterStorageKeys = [
	'dialect',
	'ignoredLints',
	'lintConfig',
	WEIRPACKS_KEY,
	'userDictionary',
];
let linterHasPersistedState = false;
const defaultEnabledDomains = [
	'old.reddit.com',
	'sh.reddit.com',
	'www.reddit.com',
	'chatgpt.com',
	'www.perplexity.ai',
	'textarea.online',
	'onlinenotepad.org',
	'webmail.porkbun.com',
	'mail.google.com',
	'trix-editor.org',
	'github.com',
	'linear.app',
	'messages.google.com',
	'blank.page',
	'blankpage.im',
	'froala.com',
	'playground.lexical.dev',
	'discord.com',
	'www.youtube.com',
	'www.instagram.com',
	'web.whatsapp.com',
	'outlook.live.com',
	'www.linkedin.com',
	'bsky.app',
	'pootlewriter.com',
	'www.tumblr.com',
	'dayone.me',
	'medium.com',
	'x.com',
	'www.notion.so',
	'hashnode.com',
	'www.slatejs.org',
	'localhost',
	'writewithharper.com',
	'prosemirror.net',
	'draftjs.org',
	'gitlab.com',
	'core.trac.wordpress.org',
	'write.ellipsus.com',
	'www.facebook.com',
	'www.upwork.com',
	'news.ycombinator.com',
	'classroom.google.com',
	'quilljs.com',
	'www.wattpad.com',
	'ckeditor.com',
	'app.slack.com',
	'openrouter.ai',
	'claude.ai',
	'docs.google.com',
	'gemini.google.com',
	'typst.app',
	'steamcommunity.com',
	'store.steampowered.com',
	'steampowered.com',
	'help.steampowered.com',
	'assistant.kagi.com',
	'spicychat.ai',
	'studio.novlr.org',
	'app.dabblewriter.com',
] as const;
const defaultEnabledDomainSet = new Set<string>(defaultEnabledDomains);

let linterReady = getDialect()
	.then(setDialect)
	.catch((err) => console.error('Failed to initialize linter:', err));
setInstalledOnIfMissing();

chrome.storage.onChanged.addListener((changes, areaName) => {
	if (areaName !== 'local') {
		return;
	}

	const resetLinter = linterStorageKeys.some((key) => {
		const change = changes[key];
		return change != null && change.oldValue !== undefined && change.newValue === undefined;
	});

	if (resetLinter) {
		linterReady = linterReady
			.then(async () => {
				await initializeLinter(await getDialect());
				linterHasPersistedState = false;
			})
			.catch((err) => console.error('Failed to reset linter:', err));
	}
});

/** Await this function to "wait" for the linter to boot up. */
async function ensureLinterReady() {
	await linterReady;
}

/** Change the linter's settings after the changes already under way; later requests wait for it. */
function queueLinterUpdate(update: () => Promise<void>): Promise<void> {
	const done = linterReady.then(update);
	linterReady = done.catch((err) => console.error('Failed to update linter:', err));
	return done;
}

async function enableDefaultDomains() {
	for (const item of defaultEnabledDomains) {
		if (!(await isDomainSet(item))) {
			await setDomainEnable(item, true);
		}
	}
}

const defaultDomainsReady = enableDefaultDomains().catch((err) =>
	console.error('Failed to enable default domains:', err),
);

function handleRequest(message: Request, sender?: chrome.runtime.MessageSender): Promise<Response> {
	console.log(`Handling ${message.kind} request`);

	switch (message.kind) {
		case 'lint':
			return handleLint(message, sender);
		case 'getConfig':
			return handleGetConfig(message);
		case 'getStructuredConfig':
			return handleGetStructuredConfig();
		case 'setConfig':
			return handleSetConfig(message);
		case 'getLintDescriptions':
			return handleGetLintDescriptions(message);
		case 'setDialect':
			return handleSetDialect(message);
		case 'getDialect':
			return handleGetDialect(message);
		case 'getIsolateEnglish':
			return handleGetIsolateEnglish();
		case 'setIsolateEnglish':
			return handleSetIsolateEnglish(message);
		case 'getOpenSuggestionsOnHover':
			return chrome.storage.local.get({ openSuggestionsOnHover: true }).then((stored) => ({
				kind: 'getOpenSuggestionsOnHover',
				enabled: stored.openSuggestionsOnHover !== false,
			}));
		case 'setOpenSuggestionsOnHover':
			return chrome.storage.local
				.set({ openSuggestionsOnHover: message.enabled === true })
				.then(createUnitResponse);
		case 'getDelay':
			return handleGetDelay(message);
		case 'setDelay':
			return handleSetDelay(message);
		case 'getDomainStatus':
			return handleGetDomainStatus(message);
		case 'setDomainStatus':
			return handleSetDomainStatus(message);
		case 'getConfiguredDomains':
			return handleGetConfiguredDomains();
		case 'setDefaultDomainsStatus':
			return handleSetDefaultDomainsStatus(message);
		case 'resetDomain':
			return handleResetDomain(message);
		case 'addToUserDictionary':
			return handleAddToUserDictionary(message);
		case 'clearIgnoredLints':
			return handleClearIgnoredLints();
		case 'ignoreLint':
			return handleIgnoreLint(message);
		case 'setDefaultStatus':
			return handleSetDefaultStatus(message);
		case 'getDefaultStatus':
			return handleGetDefaultStatus();
		case 'getEnabledDomains':
			return handleGetEnabledDomains();
		case 'getUserDictionary':
			return handleGetUserDictionary();
		case 'setUserDictionary':
			return handleSetUserDictionary(message);
		case 'getActivationKey':
			return handleGetActivationKey();
		case 'setActivationKey':
			return handleSetActivationKey(message);
		case 'getHotkey':
			return handleGetHotkey();
		case 'setHotkey':
			return handleSetHotkey(message);
		case 'openReportError':
			return handleOpenReportError(message, sender);
		case 'openOptions':
			chrome.runtime.openOptionsPage();
			return Promise.resolve(createUnitResponse());
		case 'postFormData':
			return handlePostFormData(message);
		case 'getInstalledOn':
			return handleGetInstalledOn(message);
		case 'getReviewed':
			return handleGetReviewed(message);
		case 'setReviewed':
			return handleSetReviewed(message);
		case 'getWeirpacks':
			return handleGetWeirpacks();
		case 'addWeirpack':
			return handleAddWeirpack(message);
		case 'removeWeirpack':
			return handleRemoveWeirpack(message);
	}
}

/** Handle a request for linting. */
async function handleLint(
	req: LintRequest,
	sender?: chrome.runtime.MessageSender,
): Promise<LintResponse> {
	await ensureLinterReady();
	await resetLinterIfPersistedStateWasCleared();

	// Keep the content-script keepalive ping cheap; empty requests should not hit inheritance or linting.
	if (req.text.length === 0) {
		return { kind: 'lints', lints: {} };
	}

	if (!(await lintingActivated()) || !(await shouldLintForRequest(req, sender))) {
		return { kind: 'lints', lints: {} };
	}

	const isolateEnglish = req.options?.isolateEnglish === true || (await getIsolateEnglish());
	const grouped = await linter.organizedLints(req.text, { ...req.options, isolateEnglish });
	const unpackedEntries = await Promise.all(
		Object.entries(grouped).map(async ([source, lints]) => {
			const unpacked = await Promise.all(lints.map((lint) => unpackLint(req.text, lint, linter)));

			// Free the lints
			lints.forEach((l) => {
				l.free();
			});

			return [source, unpacked] as const;
		}),
	);
	const unpackedBySource = Object.fromEntries(unpackedEntries) as UnpackedLintGroups;
	return { kind: 'lints', lints: unpackedBySource };
}

async function resetLinterIfPersistedStateWasCleared(): Promise<void> {
	if (!linterHasPersistedState) {
		return;
	}

	const stored = await chrome.storage.local.get(linterStorageKeys);
	const hasStoredLinterState = linterStorageKeys.some((key) => stored[key] !== undefined);
	if (!hasStoredLinterState) {
		await initializeLinter(await getDialect());
		linterHasPersistedState = false;
	}
}

async function shouldLintForRequest(
	req: LintRequest,
	sender?: chrome.runtime.MessageSender,
): Promise<boolean> {
	if (await enabledForDomain(req.domain)) {
		return true;
	}

	if (await isDomainSet(req.domain)) {
		return false;
	}

	const parentDomain = getParentDomain(sender);
	if (parentDomain == null || parentDomain === req.domain) {
		return false;
	}

	return await enabledForDomain(parentDomain);
}

function getParentDomain(sender?: chrome.runtime.MessageSender): string | null {
	const url = sender?.tab?.url;
	if (url == null) {
		return null;
	}

	try {
		return new URL(url).hostname;
	} catch {
		return null;
	}
}

async function handleGetConfig(_req: GetConfigRequest): Promise<GetConfigResponse> {
	await ensureLinterReady();
	return { kind: 'getConfig', config: await getLintConfig() };
}

async function handleGetStructuredConfig(): Promise<GetStructuredConfigResponse> {
	await ensureLinterReady();
	return {
		kind: 'getStructuredConfig',
		config: JSON.parse(await linter.getStructuredLintConfigJSON()),
	};
}

async function handleSetConfig(req: SetConfigRequest): Promise<UnitResponse> {
	await queueLinterUpdate(() => setLintConfig(req.config));

	return createUnitResponse();
}

async function handleSetDialect(req: SetDialectRequest): Promise<UnitResponse> {
	await queueLinterUpdate(() => setDialect(req.dialect));

	return createUnitResponse();
}

async function handleGetDialect(_req: GetDialectRequest): Promise<GetDialectResponse> {
	return { kind: 'getDialect', dialect: await getDialect() };
}

async function handleGetIsolateEnglish(): Promise<GetIsolateEnglishResponse> {
	return { kind: 'getIsolateEnglish', isolateEnglish: await getIsolateEnglish() };
}

async function handleSetIsolateEnglish(req: SetIsolateEnglishRequest): Promise<UnitResponse> {
	await setIsolateEnglish(req.isolateEnglish);

	return createUnitResponse();
}

async function handleGetDelay(_req: GetDelayRequest): Promise<GetDelayResponse> {
	return { kind: 'getDelay', delay: await getDelay() };
}

async function handleSetDelay(req: SetDelayRequest): Promise<UnitResponse> {
	await setDelay(req.delay);

	return createUnitResponse();
}

/** Reset ignored suggestions globally and acknowledge only after the reset is saved. */
async function handleClearIgnoredLints(): Promise<ClearIgnoredLintsResponse> {
	try {
		await ensureLinterReady();
		await linter.clearIgnoredLints();
		await setIgnoredLints(await linter.exportIgnoredLints());
		return { kind: 'clearIgnoredLints', success: true };
	} catch (error) {
		console.error('Failed to clear ignored suggestions:', error);
		return { kind: 'clearIgnoredLints', success: false };
	}
}

async function handleIgnoreLint(req: IgnoreLintRequest): Promise<UnitResponse> {
	await ensureLinterReady();
	await linter.ignoreLintHash(BigInt(req.contextHash));
	await setIgnoredLints(await linter.exportIgnoredLints());

	return createUnitResponse();
}

async function handleGetDefaultStatus(): Promise<GetDefaultStatusResponse> {
	return {
		kind: 'getDefaultStatus',
		enabled: await enabledByDefault(),
	};
}

async function handleGetEnabledDomains(): Promise<GetEnabledDomainsResponse> {
	await defaultDomainsReady;
	const domains = [
		...new Set(
			(await getStoredDomainStatuses())
				.filter((domain) => domain.enabled)
				.map((domain) => stripWww(domain.domain)),
		),
	].sort();

	return { kind: 'getEnabledDomains', domains };
}

async function handleGetDomainStatus(
	req: GetDomainStatusRequest,
): Promise<GetDomainStatusResponse> {
	return {
		kind: 'getDomainStatus',
		domain: req.domain,
		enabled: await enabledForDomain(req.domain),
	};
}

async function handleGetConfiguredDomains(): Promise<GetConfiguredDomainsResponse> {
	await defaultDomainsReady;

	// Non-default overrides, deduped so a legacy `www.` key can't shadow the canonical one.
	const stored = await getStoredDomainStatuses();
	const bareStoredKeys = new Set(
		stored.map(({ domain }) => domain).filter((domain) => !domain.startsWith('www.')),
	);
	const customByDomain = new Map<string, boolean>();
	for (const { domain, enabled } of stored) {
		const normalized = stripWww(domain);
		if (isDefaultDomain(normalized)) {
			continue;
		}
		if (domain.startsWith('www.') && bareStoredKeys.has(normalized)) {
			continue;
		}
		if (!customByDomain.has(normalized)) {
			customByDomain.set(normalized, enabled);
		}
	}

	const defaultDomains = await Promise.all(
		defaultEnabledDomains.map(async (domain) => ({
			domain,
			enabled: await enabledForDomain(domain),
			isDefault: true,
		})),
	);

	const customDomains = [...customByDomain.entries()]
		.map(([domain, enabled]) => ({ domain, enabled, isDefault: false }))
		.sort((a, b) => a.domain.localeCompare(b.domain));

	return {
		kind: 'getConfiguredDomains',
		domains: [...defaultDomains, ...customDomains],
	};
}

async function handleSetDomainStatus(
	req: SetDomainStatusRequest,
): Promise<SetDomainStatusResponse> {
	await defaultDomainsReady;
	const changed = await setDomainEnable(req.domain, req.enabled, req.overrideValue);

	return { kind: 'setDomainStatus', changed };
}

async function handleSetDefaultDomainsStatus(
	req: SetDefaultDomainsStatusRequest,
): Promise<UnitResponse> {
	await defaultDomainsReady;
	await chrome.storage.local.set(
		Object.fromEntries(
			defaultEnabledDomains.map((domain) => [formatDomainKey(stripWww(domain)), req.enabled]),
		),
	);

	return createUnitResponse();
}

async function handleResetDomain(req: ResetDomainRequest): Promise<UnitResponse> {
	await defaultDomainsReady;
	const domain = stripWww(req.domain);
	await chrome.storage.local.remove([formatDomainKey(domain), formatDomainKey(`www.${domain}`)]);

	return createUnitResponse();
}

async function handleSetDefaultStatus(req: SetDefaultStatusRequest): Promise<UnitResponse> {
	await setDefaultEnable(req.enabled);

	return createUnitResponse();
}

async function handleGetLintDescriptions(
	_req: GetLintDescriptionsRequest,
): Promise<GetLintDescriptionsResponse> {
	await ensureLinterReady();
	return {
		kind: 'getLintDescriptions',
		descriptions: await linter.getLintDescriptionsHTML(),
	};
}

async function handleSetUserDictionary(req: SetUserDictionaryRequest): Promise<UnitResponse> {
	await queueLinterUpdate(() => setDictionary(req.words));

	return createUnitResponse();
}

async function handleAddToUserDictionary(req: AddToUserDictionaryRequest): Promise<UnitResponse> {
	await queueLinterUpdate(() => addToDictionary(req.words));

	return createUnitResponse();
}

async function handleGetUserDictionary(): Promise<GetUserDictionaryResponse> {
	const dict = await getUserDictionary();

	return { kind: 'getUserDictionary', words: dict };
}

async function handleGetActivationKey(): Promise<GetActivationKeyResponse> {
	const key = await getActivationKey();

	return { kind: 'getActivationKey', key };
}

async function handleSetActivationKey(req: SetActivationKeyRequest): Promise<UnitResponse> {
	if (!Object.values(ActivationKey).includes(req.key)) {
		throw new Error(`Invalid activation key: ${req.key}`);
	}
	await setActivationKey(req.key);

	return createUnitResponse();
}

async function handleGetHotkey(): Promise<GetHotkeyResponse> {
	const hotkey = await getHotkey();

	return { kind: 'getHotkey', hotkey };
}

async function handleSetHotkey(req: SetHotkeyRequest): Promise<UnitResponse> {
	// Create a plain object to avoid proxy cloning issues
	const hotkey = {
		modifiers: [...req.hotkey.modifiers],
		key: req.hotkey.key,
	};
	await setHotkey(hotkey);

	return createUnitResponse();
}

async function handleOpenReportError(
	req: OpenReportErrorRequest,
	sender?: chrome.runtime.MessageSender,
): Promise<UnitResponse> {
	const popupState: PopupState = {
		page: 'report-error',
		example: req.example,
		rule_id: req.rule_id,
		feedback: req.feedback,
	};

	await chrome.storage.local.set({ popupState, reportTabId: sender?.tab?.id });

	if (chrome.action?.openPopup) {
		try {
			await chrome.action.openPopup();
		} catch (error) {
			console.error('Failed to open popup for report error', error);
		}
	}

	return createUnitResponse();
}

async function handlePostFormData(req: PostFormDataRequest): Promise<PostFormDataResponse> {
	const formData = new FormData();
	for (const [key, value] of Object.entries(req.formData)) {
		formData.append(key, value);
	}

	try {
		const response = await fetch(req.url, {
			method: 'POST',
			body: formData,
		});

		return { kind: 'postFormData', success: response.ok };
	} catch (error) {
		console.error('Failed to post form data', error);
		return { kind: 'postFormData', success: false };
	}
}

async function handleGetInstalledOn(_req: GetInstalledOnRequest): Promise<GetInstalledOnResponse> {
	await setInstalledOnIfMissing();
	return { kind: 'getInstalledOn', installedOn: await getInstalledOn() };
}

async function handleGetReviewed(_req: GetReviewedRequest): Promise<GetReviewedResponse> {
	return { kind: 'getReviewed', reviewed: await getReviewed() };
}

async function handleSetReviewed(req: SetReviewedRequest): Promise<UnitResponse> {
	await setReviewed(req.reviewed);
	return createUnitResponse();
}

async function handleGetWeirpacks(): Promise<GetWeirpacksResponse> {
	const stored = await getStoredWeirpacks();
	const weirpacks: WeirpackMeta[] = stored.map((item) => ({
		id: item.id,
		name: item.name,
		filename: item.filename,
		version: item.version,
		installedAt: item.installedAt,
	}));

	return { kind: 'getWeirpacks', weirpacks };
}

async function handleAddWeirpack(req: AddWeirpackRequest): Promise<UnitResponse> {
	await ensureLinterReady();
	const bytes = Uint8Array.from(req.bytes);
	const failures = await linter.loadWeirpackFromBytes(bytes);
	if (failures !== undefined) {
		throw new Error(
			`This Weirpack has failing tests (${Object.keys(failures).length} rule(s) failed) and was not loaded.`,
		);
	}

	const manifest = unpackWeirpackBytes(bytes).manifest;
	const candidateName = manifest.name;
	const candidateVersion = manifest.version;
	const name =
		typeof candidateName === 'string' && candidateName.trim().length > 0
			? candidateName.trim()
			: req.filename;
	const version =
		typeof candidateVersion === 'string' && candidateVersion.trim().length > 0
			? candidateVersion.trim()
			: null;

	const current = await getStoredWeirpacks();
	current.push({
		id: createWeirpackId(),
		name,
		filename: req.filename,
		version,
		installedAt: new Date().toISOString(),
		bytesBase64: bytesToBase64(bytes),
	});
	await setStoredWeirpacks(current);

	return createUnitResponse();
}

async function handleRemoveWeirpack(req: RemoveWeirpackRequest): Promise<UnitResponse> {
	await ensureLinterReady();
	const current = await getStoredWeirpacks();
	const next = current.filter((item) => item.id !== req.id);
	await setStoredWeirpacks(next);

	await queueLinterUpdate(async () => initializeLinter(await linter.getDialect()));
	return createUnitResponse();
}

/** Set the lint configuration inside the global `linter` and in permanent storage. */
async function setLintConfig(lintConfig: LintConfig): Promise<void> {
	await linter.setLintConfig(withExtensionDefaults(lintConfig));
	linterHasPersistedState = true;

	await chrome.storage.local.set({ lintConfig: JSON.stringify(lintConfig) });
}

/** Get the lint configuration from permanent storage. */
async function getLintConfig(source = linter): Promise<LintConfig> {
	const { lintConfig } = await chrome.storage.local.get('lintConfig');
	return lintConfig === undefined
		? withoutExtensionDefaults(await source.getLintConfig())
		: JSON.parse(lintConfig);
}

/** Update the linter's ignored suggestions and save them to permanent storage. */
async function setIgnoredLints(state: string): Promise<void> {
	await linter.importIgnoredLints(state);
	linterHasPersistedState = true;

	const json = await linter.exportIgnoredLints();

	await chrome.storage.local.set({ ignoredLints: json });
}

/** Get the ignored lint state from permanent storage. */
async function getIgnoredLints(source = linter): Promise<string> {
	const state = await source.exportIgnoredLints();
	const resp = await chrome.storage.local.get({ ignoredLints: state });
	return resp.ignoredLints;
}

async function getDialect(): Promise<Dialect> {
	const resp = await chrome.storage.local.get('dialect');

	// If user hasn't set a dialect, try to detect from browser language
	if (resp.dialect === undefined) {
		return detectBrowserDialect();
	}

	return resp.dialect;
}

async function getIsolateEnglish(): Promise<boolean> {
	const resp = await chrome.storage.local.get({ isolateEnglish: false });
	return resp.isolateEnglish === true;
}

async function setIsolateEnglish(isolateEnglish: boolean): Promise<void> {
	await chrome.storage.local.set({ isolateEnglish });
}

async function getActivationKey(): Promise<ActivationKey> {
	const resp = await chrome.storage.local.get({
		activationKey: ActivationKey.Off,
	});
	return resp.activationKey;
}

/** Unassigned by default (empty key), like Obsidian's commands: Ctrl+E is "end of line" on macOS. */
async function getHotkey(): Promise<Hotkey> {
	const resp = await chrome.storage.local.get({
		hotkey: { modifiers: [], key: '' },
	});
	return resp.hotkey;
}

async function setActivationKey(key: ActivationKey) {
	await chrome.storage.local.set({ activationKey: key });
}

async function setHotkey(hotkey: Hotkey) {
	await chrome.storage.local.set({ hotkey: hotkey });
}

/** Replace the global `linter`, once the new one has all the stored settings. */
async function initializeLinter(dialect: Dialect) {
	const next = new LocalLinter({
		binary: createBinaryModuleFromUrl(chrome.runtime.getURL('./wasm/harper_wasm_bg.wasm')),
		dialect,
	});

	await Promise.all([
		getIgnoredLints(next).then((i) => next.importIgnoredLints(i)),
		getUserDictionary().then((u) => next.importWords(u)),
		getLintConfig(next).then((c) => next.setLintConfig(withExtensionDefaults(c))),
		loadStoredWeirpacksInto(next),
	]);

	await next.setup();

	const previous = linter;
	linter = next;
	previous?.dispose();
}

async function setDialect(dialect: Dialect) {
	linterHasPersistedState = true;
	await chrome.storage.local.set({ dialect });
	await initializeLinter(dialect);
}

async function setDelay(delay: number) {
	const normalizedDelay = Number.isFinite(delay) ? Math.max(0, Math.trunc(delay)) : 0;
	await chrome.storage.local.set({ delay: normalizedDelay });
}

async function getDelay(): Promise<number> {
	const resp = await chrome.storage.local.get({ delay: 0 });
	const { delay } = resp;

	return typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? delay : 0;
}

/** Format the key to be used in local storage to store domain status. */
function formatDomainKey(domain: string): string {
	return `domainStatus ${domain}`;
}

/** Storage keys use `www.`-stripped hostnames. */
function stripWww(domain: string): string {
	return domain.replace(/^www\./, '');
}

async function getStoredDomainStatuses(): Promise<Array<{ domain: string; enabled: boolean }>> {
	const all = await chrome.storage.local.get();
	const prefix = formatDomainKey(''); // yields 'domainStatus '

	return Object.entries(all)
		.filter(([key, value]) => typeof value === 'boolean' && key.startsWith(prefix))
		.map(([key, enabled]) => ({
			domain: key.substring(prefix.length),
			enabled: enabled as boolean,
		}))
		.sort((a, b) => a.domain.localeCompare(b.domain));
}

/**
 * Try the canonical key first, then the legacy `www.` key, for either hostname.
 */
function getDomainLookupCandidates(domain: string): string[] {
	const bare = stripWww(domain);
	return [bare, `www.${bare}`];
}

/** True if the domain is a bundled default or a `www.`-stripped alias of one. */
function isDefaultDomain(domain: string): boolean {
	const bare = stripWww(domain);
	return defaultEnabledDomainSet.has(bare) || defaultEnabledDomainSet.has(`www.${bare}`);
}

/**
 * Looks up a domain-specific enable/disable setting in local storage.
 * The lookup is normalized through `getDomainLookupCandidates` so we can try
 * both the exact hostname and a `www.`-stripped variant when sites are stored
 * under either form. Returns `undefined` when no stored override exists.
 */
async function getStoredDomainStatus(domain: string): Promise<boolean | undefined> {
	const candidates = getDomainLookupCandidates(domain);
	const response = await chrome.storage.local.get(candidates.map(formatDomainKey));

	for (const candidate of candidates) {
		const value = response[formatDomainKey(candidate)];
		if (typeof value === 'boolean') {
			return value;
		}
	}

	return undefined;
}

/** Check if Harper has been enabled for a given domain. */
async function enabledForDomain(domain: string): Promise<boolean> {
	const stored = await getStoredDomainStatus(domain);
	if (stored !== undefined) {
		return stored;
	}

	if (isDefaultDomain(domain)) {
		return true;
	}

	return await enabledByDefault();
}

/** Set whether Harper is enabled for a given domain.
 *
 * @param overrideValue dictates whether this should override a previous setting.
 * @returns whether the effective enable/disable state changed.
 * */
async function setDomainEnable(
	domain: string,
	status: boolean,
	overrideValue = true,
): Promise<boolean> {
	let shouldSet = !(await isDomainSet(domain));

	if (overrideValue) {
		shouldSet = true;
	}

	if (!shouldSet) {
		return false;
	}

	const changed = (await enabledForDomain(domain)) !== status;
	await chrome.storage.local.set({ [formatDomainKey(stripWww(domain))]: status });

	return changed;
}

/** Set whether Harper is enabled by default. */
async function setDefaultEnable(status: boolean) {
	await chrome.storage.local.set({ defaultEnable: status });
}

/** Obsidian's "Activate Harper": the global switch that sits above the per-site settings. */
async function lintingActivated(): Promise<boolean> {
	const req = await chrome.storage.local.get({ lintEnabled: true });
	return req.lintEnabled !== false;
}

/** Check if Harper has been enabled by default. */
async function enabledByDefault(): Promise<boolean> {
	const req = await chrome.storage.local.get({ defaultEnable: true });
	return req.defaultEnable;
}

/** Check whether Harper's state has been set for a given domain. */
async function isDomainSet(domain: string): Promise<boolean> {
	return (await getStoredDomainStatus(domain)) !== undefined;
}

/** Replace the persistent user dictionary. */
async function setDictionary(words: string[]): Promise<void> {
	linterHasPersistedState = true;
	await chrome.storage.local.set({ userDictionary: words });

	await initializeLinter(await linter.getDialect());
}

/** Add words to the persistent user dictionary. */
async function addToDictionary(words: string[]): Promise<void> {
	const exported = await linter.exportWords();
	exported.push(...words);
	linterHasPersistedState = true;

	await Promise.all([
		linter.importWords(exported),
		chrome.storage.local.set({ userDictionary: exported }),
	]);
}

/** Grab the user dictionary from persistent storage. */
async function getUserDictionary(): Promise<string[]> {
	const resp = await chrome.storage.local.get({ userDictionary: [] });
	// Older versions stored null for an empty dictionary, which the default above does not replace.
	return resp.userDictionary ?? [];
}

/** Record the date the extension was installed, if it's missing. */
async function setInstalledOnIfMissing(): Promise<void> {
	const current = await getInstalledOn();
	if (current !== null) {
		return;
	}

	const installedOn = new Date().toISOString();
	await chrome.storage.local.set({ installedOn });
}

async function getInstalledOn(): Promise<string | null> {
	const resp = await chrome.storage.local.get({ installedOn: null });
	return resp.installedOn;
}

async function getReviewed(): Promise<boolean> {
	const resp = await chrome.storage.local.get({ reviewed: false });
	return Boolean(resp.reviewed);
}

async function setReviewed(reviewed: boolean): Promise<void> {
	await chrome.storage.local.set({ reviewed });
}

type StoredWeirpack = WeirpackMeta & {
	bytesBase64: string;
};

function createWeirpackId(): string {
	return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
	const binary = atob(encoded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

async function setStoredWeirpacks(weirpacks: StoredWeirpack[]): Promise<void> {
	linterHasPersistedState = true;
	await chrome.storage.local.set({ [WEIRPACKS_KEY]: weirpacks });
}

async function getStoredWeirpacks(): Promise<StoredWeirpack[]> {
	const response = await chrome.storage.local.get({
		[WEIRPACKS_KEY]: [] as StoredWeirpack[],
	});
	const value = response[WEIRPACKS_KEY];
	return Array.isArray(value) ? value : [];
}

async function loadStoredWeirpacksInto(target: LocalLinter): Promise<void> {
	const weirpacks = await getStoredWeirpacks();
	for (const weirpack of weirpacks) {
		try {
			const failures = await target.loadWeirpackFromBytes(base64ToBytes(weirpack.bytesBase64));
			if (failures !== undefined) {
				console.error(`Stored Weirpack ${weirpack.name} failed tests`, failures);
			}
		} catch (error) {
			console.error(`Failed to load stored Weirpack ${weirpack.name}`, error);
		}
	}
}

// ── Harper Plus: settings sync with Harper Desktop ────────────────────────────────────────

/** Settings in the shape of the Obsidian plugin's `data.json`, which Harper Desktop reads. */
type SharedSettings = {
	dialect: Dialect;
	lintSettings: Record<string, boolean | null>;
	userDictionary: string[];
	ignoredLints: string;
	ai: Record<string, unknown>;
};

const DESKTOP_SYNC_MIN_GAP_MS = 5000;
const DESKTOP_SYNC_ALARM = 'harper-plus-desktop-sync';
const SYNCED_STORAGE_KEYS = [
	'dialect',
	'lintConfig',
	'userDictionary',
	'ignoredLints',
	AI_SETTINGS_KEY,
];

let desktopSyncInFlight: Promise<void> | null = null;
let lastDesktopSync = 0;
let desktopSyncTimer: ReturnType<typeof setTimeout> | undefined;
/** True while this page writes settings it got from Harper Desktop. */
let applyingDesktopSettings = false;

function maybeSyncWithDesktop(minGapMs = DESKTOP_SYNC_MIN_GAP_MS): void {
	if (desktopSyncInFlight || Date.now() - lastDesktopSync < minGapMs) return;
	lastDesktopSync = Date.now();
	desktopSyncInFlight = syncWithDesktop()
		.catch((e) => console.error('Harper Plus: desktop sync failed', e))
		.finally(() => {
			desktopSyncInFlight = null;
			lastDesktopSync = Date.now();
		});
}

async function setDesktopSyncStatus(patch: Partial<DesktopSyncStatus>): Promise<void> {
	const stored = await chrome.storage.local.get(DESKTOP_SYNC_STATUS_KEY);
	const prev: DesktopSyncStatus = stored[DESKTOP_SYNC_STATUS_KEY] ?? {
		lastSyncMs: null,
		action: null,
		error: null,
	};
	const next = { ...prev, ...patch };
	if (!sameJson(prev, next)) {
		await chrome.storage.local.set({ [DESKTOP_SYNC_STATUS_KEY]: next });
	}
}

async function readSharedSettings(): Promise<SharedSettings> {
	await ensureLinterReady();
	const stored = await chrome.storage.local.get(AI_SETTINGS_KEY);
	return {
		dialect: await getDialect(),
		lintSettings: (await getLintConfig()) as Record<string, boolean | null>,
		userDictionary: (await getUserDictionary()) ?? [],
		ignoredLints: await getIgnoredLints(),
		ai: withAiDefaults(stored[AI_SETTINGS_KEY]) as unknown as Record<string, unknown>,
	};
}

/** Ignored-lint hashes are u64s, too big for JS numbers, so compare their digits as text. */
function ignoredHashes(state: string): string[] {
	return (state.match(/\d+/g) ?? []).sort();
}

function sameSet(a: string[], b: string[]): boolean {
	return sameJson([...new Set(a)].sort(), [...new Set(b)].sort());
}

/** Harper Desktop treats null and the curated default the same, so only overrides count. */
function sameRules(
	a: Record<string, boolean | null>,
	b: Record<string, boolean | null>,
	defaults: Record<string, boolean | null>,
): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	const effective = (r: Record<string, boolean | null>, k: string) => r[k] ?? defaults[k] ?? null;
	return [...keys].every((k) => effective(a, k) === effective(b, k));
}

/** Per-install id, so each browser profile keeps its own shared snapshot in Harper Desktop. */
async function desktopSyncClientId(): Promise<string> {
	const key = 'desktopSyncClientId';
	const stored = await chrome.storage.local.get(key);
	if (typeof stored[key] === 'string') return stored[key];
	const engine = (globalThis as any).browser?.runtime?.getBrowserInfo ? 'firefox' : 'chrome';
	const id = `${engine}-${crypto.randomUUID().slice(0, 8)}`;
	await chrome.storage.local.set({ [key]: id });
	return id;
}

async function syncWithDesktop(): Promise<void> {
	const { [DESKTOP_SYNC_KEY]: syncConfig } = await chrome.storage.local.get(DESKTOP_SYNC_KEY);
	if (syncConfig?.enabled === false) return;

	if (!(await chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }))) {
		await setDesktopSyncStatus({
			error:
				'Harper Plus needs access to websites to reach Harper Desktop. Use "Allow access" above.',
		});
		return;
	}

	const local = await readSharedSettings();
	const client = await desktopSyncClientId();

	let res: globalThis.Response;
	try {
		res = await fetch(DESKTOP_SYNC_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Harper-Plus': '1' },
			body: JSON.stringify({ client, settings: local }),
		});
	} catch {
		await setDesktopSyncStatus({ error: 'Harper Desktop is not running.' });
		return;
	}
	const body = await res.json().catch(() => null);
	if (!res.ok || !body?.settings) {
		await setDesktopSyncStatus({ error: body?.error ?? `Harper Desktop answered ${res.status}.` });
		return;
	}

	const remote = body.settings as SharedSettings;
	const defaults = JSON.parse(await linter.getDefaultLintConfigAsJSON());
	const harperChanged =
		remote.dialect !== local.dialect ||
		!sameRules(remote.lintSettings ?? {}, local.lintSettings, defaults) ||
		!sameSet(remote.userDictionary ?? [], local.userDictionary) ||
		!sameJson(ignoredHashes(remote.ignoredLints ?? ''), ignoredHashes(local.ignoredLints));
	const aiChanged = Object.entries(remote.ai ?? {}).some(([k, v]) => !sameJson(local.ai[k], v));

	applyingDesktopSettings = true;
	try {
		if (harperChanged) {
			await chrome.storage.local.set({
				dialect: remote.dialect,
				lintConfig: JSON.stringify(keepEnabledRules(remote.lintSettings ?? {}, local.lintSettings)),
				userDictionary: remote.userDictionary ?? [],
				ignoredLints: remote.ignoredLints,
			});
			linterHasPersistedState = true;
			linterReady = linterReady.then(() => initializeLinter(remote.dialect));
			await linterReady;
		}
		if (aiChanged) {
			await chrome.storage.local.set({
				[AI_SETTINGS_KEY]: withAiDefaults({ ...local.ai, ...remote.ai }),
			});
		}
	} finally {
		applyingDesktopSettings = false;
	}

	await setDesktopSyncStatus({ lastSyncMs: Date.now(), action: body.action ?? null, error: null });
}

// Push changes made in the browser (options page, ignores, new dictionary words) promptly.
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || applyingDesktopSettings) return;
	const relevant =
		SYNCED_STORAGE_KEYS.some((k) => k in changes) ||
		(DESKTOP_SYNC_KEY in changes && changes[DESKTOP_SYNC_KEY].newValue?.enabled !== false);
	if (!relevant) return;
	clearTimeout(desktopSyncTimer);
	desktopSyncTimer = setTimeout(() => maybeSyncWithDesktop(0), 1000);
});

chrome.permissions?.onAdded?.addListener(() => maybeSyncWithDesktop(0));

// Background pages sleep when idle; the alarm wakes this one so desktop changes still arrive.
chrome.alarms?.create(DESKTOP_SYNC_ALARM, { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm.addListener((alarm) => {
	if (alarm.name === DESKTOP_SYNC_ALARM) maybeSyncWithDesktop(0);
});
linterReady.then(() => maybeSyncWithDesktop(0));
