import '@webcomponents/custom-elements';
import {
	type AiCommand,
	getClosestBlockAncestor,
	isVisible,
	LintFramework,
	leafNodes,
	type UnpackedLint,
} from 'lint-framework';
import {
	aiCardSection,
	aiRewriteSection,
	disableAiRule,
	ignoreAiFinding,
	onAiFindingsChanged,
	onMenuCommand,
	runAiCommand,
	watchTone,
	withAiLints,
} from '../ai/contentAi';
import { trackMenuTarget } from '../ai/menuTarget';
import isSubstack from '../isSubstack';
import isWordPress from '../isWordPress';
import ProtocolClient from '../ProtocolClient';
import { getUiSettings, onStorageKeysChanged, UI_SETTINGS_DEFAULTS } from '../uiSettings';
import { createGoogleDocsBridgeSync, isGoogleDocsPage } from './googleDocs';
import { relayGoogleDocsKeys } from './googleDocsKeys';

relayGoogleDocsKeys();

let ui = UI_SETTINGS_DEFAULTS;

if (isWordPress() || isSubstack()) {
	ProtocolClient.setDomainEnabled(window.location.hostname, true, false);
}

const fw = new LintFramework(
	withAiLints((text, domain, options) =>
		ProtocolClient.lint(text, domain, {
			...options,
			regex_mask: validMask(ui.regexMask),
		}),
	),
	{
		ignoreLint: async (hash) => {
			if (!(await ignoreAiFinding(hash))) await ProtocolClient.ignoreHash(hash);
		},
		getActivationKey: () => ProtocolClient.getActivationKey(),
		getHotkey: () => ProtocolClient.getHotkey(),
		getCommandHotkeys: async () => (await getUiSettings()).commandHotkeys,
		getDelay: () => ProtocolClient.getDelay(),
		openOptions: () => ProtocolClient.openOptions(),
		addToUserDictionary: (words) => ProtocolClient.addToUserDictionary(words),
		reportError: (lint: UnpackedLint, ruleId: string) =>
			ProtocolClient.openReportError(
				padWithContext(lint.source, lint.span.start, lint.span.end, 15),
				ruleId,
				'',
			),
		setRuleEnabled: async (ruleId, enabled) => {
			if (enabled || !(await disableAiRule(ruleId))) {
				await ProtocolClient.setRuleEnabled(ruleId, enabled);
			}
			fw.update();
		},
		aiRewrites: aiRewriteSection,
		aiCard: aiCardSection,
		runAiCommand: runCommand,
		// Same switch as the toolbar popup's power button for this site.
		toggleAutoLint: async () => {
			const domain = window.location.hostname.replace(/^www\./, '');
			const enabled = await ProtocolClient.getDomainEnabled(domain);
			await ProtocolClient.setDomainEnabled(domain, !enabled);
		},
	},
	// The Obsidian plugin's tooltip, wavy underlines and error panel.
	{ popupStyle: 'card' },
);

onAiFindingsChanged(
	() => fw.update(),
	() => fw.isCardOpen(),
);
const notify = (text: string, duration?: number) => fw.showNotice(text, duration);
const detectTone = watchTone((tone) => fw.setTone(tone), notify);
const selectClickedWord = trackMenuTarget();
onMenuCommand((command) => {
	selectClickedWord();
	runCommand(command);
});

function runCommand(command: AiCommand): boolean {
	return runAiCommand(command, notify, detectTone);
}

/** An empty or invalid mask checks everything, rather than failing the whole lint. */
function validMask(mask: string): string | undefined {
	if (mask.trim() === '') return undefined;
	try {
		new RegExp(mask);
		return mask;
	} catch {
		return undefined;
	}
}

async function applySettings() {
	try {
		ui = await getUiSettings();
		fw.setUnderlineStyle(ui.useWebStyleLints ? 'web' : 'squiggly');
		fw.setErrorPanelEnabled(ui.showErrorPanel);
		fw.setOpenSuggestionsOnHover(await ProtocolClient.getOpenSuggestionsOnHover());
		await fw.reloadHotkeys();
	} catch (error) {
		console.error('Failed to load Harper display settings:', error);
	}
}

void applySettings();
// Follow changes made on the options page or in the toolbar popup without a reload.
onStorageKeysChanged(
	[...Object.keys(UI_SETTINGS_DEFAULTS), 'openSuggestionsOnHover', 'hotkey'],
	() => void applySettings(),
);
chrome.storage.onChanged.addListener((_changes, area) => {
	if (area !== 'local') return;
	// Rules, dictionary, dialect and site toggles all change lint results.
	ProtocolClient.clearCache();
	fw.update();
});

const syncGoogleDocsBridge = createGoogleDocsBridgeSync(fw);

function padWithContext(source: string, start: number, end: number, contextLength: number): string {
	const normalizedStart = Math.max(0, Math.min(start, source.length));
	const normalizedEnd = Math.max(normalizedStart, Math.min(end, source.length));
	const contextStart = Math.max(0, normalizedStart - contextLength);
	const contextEnd = Math.min(source.length, normalizedEnd + contextLength);

	return source.slice(contextStart, contextEnd);
}

const keepAliveCallback = () => {
	ProtocolClient.lint('', 'example.com', {});
	void syncGoogleDocsBridge();

	setTimeout(keepAliveCallback, 400);
};

keepAliveCallback();

/**
 * Returns the reasons Harper should skip this textarea while scanning for targets.
 * An empty array means the textarea is eligible to be added.
 */
function getTextareaReasons(element: HTMLTextAreaElement, requireVisible: boolean): string[] {
	const reasons = [];

	if (requireVisible && !isVisible(element)) {
		reasons.push('not-visible');
	}

	if (element.getAttribute('data-enable-grammarly') === 'false') {
		reasons.push('grammarly-disabled');
	}

	if (element.disabled) {
		reasons.push('disabled');
	}

	if (element.readOnly) {
		reasons.push('readonly');
	}

	return reasons;
}

function maybeAddTextareaTarget(element: HTMLTextAreaElement, requireVisible: boolean) {
	const reasons = getTextareaReasons(element, requireVisible);
	if (reasons.length > 0) {
		return;
	}

	fw.addTarget(element);
}

/** CodeMirror 6 `data-language` values that hold prose rather than code. */
const CODEMIRROR_PROSE_LANGUAGES = new Set(['markdown', 'mediawiki', 'wikitext']);

/** Open shadow roots found by the last walk, each already watched for new fields. */
let shadowRoots: ShadowRoot[] = [];
const observedRoots = new WeakSet<ShadowRoot>();
let shadowWalkAt = Number.NEGATIVE_INFINITY;
let shadowWalkQueued = false;
const SHADOW_WALK_MS = 500;

/**
 * Every open shadow root on the page, nested ones included. Fields inside them (web components,
 * embedded editors) are invisible to `document.querySelectorAll`. Walking every element is not
 * free, so the walk runs at most every `SHADOW_WALK_MS`, with one trailing scan for a burst.
 */
function openShadowRoots(): ShadowRoot[] {
	const now = performance.now();
	if (now - shadowWalkAt < SHADOW_WALK_MS) {
		if (!shadowWalkQueued) {
			shadowWalkQueued = true;
			setTimeout(
				() => {
					shadowWalkQueued = false;
					scan();
				},
				SHADOW_WALK_MS - (now - shadowWalkAt),
			);
		}
		return shadowRoots.filter((root) => root.host.isConnected);
	}
	shadowWalkAt = now;

	const found: ShadowRoot[] = [];
	const roots: (Document | ShadowRoot)[] = [document];
	for (let i = 0; i < roots.length; i++) {
		for (const element of roots[i].querySelectorAll('*')) {
			const shadow = element.shadowRoot;
			if (shadow == null) continue;
			found.push(shadow);
			roots.push(shadow);
			if (!observedRoots.has(shadow)) {
				observedRoots.add(shadow);
				new MutationObserver(scan).observe(shadow, { childList: true, subtree: true });
			}
		}
	}
	shadowRoots = found;
	return found;
}

function scan() {
	void syncGoogleDocsBridge();

	if (isGoogleDocsPage()) {
		return;
	}

	scanRoot(document);
	for (const root of openShadowRoots()) {
		scanRoot(root);
	}
}

function scanRoot(root: Document | ShadowRoot) {
	root.querySelectorAll<HTMLTextAreaElement>('textarea').forEach((element) => {
		maybeAddTextareaTarget(element, true);
	});

	// `spellcheck` reflects the effective state: an explicit attribute, an inherited one, or
	// the browser default for single-line fields (e.g. Firefox's `layout.spellcheckDefault`).
	root.querySelectorAll<HTMLInputElement>('input').forEach((element) => {
		if (element.type !== 'text' || !element.spellcheck) {
			return;
		}

		if (element.disabled || element.readOnly) {
			return;
		}

		fw.addTarget(element);
	});

	root
		.querySelectorAll('[data-testid="gutenberg-editor"], .block-editor-iframe__body')
		.forEach((element) => {
			const leafs = leafNodes(element);

			const seenBlockContainers = new Set<Element>();

			for (const leaf of leafs) {
				const blockContainer = getClosestBlockAncestor(leaf, element);

				if (!blockContainer || seenBlockContainers.has(blockContainer)) {
					continue;
				}

				seenBlockContainers.add(blockContainer);

				if (!isVisible(blockContainer)) {
					continue;
				}

				fw.addTarget(blockContainer);
			}
		});

	root
		.querySelectorAll<HTMLElement>('.cm-editor .cm-content[contenteditable="true"]')
		.forEach((element) => {
			const isTypstPlayground = window.location.hostname === 'typst.app';
			const explicitlyTypst = element.getAttribute('data-language') === 'typst';
			// CodeMirror sets `data-language` from its language extension. Prose and markup editors
			// (GitHub's markdown file editor, Wikipedia's wikitext source editor, notes apps) hold
			// prose, so lint them like Obsidian does. Code editors stay skipped.
			const isProse = CODEMIRROR_PROSE_LANGUAGES.has(element.getAttribute('data-language') ?? '');

			if (!isTypstPlayground && !explicitlyTypst && !isProse) {
				return;
			}

			if (element.closest('[contenteditable="false"],[disabled],[readonly]') != null) {
				return;
			}

			if (!isVisible(element)) {
				return;
			}

			if (!isProse) {
				element.setAttribute('data-language', 'typst');
			}
			fw.addTarget(element);
		});

	root.querySelectorAll('[contenteditable="true"],[contenteditable]').forEach((element) => {
		if (element.classList.contains('cm-content') && element.closest('.cm-editor') != null) {
			return;
		}

		const isLexicalEditor = element.getAttribute('data-lexical-editor') === 'true';
		// Slack's message compose box (Quill-based) sets spellcheck="false" and provides its own
		// spelling/autocomplete UI, but otherwise behaves like a normal rich-text contenteditable
		// editor, so treat it the same way we treat Lexical editors: don't skip it purely because
		// spellcheck is disabled.
		const isQuillEditor = element.classList.contains('ql-editor');
		// Allow Gmail and Outlook compose fields even when they disable browser spellcheck.
		const isWebmail =
			window.location.hostname === 'mail.google.com' ||
			window.location.hostname === 'outlook.live.com';

		if (
			element.matches('[role="combobox"]') ||
			element.getAttribute('data-enable-grammarly') === 'false' ||
			(element.getAttribute('spellcheck') === 'false' &&
				!isWebmail &&
				!isLexicalEditor &&
				!isQuillEditor &&
				element.getAttribute('data-language') !== 'markdown')
		) {
			return;
		}

		if (element.classList.contains('ck-editor__editable')) {
			element.querySelectorAll('p').forEach((paragraph) => {
				if (paragraph.closest('[contenteditable="false"],[disabled],[readonly]') != null) {
					return;
				}

				if (!isVisible(paragraph)) {
					return;
				}

				fw.addTarget(paragraph);
			});

			return;
		}

		const leafs = leafNodes(element);

		const seenBlockContainers = new Set<Element>();

		for (const leaf of leafs) {
			if (leaf.parentElement?.closest('[contenteditable="false"],[disabled],[readonly]') != null) {
				continue;
			}

			const blockContainer = getClosestBlockAncestor(leaf, element);

			if (!blockContainer || seenBlockContainers.has(blockContainer)) {
				continue;
			}

			seenBlockContainers.add(blockContainer);

			if (!isVisible(blockContainer)) {
				continue;
			}

			fw.addTarget(blockContainer);
		}

		// An empty editor can be its own target before the host inserts paragraphs.
		// Stop linting that ancestor once all its leaves belong to closer blocks.
		if (
			!element.matches('textarea, input') &&
			!seenBlockContainers.has(element) &&
			fw.hasTarget(element)
		) {
			void fw.removeTarget(element as HTMLElement);
		}
	});
}

scan();
new MutationObserver(scan).observe(document.body, {
	childList: true,
	subtree: true,
});

document.addEventListener(
	'focusin',
	(event) => {
		// The textarea itself, also when it sits in an open shadow root (`target` is then the host).
		const target = event.composedPath()[0] ?? event.target;
		if (!(target instanceof HTMLTextAreaElement)) {
			return;
		}

		maybeAddTextareaTarget(target, false);
	},
	{ capture: true },
);

setTimeout(scan, 1000);
