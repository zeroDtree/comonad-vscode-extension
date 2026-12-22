// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The generation types a chat can ask for. These are Comonad's own — `/continue`, `/swipe` and the
 * Send menu are built-in commands and real generations of the agent. Pure module: no `vscode`, no
 * `cordis`.
 */

export const GENERATION_TRIGGERS = ['normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet', 'notification'] as const;

export type GenerationTrigger = (typeof GENERATION_TRIGGERS)[number];

/** How each type reads in the UI, in upstream's wording. */
export const GENERATION_LABELS: Record<GenerationTrigger, string> = {
	normal: 'Normal',
	continue: 'Continue',
	impersonate: 'Impersonate',
	swipe: 'Swipe',
	regenerate: 'Regenerate',
	quiet: 'Quiet',
	notification: 'Task update',
};

export function generationTrigger(value: unknown): GenerationTrigger {
	return GENERATION_TRIGGERS.includes(value as GenerationTrigger) ? (value as GenerationTrigger) : 'normal';
}
