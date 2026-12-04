import type { Finding, Priority, Status } from '@hp-ai/AiEngine';
import type { RewriteGoal } from '@hp-ai/prompts';
import type { AiSettings } from '@hp-ai/settings';

/** chrome.storage.local key holding the Harper Plus AI settings (an `AiSettings` object). */
export const AI_SETTINGS_KEY = 'harperPlusAi';

/** A finding as sent to content scripts (the paragraph text is left out to keep messages small). */
export type WireFinding = Omit<Finding, 'paragraph'>;

export type AiRequest =
	| { kind: 'aiScan'; domain: string; text: string }
	| {
			kind: 'aiRewrites';
			domain: string;
			target: string;
			context: string;
			problem: string;
			/** The rewrite goal; a plain fix for `problem` when absent. */
			goal?: RewriteGoal;
			priority: Priority;
	  }
	| { kind: 'aiIgnore'; id: string }
	| { kind: 'aiClearIgnored' }
	| { kind: 'aiListModels'; url?: string }
	| { kind: 'aiListOpenRouterModels' }
	| { kind: 'aiTest' };

export type AiResponse =
	| { kind: 'aiScan'; findings: WireFinding[] }
	| { kind: 'aiRewrites'; status: Status<string[]> }
	| { kind: 'aiModels'; models: { id: string; label: string }[]; error?: string }
	| { kind: 'aiTest'; ok: boolean; message: string }
	| { kind: 'unit' };

export function isAiRequest(r: unknown): r is AiRequest {
	const kind = (r as { kind?: unknown } | null)?.kind;
	return typeof kind === 'string' && kind.startsWith('ai');
}

export type { AiSettings };
