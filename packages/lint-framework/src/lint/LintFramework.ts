import type { LintOptions } from 'harper.js';
import { type Box, closestBox, type IgnorableLintBox } from './Box';
import { isGoogleDocsTarget } from './computeLintBoxes/googleDocsUtilities';
import computeLintBoxes from './computeLintBoxes/index';
import { isHeading, isVisible } from './domUtils';
import { getCaretPosition, getCMRoot } from './editorUtils';
import { getGoogleDocsLintWindows, MAX_LINT_TEXT_LENGTH } from './googleDocsLintWindows';
import Highlights from './Highlights';
import PopupHandler from './PopupHandler';
import type { AiRewritesProvider } from './SuggestionBox';
import { remapLintToCurrentSource } from './spanMapping';
import type { UnpackedLint, UnpackedLintGroups } from './unpackLint';

type ActivationKey = 'off' | 'shift' | 'control';

type Modifier = 'Ctrl' | 'Shift' | 'Alt';

type Hotkey = {
	modifiers: Modifier[];
	key: string;
};

type FrameworkActions = {
	ignoreLint?: (hash: string) => Promise<void>;
	getActivationKey?: () => Promise<ActivationKey>;
	getHotkey?: () => Promise<Hotkey>;
	getDelay?: () => Promise<number>;
	openOptions?: () => Promise<void>;
	addToUserDictionary?: (words: string[]) => Promise<void>;
	reportError?: (lint: UnpackedLint, ruleId: string) => Promise<void>;
	setRuleEnabled?: (ruleId: string, enabled: boolean) => Promise<void> | void;
	aiRewrites?: AiRewritesProvider;
};

/** Events on an input (any kind) that can trigger a re-render. */
const INPUT_EVENTS = ['focus', 'keyup', 'keydown', 'paste', 'change', 'scroll', 'input'];
/** Events on the window that can trigger a re-render. */
const PAGE_EVENTS = [
	'resize',
	'scroll',
	'keyup',
	'keydown',
	'input',
	'compositionend',
	'selectionchange',
];

/**
 * Harper Plus: minimum pause after typing before a fresh lint pass runs, regardless of the
 * user's delay setting (which defaults to 0 and otherwise lints on every keystroke).
 */
const MIN_TYPING_LINT_DELAY_MS = 600;
/**
 * Harper Plus: while the user typed within this window, lints touching the caret (the word
 * being typed) are hidden so half-written words are not flagged.
 */
const TYPING_IDLE_MS = 1200;

/** True when an event is the user actually editing text (not scrolling, focusing, or moving the caret). */
function isTypingEvent(event: unknown): boolean {
	if (Array.isArray(event)) {
		// MutationObserver callback: characterData changes in the target.
		return event.some((m) => m instanceof MutationRecord && m.type === 'characterData');
	}
	if (!(event instanceof Event)) return false;
	switch (event.type) {
		case 'input':
		case 'paste':
		case 'compositionend':
			return true;
		case 'keydown': {
			const e = event as KeyboardEvent;
			if (e.ctrlKey || e.metaKey || e.altKey) return false;
			return e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter';
		}
		default:
			return false;
	}
}

/** Orchestrates linting and rendering in response to events on the page. */
export default class LintFramework {
	private highlights: Highlights;
	private popupHandler: PopupHandler;
	/** Maps registered nodes to their current registration records and observers. */
	private targets: Map<Node, { observer?: MutationObserver }>;
	private scrollableAncestors: Set<HTMLElement>;
	private lintRequest: Promise<unknown> | null = null;
	private renderRequested = false;
	private lintDelayTimer: number | null = null;
	private lastInputAt = 0;
	private lastTypingAt = 0;
	private typingIdleTimer: number | null = null;
	private lastLints: {
		target: HTMLElement;
		targetIdentity: object;
		lints: UnpackedLintGroups;
	}[] = [];
	private lastBoxes: IgnorableLintBox[] = [];
	private lastLintBoxes: IgnorableLintBox[] = [];

	/** The function to be called to re-render the highlights. This is a variable because it is used to register/deregister event listeners. */
	private updateEventCallback: (event?: unknown) => void;

	/** Function used to fetch lints for a given text/domain. */
	private lintProvider: (
		text: string,
		domain: string,
		options?: LintOptions,
	) => Promise<UnpackedLintGroups>;
	/** Actions wired by host environment (extension/app). */
	private actions: FrameworkActions;

	constructor(
		lintProvider: (
			text: string,
			domain: string,
			options?: LintOptions,
		) => Promise<UnpackedLintGroups>,
		actions: FrameworkActions,
	) {
		this.lintProvider = lintProvider;
		this.actions = actions;
		this.highlights = new Highlights();
		this.popupHandler = new PopupHandler({
			getActivationKey: actions.getActivationKey,
			openOptions: actions.openOptions,
			addToUserDictionary: actions.addToUserDictionary,
			reportError: actions.reportError,
			setRuleEnabled: actions.setRuleEnabled,
			aiRewrites: actions.aiRewrites,
		});
		this.targets = new Map();
		this.scrollableAncestors = new Set();
		this.lastLints = [];

		this.updateEventCallback = (event?: unknown) => {
			this.lastInputAt = Date.now();
			if (isTypingEvent(event)) this.markTyping();
			this.update();
		};

		// Catches edge cases where editors do not correctly emit events.
		const timeoutCallback = () => {
			this.update();

			setTimeout(timeoutCallback, 1000);
		};
		timeoutCallback();

		this.attachWindowListeners();
		// A click ends the typing burst: it moves the caret on purpose (often into a lint to open
		// its popup), so caret-adjacent lints must not be hidden after it.
		window.addEventListener('pointerdown', () => this.endTyping(), true);
	}

	private endTyping() {
		if (this.lastTypingAt === 0) return;
		this.lastTypingAt = 0;
		if (this.typingIdleTimer != null) {
			window.clearTimeout(this.typingIdleTimer);
			this.typingIdleTimer = null;
		}
		this.requestRender();
	}

	/** Enable optional hover activation without changing click or keyboard activation. */
	public setOpenSuggestionsOnHover(enabled: boolean): void {
		this.popupHandler.setOpenSuggestionsOnHover(enabled);
	}

	/** Returns the currents targets that are visible on-screen. */
	onScreenTargets(): Node[] {
		const onScreen = [] as Node[];

		for (const target of this.targets.keys()) {
			if (isVisible(target)) {
				onScreen.push(target);
			}
		}

		return onScreen;
	}

	/** Record a keystroke and re-render once the user has paused, revealing caret-adjacent lints. */
	private markTyping() {
		this.lastTypingAt = Date.now();
		if (this.typingIdleTimer != null) window.clearTimeout(this.typingIdleTimer);
		this.typingIdleTimer = window.setTimeout(() => {
			this.typingIdleTimer = null;
			this.requestRender();
		}, TYPING_IDLE_MS + 20);
	}

	private isTyping(): boolean {
		return Date.now() - this.lastTypingAt < TYPING_IDLE_MS;
	}

	async update() {
		this.requestRender();
		this.requestLintUpdate();
	}

	async requestLintUpdate(immediate = false): Promise<void> {
		const userDelay = (await this.actions.getDelay?.()) ?? 0;
		// Keystrokes always get at least a short pause; other events honor the user's setting.
		const sinceTyping = Date.now() - this.lastTypingAt;
		const typingRemaining = MIN_TYPING_LINT_DELAY_MS - sinceTyping;
		const userRemaining = userDelay - (Date.now() - this.lastInputAt);
		const delay = Math.max(userDelay, typingRemaining > 0 ? MIN_TYPING_LINT_DELAY_MS : 0);
		const remainingDelay = Math.max(userRemaining, typingRemaining);

		// Extend the delay if there is one in effect (this is the debounce behavior).
		if (!immediate && delay > 0 && remainingDelay > 0) {
			if (this.lintDelayTimer != null) {
				window.clearTimeout(this.lintDelayTimer);
			}

			this.lintDelayTimer = window.setTimeout(() => {
				this.lintDelayTimer = null;
				this.requestLintUpdate();
			}, remainingDelay);
			return;
		}

		if (this.lintDelayTimer != null) {
			window.clearTimeout(this.lintDelayTimer);
			this.lintDelayTimer = null;
		}

		if (this.lintRequest != null) {
			if (!immediate) {
				return;
			}

			// An immediate refresh must run after the current request. Running them concurrently
			// allows an older result to finish last and redraw a lint that was just ignored.
			try {
				await this.lintRequest;
			} catch {
				// Still attempt the explicitly requested refresh after a failed background request.
			}
			await this.requestLintUpdate(true);
			return;
		}

		if (this.targets.size !== 0) {
			const request = Promise.all(
				this.onScreenTargets().map(async (target) => {
					if (!document.contains(target)) {
						this.targets.delete(target);
						return { target: null as HTMLElement | null, lints: {} };
					}

					const targetIdentity = this.targets.get(target)!;
					const { text, isCM, newLineIndices } = this.getTargetText(target);

					if (!text) {
						return { target: null as HTMLElement | null, lints: {} };
					}

					const language = getTargetLanguage(target);
					if (text.length > MAX_LINT_TEXT_LENGTH) {
						const windows =
							target instanceof HTMLElement ? getGoogleDocsLintWindows(target, text) : [];
						if (windows.length === 0) {
							return { target: null as HTMLElement | null, lints: {} };
						}
						const lintsBySource: UnpackedLintGroups = {};
						for (const span of windows) {
							const windowText = text.slice(span.start, span.end);
							// Providers can cache their objects. Keep their window-local spans/source
							// intact, and bind our copy to the full projection captured before await.
							const groups = window.structuredClone(
								await this.lintProvider(windowText, window.location.hostname, {
									forceAllHeadings: isHeading(target),
									language,
								}),
							);
							for (const [rule, lints] of Object.entries(groups)) {
								for (const lint of lints) {
									lint.span.start += span.start;
									lint.span.end += span.start;
									lint.source = text;
								}
								lintsBySource[rule] ??= [];
								lintsBySource[rule].push(...lints);
							}
						}
						return { target: target as HTMLElement, targetIdentity, lints: lintsBySource };
					}
					let lintsBySource = await this.lintProvider(text, window.location.hostname, {
						forceAllHeadings: isHeading(target),
						language,
					});

					if (isCM) {
						// We're about to modify a reference, so let's work on a copy.
						lintsBySource = window.structuredClone(lintsBySource);

						for (const lints of Object.values(lintsBySource)) {
							for (const lint of lints) {
								const offset_start = newLineIndices.findIndex((i) => i > lint.span.start);
								const offset_end = newLineIndices.findIndex((i) => i > lint.span.end);

								lint.span.start -= offset_start;
								lint.span.end -= offset_end;
							}
						}
					}

					return { target: target as HTMLElement, targetIdentity, lints: lintsBySource };
				}),
			);

			this.lintRequest = request;
			const lintResults = await request.finally(() => {
				if (this.lintRequest === request) {
					this.lintRequest = null;
				}
			});
			this.lastLints = lintResults.filter((r) => r.target != null) as any;
			this.requestRender();
		}
	}

	/**
	 * Hotkey to apply the suggestion of the most likely word
	 */
	public async lintHotkey() {
		const hotkey = await this.actions.getHotkey?.();

		document.addEventListener(
			'keydown',
			(event: KeyboardEvent) => {
				if (!hotkey) return;

				const key = event.key.toLowerCase();
				const expectedKey = hotkey.key.toLowerCase();

				const hasCtrl = event.ctrlKey === hotkey.modifiers.includes('Ctrl');
				const hasAlt = event.altKey === hotkey.modifiers.includes('Alt');
				const hasShift = event.shiftKey === hotkey.modifiers.includes('Shift');

				const match = key === expectedKey && hasCtrl && hasAlt && hasShift;

				if (match) {
					event.preventDefault();
					event.stopImmediatePropagation();

					const caretPosition = getCaretPosition();

					if (caretPosition != null) {
						const closestIdx = closestBox(caretPosition, this.lastBoxes);

						if (closestIdx < 0) {
							return;
						}

						const previousBox = this.lastBoxes[closestIdx];
						const suggestions = previousBox.lint.suggestions;
						if (suggestions.length > 0) {
							previousBox.applySuggestion(suggestions[0]);
						} else {
							previousBox.ignoreLint?.();
						}
					}
				}
			},
			{ capture: true },
		);
	}

	public hasTarget(target: Node): boolean {
		return this.targets.has(target);
	}

	public async addTarget(target: Node) {
		if (!this.targets.has(target)) {
			this.targets.set(target, {});
			this.update();
			this.attachTargetListeners(target);
		}
	}

	public async removeTarget(target: HTMLElement) {
		const registration = this.targets.get(target);
		if (registration) {
			this.targets.delete(target);
			this.update();
			this.detachTargetListeners(target);
			registration.observer?.disconnect();
		} else {
			throw new Error('HTMLElement not added.');
		}
	}

	private isCurrentTarget(target: Node, identity: object): boolean {
		return this.targets.get(target) === identity;
	}

	/** Return the last known ignorable lint boxes rendered on-screen. */
	public getLastIgnorableLintBoxes(): IgnorableLintBox[] {
		return this.lastLintBoxes;
	}

	private attachTargetListeners(target: Node) {
		for (const event of INPUT_EVENTS) {
			target.addEventListener(event, this.updateEventCallback);
		}

		const observer = new MutationObserver(this.updateEventCallback);
		this.targets.get(target)!.observer = observer;
		const config = { subtree: true, characterData: true };

		if ((target as any).tagName == undefined) {
			observer.observe((target as any).parentElement!, config);
		} else {
			observer.observe(target as Element, config);
		}

		const scrollableAncestors = getScrollableAncestors(target);

		for (const el of scrollableAncestors) {
			if (!this.scrollableAncestors.has(el as HTMLElement)) {
				this.scrollableAncestors.add(el as HTMLElement);
				(el as HTMLElement).addEventListener('scroll', this.updateEventCallback, {
					capture: true,
					passive: true,
				});
			}
		}
	}

	private detachTargetListeners(target: HTMLElement) {
		for (const event of INPUT_EVENTS) {
			target.removeEventListener(event, this.updateEventCallback);
		}
	}

	private attachWindowListeners() {
		this.lintHotkey();
		for (const event of PAGE_EVENTS) {
			window.addEventListener(event, this.updateEventCallback);
		}
	}

	private getTargetText(target: Node): {
		text: string | null;
		isCM: boolean;
		newLineIndices: number[];
	} {
		let text: string | null = null;

		// Check if it is a CodeMirror instance, which needs to be handled in a specific way.
		const isCM = target instanceof HTMLElement && getCMRoot(target) != null;

		if (isCM) {
			const lineElements = (target as HTMLElement).querySelectorAll<HTMLElement>('.cm-line');
			const lines = Array.from(lineElements).map((el) => el.textContent);
			text = lines.reduce((acc: string, x: string | null) => `${acc}${x ?? ''}\n`, '');
		} else if (target instanceof HTMLElement && isGoogleDocsTarget(target)) {
			// The mirror already contains logical whitespace. innerText inserts line breaks
			// between its positioned spans, splitting sentences at formatting boundaries.
			text = target.textContent;
		} else {
			text =
				target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement
					? target.value
					: (target as HTMLElement).innerText;
		}

		const newLineIndices: number[] = [];
		let i = 0;
		for (const c of text ?? '') {
			if (c == '\n') {
				newLineIndices.push(i);
			}
			i++;
		}

		return { text, isCM, newLineIndices };
	}

	private requestRender() {
		if (this.renderRequested) {
			return;
		}

		this.renderRequested = true;

		requestAnimationFrame(() => {
			let boxes = this.lastLints.flatMap(({ target, targetIdentity, lints }) => {
				if (!target || !this.isCurrentTarget(target, targetIdentity)) {
					return [];
				}
				const mapped = isGoogleDocsTarget(target);

				const { text, isCM } = this.getTargetText(target);
				if (text == null) {
					return [];
				}

				return Object.entries(lints).flatMap(([ruleName, ls]) =>
					ls.flatMap((lint) => {
						const currentLint =
							isCM || mapped
								? lint.source === text
									? lint
									: null
								: remapLintToCurrentSource(lint, text);
						if (currentLint == null) {
							return [];
						}

						const lintBoxes = computeLintBoxes(target, currentLint, ruleName, {
							ignoreLint: this.actions.ignoreLint
								? async (hash: string) => {
										await this.actions.ignoreLint?.(hash);
										await this.requestLintUpdate(true);
									}
								: undefined,
						});
						for (const box of lintBoxes) {
							const applySuggestion = box.applySuggestion;
							box.applySuggestion = (suggestion) => {
								if (this.isCurrentTarget(target, targetIdentity)) {
									return applySuggestion(suggestion);
								}
							};
						}
						return lintBoxes;
					}),
				);
			});
			// While typing, hide lints at the caret: the word there is probably unfinished.
			if (this.isTyping()) {
				const caret = getCaretPosition();
				if (caret != null) {
					boxes = boxes.filter((box) => !touchesCaret(box, caret));
				}
			}
			this.lastLintBoxes = boxes;
			this.highlights.renderLintBoxes(boxes);
			this.popupHandler.updateLintBoxes(boxes);

			this.renderRequested = false;
			this.lastBoxes = boxes;
		});
	}
}

/** True when the caret sits inside or directly against a lint's box on the same line. */
function touchesCaret(box: Box, caret: Box): boolean {
	const caretMidY = caret.y + caret.height / 2;
	const sameLine = caretMidY >= box.y - 2 && caretMidY <= box.y + box.height + 2;
	const slack = 3;
	return sameLine && caret.x >= box.x - slack && caret.x <= box.x + box.width + slack;
}

/**
 * Returns all scrollable ancestor elements of a given element,
 * ordered from nearest to furthest (ending with the page scroller).
 */
function getScrollableAncestors(element: Node): Element[] {
	const scrollables: Element[] = [];
	const root = document.scrollingElement || document.documentElement;
	let parent = (element as any).parentElement;

	while (parent) {
		const style = window.getComputedStyle(parent);
		const { overflowY, overflowX } = style;
		const canScrollY = overflowY.includes('auto') || overflowY.includes('scroll');
		const canScrollX = overflowX.includes('auto') || overflowX.includes('scroll');

		if (canScrollY || canScrollX) {
			scrollables.push(parent);
		}
		parent = parent.parentElement;
	}

	// Always include the document scroller at the end
	if (root && scrollables[scrollables.length - 1] !== root) {
		scrollables.push(root);
	}

	return scrollables;
}

function getTargetLanguage(target: Node): LintOptions['language'] | undefined {
	if (!(target instanceof Element)) return undefined;

	const language = target.getAttribute('data-language');
	switch (language) {
		case 'plaintext':
		case 'markdown':
		case 'typst':
			return language;
		default:
			return undefined;
	}
}
