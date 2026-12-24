// SPDX-License-Identifier: AGPL-3.0-only
import { COMONAD_BLOCK, type PromptBlock } from './blocks';
import { estimateTokens, formatTokens, messageTokens } from './tokens';
import type { Message, RuntimeSnapshot, ToolSpec } from './types';

/**
 * The context usage card: what the last request sent to the model was made of, row by row.
 *
 * One number is measured and the rest is estimated. The provider's prompt size for the last request is
 * the only exact count; the rows are local estimates, so a measured total is split across them by their
 * shares and always adds up to the total shown. Pure module: no `vscode`, no `cordis`.
 */

/** The rows, in the order the card draws them. A row with no tokens is not drawn. */
export const CONTEXT_ROWS = [
	'identity',
	'tools',
	'modes',
	'instructions',
	'memory',
	'skills',
	'orchestration',
	'runtime',
	'toolDefinitions',
	'mcpTools',
	'conversation',
] as const;

export type ContextRow = (typeof CONTEXT_ROWS)[number];

/** The names the card shows: the Prompts tab's names for the prompt blocks, then the rest. */
export const CONTEXT_ROW_LABELS: Record<ContextRow, string> = {
	identity: 'Identity',
	tools: 'Tools',
	modes: 'Work modes',
	instructions: 'Instructions',
	memory: 'Memory',
	skills: 'Skills',
	orchestration: 'Orchestration',
	runtime: 'Runtime',
	toolDefinitions: 'Tool definitions',
	mcpTools: 'MCP tools',
	conversation: 'Conversation',
};

/** The raw local estimate per row for one request. Sparse: a row with no tokens is absent. */
export type ContextSnapshot = Partial<Record<ContextRow, number>>;

/** Where the window a chat is measured against comes from. */
export type ContextWindowSource = 'chat' | 'model' | 'fallback';

/** The system prompt blocks that map onto a row. The runtime block is counted from the history instead. */
const BLOCK_ROW: Partial<Record<string, ContextRow>> = {
	[COMONAD_BLOCK.identity]: 'identity',
	[COMONAD_BLOCK.tools]: 'tools',
	[COMONAD_BLOCK.modes]: 'modes',
	[COMONAD_BLOCK.instructions]: 'instructions',
	[COMONAD_BLOCK.memory]: 'memory',
	[COMONAD_BLOCK.skills]: 'skills',
	[COMONAD_BLOCK.orchestrator]: 'orchestration',
};

/** The largest count a stored row may carry; anything above it is a hand-edited value. */
const MAX_ROW_TOKENS = 1_000_000_000;

const toolTokenCache = new Map<string, number>();

/** What a set of tool definitions costs in a request, counted the way the turn budget counts them. */
export function toolDefinitionTokens(tools: readonly ToolSpec[]): number {
	const key = JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })));
	const cached = toolTokenCache.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const tokens = estimateTokens(key);
	if (toolTokenCache.size >= 32) {
		toolTokenCache.clear();
	}
	toolTokenCache.set(key, tokens);
	return tokens;
}

/**
 * The rows the laid-out system prompt blocks cost. The runtime block is excluded: it travels as a
 * model-only message, and the history carries one such message per prompt, which `snapshotOf` counts.
 */
export function systemRowsOf(blocks: readonly PromptBlock[]): ContextSnapshot {
	const rows: ContextSnapshot = {};
	for (const block of blocks) {
		const row = block.placement === 'runtime' ? undefined : BLOCK_ROW[block.id];
		if (!row) {
			continue;
		}
		const tokens = estimateTokens(block.text);
		if (tokens > 0) {
			rows[row] = (rows[row] ?? 0) + tokens;
		}
	}
	return rows;
}

/**
 * The rows of one request: the system prompt (`systemRows`, taken when the prompt was built), the tool
 * definitions, the runtime snapshots the history carries, and the conversation. `messages[0]` is the
 * system message the blocks already account for; a summary message is a system message too, and it
 * counts as conversation.
 */
export function snapshotOf(input: {
	systemRows: ContextSnapshot;
	messages: readonly Message[];
	runtime: readonly RuntimeSnapshot[];
	tools: readonly ToolSpec[];
}): ContextSnapshot {
	const rows: ContextSnapshot = { ...input.systemRows };
	const add = (row: ContextRow, tokens: number): void => {
		if (tokens > 0) {
			rows[row] = (rows[row] ?? 0) + tokens;
		}
	};
	const builtin = input.tools.filter((tool) => tool.origin !== 'mcp');
	const mcp = input.tools.filter((tool) => tool.origin === 'mcp');
	if (builtin.length) {
		add('toolDefinitions', toolDefinitionTokens(builtin));
	}
	if (mcp.length) {
		add('mcpTools', toolDefinitionTokens(mcp));
	}
	// buildModelHistory inserts each snapshot as a user message with the `at` of the prompt it precedes.
	const snapshots = new Map(input.runtime.map((entry) => [entry.at, entry.text]));
	input.messages.forEach((message, index) => {
		if (index === 0 && message.role === 'system' && !message.summarized) {
			return;
		}
		const runtime =
			message.role === 'user' && typeof message.at === 'number' && snapshots.get(message.at) === message.content;
		add(runtime ? 'runtime' : 'conversation', messageTokens(message));
	});
	return rows;
}

/**
 * Splits a measured total across the rows by their shares of the estimate, with the largest-remainder
 * method, so the rows add up to `used` exactly. A snapshot with no tokens cannot be split: no rows.
 */
export function allocate(used: number, snapshot: ContextSnapshot | undefined): ContextSnapshot {
	const total = Math.max(0, Math.round(used));
	const shares = positiveRows(snapshot);
	const weight = sumOf(shares);
	if (!total || !weight) {
		return {};
	}
	const parts = CONTEXT_ROWS.filter((row) => shares[row] !== undefined).map((row) => {
		const exact = (total * shares[row]!) / weight;
		return { row, whole: Math.floor(exact), rest: exact - Math.floor(exact) };
	});
	let spare = total - parts.reduce((sum, part) => sum + part.whole, 0);
	// The units left over go to the largest remainders. The sort is stable, so a tie keeps the row order.
	for (const part of [...parts].sort((left, right) => right.rest - left.rest)) {
		if (spare <= 0) {
			break;
		}
		part.whole += 1;
		spare -= 1;
	}
	const out: ContextSnapshot = {};
	for (const part of parts) {
		if (part.whole > 0) {
			out[part.row] = part.whole;
		}
	}
	return out;
}

/** A snapshot read back from a session file: known rows with whole, positive counts, or nothing. */
export function sanitizeContextSnapshot(value: unknown): ContextSnapshot | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const source = value as Record<string, unknown>;
	const rows: ContextSnapshot = {};
	for (const row of CONTEXT_ROWS) {
		const tokens = source[row];
		if (typeof tokens === 'number' && Number.isInteger(tokens) && tokens > 0 && tokens <= MAX_ROW_TOKENS) {
			rows[row] = tokens;
		}
	}
	return Object.keys(rows).length ? rows : undefined;
}

export interface ContextCardRow {
	id: ContextRow;
	label: string;
	tokens: number;
	/** The count as the card writes it; a provisional row carries the `~`. */
	text: string;
}

/** What the ring and the card draw. Every string is formatted here, once, so the webview only places text. */
export interface ContextCard {
	/** No provider measurement yet: the rows are local estimates and every figure carries a `~`. */
	estimated: boolean;
	/** The chat has no request to describe yet. */
	empty: boolean;
	used: number;
	window: number;
	/** The share of the window, rounded. Above 100 when a request overflowed the window. */
	percent: number;
	percentText: string;
	usedText: string;
	windowText: string;
	rows: ContextCardRow[];
	/** The ring's hover text. */
	tip: string;
	/** The ring's accessible name. */
	label: string;
	windowNote: string;
	/** The footnote under the rows. */
	note: string;
	/** The session segments the footer line shows: tokens and cost, the cache readout, the turn. */
	sessionDetail: string;
}

export interface ContextCardInput {
	/** The provider's prompt size for the chat's last request; absent until the chat is measured. */
	measured?: number;
	/** The rows: the last measured request's snapshot, or the provisional estimate's before the first one. */
	snapshot?: ContextSnapshot;
	window: number;
	windowSource: ContextWindowSource;
	sessionDetail: string;
}

/** The card for one chat, from its measurement or its provisional estimate. */
export function contextCardOf(input: ContextCardInput): ContextCard {
	const windowSize = Number.isFinite(input.window) ? Math.max(0, Math.round(input.window)) : 0;
	const measuredTotal =
		typeof input.measured === 'number' && Number.isFinite(input.measured) && input.measured > 0
			? Math.round(input.measured)
			: undefined;
	const estimated = measuredTotal === undefined;
	const tokensByRow =
		measuredTotal === undefined ? positiveRows(input.snapshot) : allocate(measuredTotal, input.snapshot);
	const used = measuredTotal ?? sumOf(tokensByRow);
	const empty = estimated && used === 0;
	const approx = estimated ? '~' : '';
	const percent = windowSize > 0 ? Math.round((used / windowSize) * 100) : 0;
	const percentText = `${approx}${percent}%`;
	const usedText = `${approx}${formatTokens(used)}`;
	const windowText = formatTokens(windowSize);
	const rows = CONTEXT_ROWS.filter((row) => tokensByRow[row] !== undefined).map((row) => {
		const tokens = tokensByRow[row]!;
		return { id: row, label: CONTEXT_ROW_LABELS[row], tokens, text: `${approx}${formatTokens(tokens)}` };
	});
	const suffix = estimated ? ' (estimate)' : '';
	return {
		estimated,
		empty,
		used,
		window: windowSize,
		percent,
		percentText,
		usedText,
		windowText,
		rows,
		tip: empty
			? 'Show context usage · No request yet'
			: `Show context usage · ${percentText} · ${usedText} / ${windowText}${suffix}`,
		label: empty
			? 'Context usage: no request yet'
			: `Context usage: ${percentText}, ${usedText} of ${windowText} tokens${suffix}`,
		windowNote: windowSentence(input.windowSource, windowText),
		note: footnote(empty, estimated, rows.length > 0),
		sessionDetail: input.sessionDetail,
	};
}

function windowSentence(source: ContextWindowSource, windowText: string): string {
	if (source === 'chat') {
		return `Window ${windowText} — set for this chat`;
	}
	if (source === 'model') {
		return `Window ${windowText} — from the model profile`;
	}
	return `Window ${windowText} — a fallback, not this model's own`;
}

function footnote(empty: boolean, estimated: boolean, hasRows: boolean): string {
	if (empty) {
		return 'The breakdown appears after the first request.';
	}
	if (estimated) {
		return 'No provider measurement yet: the rows are local estimates.';
	}
	if (hasRows) {
		return "Total is the provider's count for the last request; rows split it by the local estimate.";
	}
	return 'The breakdown appears after the next request.';
}

/** The rows with a positive, finite count, in the card's order. */
function positiveRows(snapshot: ContextSnapshot | undefined): ContextSnapshot {
	const rows: ContextSnapshot = {};
	for (const row of CONTEXT_ROWS) {
		const tokens = snapshot?.[row];
		if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
			rows[row] = tokens;
		}
	}
	return rows;
}

function sumOf(rows: ContextSnapshot): number {
	return CONTEXT_ROWS.reduce((sum, row) => sum + (rows[row] ?? 0), 0);
}
