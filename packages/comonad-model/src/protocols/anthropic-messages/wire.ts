// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The anthropic-messages wire: request body shape, the SSE event shape, and their
 * mapping onto the protocol-neutral events. Two wire facts live here: `max_tokens` is
 * mandatory, and usage arrives in pieces — the input half on `message_start`, the output
 * half on `message_delta` — with cache reads and cache writes as their own fields.
 */
import type { OptionSchema, OptionValues, ResolvedProvider } from '../../config/schema';
import type { ResolvedThinking } from '../../config/thinking';
import type { FinishReason, InvocationContext, Message, ToolDeclaration, UsageRecord } from '../../types';
import { toAnthropicMessages, toAnthropicTools } from './messages';

/** What this wire calls its knobs. */
export const ANTHROPIC_MESSAGES_OPTIONS: OptionSchema = {
	maxTokens: { type: 'number' },
	reasoningEffort: { type: 'string', enum: ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max'] },
	// Adaptive thinking is on by default on current models, but it does not hand back what it
	// thought unless asked: `summarized` requests the summary, `omitted` saves the bytes.
	thinkingDisplay: { type: 'string', enum: ['summarized', 'omitted'] },
	// Automatic prompt caching: one top-level breakpoint that moves forward with the conversation.
	promptCaching: { type: 'string', enum: ['auto', 'off'] },
	promptCacheTtl: { type: 'string', enum: ['5m', '1h'] },
	extraBody: { type: 'object' },
};

/**
 * A thinking budget for the `enabled` shape, in tokens. The rung sets the depth; the endpoint
 * rejects a budget under 1024, and `max_tokens` must stay above it.
 */
function budgetFor(level: string | undefined): number {
	const budgets: Record<string, number> = { minimal: 1_024, low: 2_048, medium: 8_192, high: 16_384, xhigh: 24_576, max: 32_768 };
	return budgets[level ?? 'medium'] ?? 8_192;
}

/** The Messages API request body for one chat call. */export function chatBody(
	_resolved: ResolvedProvider,
	request: {
		model: string;
		messages: readonly Message[];
		tools: readonly ToolDeclaration[];
		options: OptionValues;
		thinking: ResolvedThinking;
		ctx?: InvocationContext;
	},
): Record<string, unknown> {
	const options = request.options;
	const { system, messages } = toAnthropicMessages(request.messages);
	const body: Record<string, unknown> = {
		model: request.model,
		// The wire refuses a request without a hard output cap.
		max_tokens: typeof options.maxTokens === 'number' ? options.maxTokens : 64_000,
		messages,
		stream: true,
	};
	if (system) {
		body.system = system;
	}
	if (request.tools.length) {
		body.tools = toAnthropicTools(request.tools);
	}
	// The Messages API opts into prompt caching explicitly. The top-level form moves the
	// breakpoint forward as the conversation grows, which is what a multi-turn agent wants.
	// One-off calls (compaction, soft-route, hooks) have a unique prompt: caching them would only
	// buy a cache write, so they opt out by call kind.
	const kind = request.ctx?.attributes?.kind;
	const cacheable = kind === undefined || kind === 'chat';
	if (cacheable && options.promptCaching !== 'off') {
		body.cache_control = {
			type: 'ephemeral',
			...(options.promptCacheTtl === '1h' ? { ttl: '1h' } : {}),
		};
	}
	// Thinking is a mode on this wire, not a depth: `disabled` is the only off switch, and the
	// endpoint accepts it only at or below `high`. `resolveThinking` already picked the mode and
	// the companion level, so this is encoding, not judgment.
	const thinking = request.thinking;
	if (thinking.mode === 'off') {
		body.thinking = { type: 'disabled' };
	} else if (thinking.mode === 'level' || thinking.display) {
		// `adaptive` is the current shape; a model that only accepts `enabled` names its own budget.
		body.thinking =
			thinking.shape === 'enabled'
				? { type: 'enabled', budget_tokens: budgetFor(thinking.level) }
				: { type: 'adaptive', ...(thinking.display ? { display: 'summarized' } : {}) };
	}
	if (thinking.level) {
		body.output_config = { effort: thinking.level };
	}
	const extra = options.extraBody;
	if (extra && typeof extra === 'object') {
		Object.assign(body, extra);
	}
	return body;
}

/** One streamed event, before interpretation. */
export interface AnthropicStreamEvent {
	type?: string;
	message?: {
		usage?: {
			input_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_read_input_tokens?: number;
		};
	};
	content_block?: {
		type?: string;
		id?: string;
		name?: string;
	};
	index?: number;
	delta?: {
		type?: string;
		text?: string;
		thinking?: string;
		signature?: string;
		partial_json?: string;
		stop_reason?: string | null;
	};
	usage?: {
		output_tokens?: number;
	};
	error?: { type?: string; message?: string };
}

/**
 * The usage a stream reports, folded into one record. `input_tokens` is the uncached
 * input: cache reads and cache writes are billed apart, and our UsageRecord wants the
 * whole prompt as `input`, a superset of the two cache fields.
 */
export function foldUsage(
	start: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined,
	output: number | undefined,
): UsageRecord | undefined {
	if (!start && output === undefined) {
		return undefined;
	}
	const cached = start?.cache_read_input_tokens;
	const cacheWrite = start?.cache_creation_input_tokens;
	const fresh = start?.input_tokens ?? 0;
	return {
		input: fresh + (cached ?? 0) + (cacheWrite ?? 0),
		output: output ?? 0,
		...(cached !== undefined ? { cached } : {}),
		...(cacheWrite !== undefined ? { cacheWrite } : {}),
	};
}

/** The wire's stop reasons onto the protocol-neutral set. */
export function mapFinish(reason: string | null | undefined, hasToolCalls: boolean): FinishReason {
	switch (reason) {
		case 'max_tokens':
			return 'length';
		case 'tool_use':
			return 'tool_calls';
		case 'refusal':
			return 'content_filter';
		case 'end_turn':
		case 'stop_sequence':
		case 'pause_turn':
			return 'stop';
		default:
			return hasToolCalls ? 'tool_calls' : 'stop';
	}
}
