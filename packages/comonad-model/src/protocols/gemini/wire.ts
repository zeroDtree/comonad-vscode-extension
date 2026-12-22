// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The gemini wire: `generateContent` bodies and `streamGenerateContent` chunks. Usage
 * reports as `usageMetadata` where cache hits are a slice of the prompt and thinking
 * tokens bill as output; a thinking model's call signature rides on the part itself.
 */
import type { OptionSchema, OptionValues } from '../../config/schema';
import type { ResolvedThinking } from '../../config/thinking';
import type { FinishReason, UsageRecord } from '../../types';
import { toGeminiContents, toGeminiTools, type GeminiPart } from './messages';
import type { Message, ToolDeclaration } from '../../types';

/** What this wire calls its knobs. */
export const GEMINI_OPTIONS: OptionSchema = {
	maxTokens: { type: 'number' },
	temperature: { type: 'number' },
	topP: { type: 'number' },
	reasoningEffort: { type: 'string', enum: ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max'] },
	// Ask the endpoint to include its thought summaries in the stream.
	thinkingDisplay: { type: 'string', enum: ['summarized', 'omitted'] },
	extraBody: { type: 'object' },
};

/** What the wire sends for one resolved thinking mode. */
function thinkingConfig(thinking: ResolvedThinking): Record<string, unknown> | undefined {
	if (thinking.mode === 'provider') {
		return thinking.display ? { includeThoughts: true } : undefined;
	}
	if (thinking.mode === 'off') {
		// The only off switch this wire has: a zero budget.
		return { thinkingBudget: 0 };
	}
	// A budget is the one knob every generation of this wire understands; a level name is not, so
	// the depth is spent as tokens. The numbers are a ladder, not a claim about any one model:
	// the endpoint clamps what it will not spend, and a catalog capability trims what it cannot.
	// A word outside the table is spent at the middle of the ladder rather than refused.
	const BUDGETS: Record<string, number> = { minimal: 1_024, low: 2_048, medium: 8_192, high: 24_576, xhigh: 32_768, max: 65_536 };
	const budget = BUDGETS[thinking.level ?? 'medium'] ?? BUDGETS.medium;
	return { thinkingBudget: budget, ...(thinking.display ? { includeThoughts: true } : {}) };
}

/** The generateContent request body for one chat call. */
export function chatBody(
	request: {
		model: string;
		messages: readonly Message[];
		tools: readonly ToolDeclaration[];
		options: OptionValues;
		thinking: ResolvedThinking;
	},
): Record<string, unknown> {
	const options = request.options;
	const { systemInstruction, contents } = toGeminiContents(request.messages);
	const generationConfig: Record<string, unknown> = {};
	if (typeof options.maxTokens === 'number') {
		generationConfig.maxOutputTokens = options.maxTokens;
	}
	if (typeof options.temperature === 'number') {
		generationConfig.temperature = options.temperature;
	}
	if (typeof options.topP === 'number') {
		generationConfig.topP = options.topP;
	}
	const thinking = thinkingConfig(request.thinking);
	if (thinking) {
		generationConfig.thinkingConfig = thinking;
	}
	const body: Record<string, unknown> = { contents };
	if (systemInstruction) {
		body.systemInstruction = systemInstruction;
	}
	const tools = toGeminiTools(request.tools);
	if (tools.length) {
		body.tools = tools;
	}
	if (Object.keys(generationConfig).length) {
		body.generationConfig = generationConfig;
	}
	const extra = options.extraBody;
	if (extra && typeof extra === 'object') {
		Object.assign(body, extra);
	}
	return body;
}

/** One streamed chunk, before interpretation. */
export interface GeminiStreamEvent {
	candidates?: {
		content?: { parts?: GeminiPart[]; role?: string };
		finishReason?: string | null;
	}[];
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
		thoughtsTokenCount?: number;
		cachedContentTokenCount?: number;
	};
}

/** The usage a chunk reports: cache hits slice the prompt, thinking bills as output. */
export function usageOf(event: GeminiStreamEvent): UsageRecord | undefined {
	const meta = event.usageMetadata;
	if (!meta) {
		return undefined;
	}
	const cached = meta.cachedContentTokenCount;
	return {
		input: meta.promptTokenCount ?? 0,
		output: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
		...(typeof cached === 'number' ? { cached } : {}),
	};
}

/** The wire's finish reasons onto the protocol-neutral set. */
export function mapFinish(reason: string | null | undefined, hasToolCalls: boolean): FinishReason {
	switch (reason) {
		case 'MAX_TOKENS':
			return 'length';
		case 'SAFETY':
		case 'RECITATION':
		case 'BLOCKLIST':
		case 'PROHIBITED_CONTENT':
			return 'content_filter';
		case 'STOP':
		default:
			return hasToolCalls ? 'tool_calls' : 'stop';
	}
}
