import type { LintOptions } from 'harper.js';
import { type Box, clipLintBox, closestBox, type IgnorableLintBox, visibleClipBox } from './Box';
import CardPopupHandler, { type LintCommand } from './CardPopupHandler';
import { isGoogleDocsTarget } from './computeLintBoxes/googleDocsUtilities';
import computeLintBoxes from './computeLintBoxes/index';
import { isHeading, isVisible } from './domUtils';
import ErrorPanel from './ErrorPanel';
import { getCaretPosition, getCMRoot } from './editorUtils';
import { getGoogleDocsLintWindows, MAX_LINT_TEXT_LENGTH } from './googleDocsLintWindows';
import Highlights, { type UnderlineStyle } from './Highlights';
import PopupHandler from './PopupHandler';
import { remapLintToCurrentSource } from './spanMapping';
import type { UnpackedLint, UnpackedLintGroups } from './unpackLint';

type ActivationKey = 'off' | 'shift' | 'control';

type Modifier = 'Ctrl' | 'Shift' | 'Alt' | 'Meta';

type Hotkey = {
	modifiers: Modifier[];
	key: string;
};

/** Hotkeys for the Obsidian-style commands. Unassigned commands are left out. */
export type CommandHotkeys = Partial<Record<LintCommand, Hotkey>>;

type FrameworkOptions = {
	/**
	 * `classic` is the two-panel suggestion popup used by Harper's website and editor.
	 * `card` is the Obsidian plugin's tooltip, opened by hover or click, with keyboard commands.
	 */
	popupStyle?: 'classic' | 'card';
};

/**
 * The key a shortcut names. On macOS, Option turns letters into symbols (Option+N is a dead
 * key), so letters and digits come from the physical key instead of the typed character.
 */
export function hotkeyKeyName(event: KeyboardEvent): string {
	const physical = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code ?? '');
	if (physical) return (physical[1] ?? physical[2]).toLowerCase();
	return event.key.toLowerCase();
}

/** The modifiers held during a key press, in the order shortcuts are written. */
export function hotkeyModifiers(event: KeyboardEvent): Modifier[] {
	const modifiers: Modifier[] = [];
	if (event.metaKey) modifiers.push('Meta');
	if (event.ctrlKey) modifiers.push('Ctrl');
	if (event.shiftKey) modifiers.push('Shift');
	if (event.altKey) modifiers.push('Alt');
	return modifiers;
}

/** How a modifier is shown to people: the Meta key is Cmd on macOS. */
export function modifierLabel(modifier: Modifier): string {
	if (modifier !== 'Meta') return modifier;
	return /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? 'Cmd' : 'Meta';
}

export function hotkeyMatches(event: KeyboardEvent, hotkey: Hotkey | undefined): boolean {
	if (!hotkey?.key) return false;
	const expected = hotkey.key.toLowerCase();
	return (
		(event.key.toLowerCase() === expected || hotkeyKeyName(event) === expected) &&
		event.ctrlKey === hotkey.modifiers.includes('Ctrl') &&
		event.altKey === hotkey.modifiers.includes('Alt') &&
		event.shiftKey === hotkey.modifiers.includes('Shift') &&
		event.metaKey === hotkey.modifiers.includes('Meta')
	);
}

type FrameworkActions = {
	ignoreLint?: (hash: string) => Promise<void>;
	getActivationKey?: () => Promise<ActivationKey>;
	getHotkey?: () => Promise<Hotkey>;
	getCommandHotkeys?: () => Promise<CommandHotkeys>;
	getDelay?: () => Promise<number>;
	openOptions?: () => Promise<void>;
	addToUserDictionary?: (words: string[]) => Promise<void>;
	reportError?: (lint: UnpackedLint, ruleId: string) => Promise<void>;
	setRuleEnabled?: (ruleId: string, enabled: boolean) => Promise<void> | void;
	/** Obsidian's "Toggle automatic grammar checking": pause or resume Harper here. */
	toggleAutoLint?: () => Promise<void>;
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

/** Orchestrates linting and rendering in response to events on the page. */
export default class LintFramework {
	private highlights: Highlights;
	private popupHandler: PopupHandler | CardPopupHandler;
	private cardHandler: CardPopupHandler | null = null;
	private errorPanel: ErrorPanel | null = null;
	private targets: Set<Node>;
	private scrollableAncestors: Set<HTMLElement>;
	private lintRequest: Promise<unknown> | null = null;
	private renderRequested = false;
	private lintDelayTimer: number | null = null;
	private lastInputAt = 0;
	private lastLints: { target: HTMLElement; lints: UnpackedLintGroups }[] = [];
	private lastBoxes: IgnorableLintBox[] = [];
	private lastLintBoxes: IgnorableLintBox[] = [];

	/** The function to be called to re-render the highlights. This is a variable because it is used to register/deregister event listeners. */
	private updateEventCallback: () => void;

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
		options: FrameworkOptions = {},
	) {
		this.lintProvider = lintProvider;
		this.actions = actions;
		this.highlights = new Highlights();
		if (options.popupStyle === 'card') {
			const cardActions = {
				addToUserDictionary: actions.addToUserDictionary,
				setRuleEnabled: actions.setRuleEnabled,
				refresh: () => this.requestLintUpdate(true),
			};
			const cardHandler = new CardPopupHandler(cardActions, (keys) =>
				this.errorPanel?.reveal(keys),
			);
			this.cardHandler = cardHandler;
			const ignoreLint = actions.ignoreLint;
			this.errorPanel = new ErrorPanel(
				cardActions,
				() => cardHandler.handlers(),
				ignoreLint
					? async (boxes) => {
							// One at a time so each hash lands in storage, then a single re-lint.
							for (const hash of new Set(boxes.map((box) => box.lint.context_hash))) {
								await ignoreLint(hash);
							}
							await this.requestLintUpdate(true);
						}
					: undefined,
			);
			this.popupHandler = cardHandler;
		} else {
			this.popupHandler = new PopupHandler({
				getActivationKey: actions.getActivationKey,
				openOptions: actions.openOptions,
				addToUserDictionary: actions.addToUserDictionary,
				reportError: actions.reportError,
				setRuleEnabled: actions.setRuleEnabled,
			});
		}
		this.targets = new Set();
		this.scrollableAncestors = new Set();
		this.lastLints = [];

		this.updateEventCallback = () => {
			this.lastInputAt = Date.now();
			this.update();
		};

		// Catches edge cases where editors do not correctly emit events.
		const timeoutCallback = () => {
			this.update();

			setTimeout(timeoutCallback, 1000);
		};
		timeoutCallback();

		this.attachWindowListeners();
	}

	/** Enable optional hover activation without changing click or keyboard activation. */
	public setOpenSuggestionsOnHover(enabled: boolean): void {
		this.popupHandler.setOpenSuggestionsOnHover(enabled);
	}

	/** Choose Obsidian's squiggly underline or the straight "web-style" one. */
	public setUnderlineStyle(style: UnderlineStyle): void {
		this.highlights.setUnderlineStyle(style);
		this.requestRender();
	}

	/** Show or hide the error panel button (card style only). */
	public setErrorPanelEnabled(enabled: boolean): void {
		this.errorPanel?.setEnabled(enabled);
	}

	/** Re-measure highlights after the page moved text without editing it. */
	public refreshLayout(): void {
		this.requestRender();
	}

	/**
	 * Record an edit the framework could not observe itself (Google Docs types into an iframe),
	 * so the lint delay applies to it.
	 */
	public noteInput(): void {
		this.lastInputAt = Date.now();
	}

	/** Run an Obsidian-style command. Returns whether it did anything (card style only). */
	public runCommand(command: LintCommand): boolean {
		switch (command) {
			case 'toggleAutoLint':
				if (!this.actions.toggleAutoLint) return false;
				void this.actions.toggleAutoLint().catch(console.error);
				return true;
			case 'toggleSidebar':
				return this.errorPanel?.toggle() ?? false;
			case 'ignoreAll':
				return this.errorPanel?.ignoreAllCommand() ?? false;
			default:
				return this.cardHandler?.runCommand(command) ?? false;
		}
	}

	/** Re-read hotkeys after the user changes them. */
	public reloadHotkeys: () => Promise<void> = async () => {};

	/** Returns the currents targets that are visible on-screen. */
	onScreenTargets(): Node[] {
		const onScreen = [] as Node[];

		for (const target of this.targets) {
			if (isVisible(target)) {
				onScreen.push(target);
			}
		}

		return onScreen;
	}

	async update() {
		this.requestRender();
		this.requestLintUpdate();
	}

	async requestLintUpdate(immediate = false): Promise<void> {
		const delay = (await this.actions.getDelay?.()) ?? 0;
		const remainingDelay = delay - (Date.now() - this.lastInputAt);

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
						return { target: target as HTMLElement, lints: lintsBySource };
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

					return { target: target as HTMLElement, lints: lintsBySource };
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
		let hotkey = await this.actions.getHotkey?.();
		let commandHotkeys = (await this.actions.getCommandHotkeys?.()) ?? {};
		this.reloadHotkeys = async () => {
			hotkey = await this.actions.getHotkey?.();
			commandHotkeys = (await this.actions.getCommandHotkeys?.()) ?? {};
		};

		document.addEventListener(
			'keydown',
			(event: KeyboardEvent) => {
				for (const [command, commandHotkey] of Object.entries(commandHotkeys)) {
					if (hotkeyMatches(event, commandHotkey) && this.runCommand(command as LintCommand)) {
						event.preventDefault();
						event.stopImmediatePropagation();
						return;
					}
				}

				if (hotkeyMatches(event, hotkey)) {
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
							if (this.cardHandler) {
								this.cardHandler.apply(previousBox, suggestions[0]);
							} else {
								void Promise.resolve(previousBox.applySuggestion(suggestions[0])).catch(
									console.error,
								);
							}
						} else {
							void previousBox.ignoreLint?.();
						}
					}
				}
			},
			{ capture: true },
		);
	}

	public async addTarget(target: Node) {
		if (!this.targets.has(target)) {
			this.targets.add(target);
			this.update();
			this.attachTargetListeners(target);
		}
	}

	public async removeTarget(target: HTMLElement) {
		if (this.targets.has(target)) {
			this.targets.delete(target);
			this.update();
			this.detachTargetListeners(target);
		} else {
			throw new Error('HTMLElement not added.');
		}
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
			const boxes = this.lastLints.flatMap(({ target, lints }) => {
				if (!target) {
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

						return computeLintBoxes(target, currentLint, ruleName, {
							ignoreLint: this.actions.ignoreLint
								? async (hash: string) => {
										await this.actions.ignoreLint?.(hash);
										await this.requestLintUpdate(true);
									}
								: undefined,
						});
					}),
				);
			});
			this.lastLintBoxes = boxes;
			const visibleBoxes = clipToEditors(boxes);
			this.highlights.renderLintBoxes(visibleBoxes);
			this.popupHandler.updateLintBoxes(visibleBoxes, boxes);
			this.errorPanel?.update(boxes);

			this.renderRequested = false;
			this.lastBoxes = boxes;
		});
	}
}

/**
 * Drop or trim boxes that fall outside their editor's visible area (e.g. lines scrolled out of a
 * scrolling contenteditable), so underlines and hover targets never land on surrounding content.
 * Google Docs boxes come from its own geometry and are left alone.
 */
function clipToEditors(boxes: IgnorableLintBox[]): IgnorableLintBox[] {
	const clips = new Map<Element, Box>();
	return boxes.flatMap((box) => {
		const el = box.source instanceof Text ? box.source.parentElement : box.source;
		if (el == null || isGoogleDocsTarget(el)) return [box];
		let clip = clips.get(el);
		if (clip == null) {
			clip = visibleClipBox(el);
			clips.set(el, clip);
		}
		const clipped = clipLintBox(box, clip);
		return clipped ? [clipped] : [];
	});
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
