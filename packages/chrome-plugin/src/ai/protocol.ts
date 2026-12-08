import type { Finding, Priority, Status } from '@hp-ai/AiEngine';
import type { RewriteGoal, ToneReport } from '@hp-ai/prompts';
import type { AiSettings } from '@hp-ai/settings';
import type { AiCommand } from 'lint-framework';

/** chrome.storage.local key holding the Harper Plus AI settings (an `AiSettings` object). */
export const AI_SETTINGS_KEY = 'harperPlusAi';

/** A finding as sent to content scripts (the paragraph text is left out to keep messages small). */
export type WireFinding = Omit<Finding, 'paragraph'>;

export type AiRequest =
	/** `field` names the text field within the sending tab/frame (LintFramework's scanScope). */
	| { kind: 'aiScan'; domain: string; text: string; field?: string }
	| {
			kind: 'aiRewrites';
			domain: string;
			target: string;
			context: string;
			problem: string;
			/** The rewrite goal; a plain fix for `problem` when absent. */
			goal?: RewriteGoal;
			priority: Priority;
			/** Asked for by a rewrite command, which works with "AI rewrites" on cards turned off. */
			command?: boolean;
	  }
	/** The background's status for a fix rewrite without queuing one (Obsidian's `ai.peek`). */
	| { kind: 'aiPeekRewrites'; target: string; goal: RewriteGoal }
	| { kind: 'aiIgnore'; id: string }
	| { kind: 'aiClearIgnored' }
	| { kind: 'aiListModels'; url?: string }
	| { kind: 'aiListOpenRouterModels' }
	| { kind: 'aiTest' }
	/** Obsidian's automatic tone check of the open note; here the focused text field. */
	| {
			kind: 'aiTone';
			domain: string;
			text: string;
			/** Asked for by the "Detect tone" command: always runs, like Obsidian's `announce`. */
			announce?: boolean;
	  }
	/** OpenRouter spend since the browser started (Obsidian shows it under the OpenRouter settings). */
	| { kind: 'aiSpend' };

export type AiResponse =
	| { kind: 'aiScan'; findings: WireFinding[] }
	/** Background -> content script: new AI findings landed (or a paragraph is ready to scan). */
	| { kind: 'aiChanged' }
	| { kind: 'aiRewrites'; status: Status<string[]> }
	/** null when no rewrite was ever requested for that target. */
	| { kind: 'aiPeek'; status: Status<string[]> | null }
	| { kind: 'aiModels'; models: { id: string; label: string }[]; error?: string }
	| { kind: 'aiTest'; ok: boolean; message: string }
	| { kind: 'aiSpend'; usd: number }
	/** null when tone detection is off, the site is off, or a background check is not allowed now. */
	| { kind: 'aiTone'; status: Status<ToneReport> | null }
	/** Background -> content script: the tone check it asked for has landed. */
	| { kind: 'aiToneChanged' }
	/** Background -> content script: an AI command picked from the right-click menu. */
	| { kind: 'aiCommand'; command: AiCommand }
	| { kind: 'unit' };

export function isAiRequest(r: unknown): r is AiRequest {
	const kind = (r as { kind?: unknown } | null)?.kind;
	return typeof kind === 'string' && kind.startsWith('ai');
}

export type { AiSettings };
