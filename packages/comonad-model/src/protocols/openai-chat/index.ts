// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The openai-chat protocol: OpenAI-compatible Chat Completions over SSE, with tool-call
 * delta assembly. One implementation serves every vendor that speaks this wire — DeepSeek,
 * OpenCode Go, Google's compatible layer, OpenAI itself — and knows nothing about any
 * of them: quirks are vendor data and hooks.
 */
import type { ProtocolDefinition, ProtocolImpl, ResolvedProvider } from '../../config/schema';
import { EFFORT_ORDER } from '../../config/thinking';
import type { ResolvedThinking } from '../../config/thinking';
import { ModelError, classifyHttpRefusal, modelHttpError, toTransportError } from '../../errors';
import { chatRequest, modelsRequest } from '../../runtime/request';
import type { Transport } from '../../transport/transport';
import type {
	FinishReason,
	InvocationContext,
	Message,
	ModelInfo,
	ProviderStreamEvent,
	ThinkingCapability,
	ToolCall,
	ToolDeclaration,
	UsageRecord,
} from '../../types';
import { ToolSlots } from './messages';
import { OPENAI_CHAT_OPTIONS, chatBody, mapFinish, retryAfterMsOf, usageOf, type OpenAiStreamEvent } from './wire';
import { validateToolCall } from '../tool-call';

export { ToolSlots, toOpenAiMessages } from './messages';
export { OPENAI_CHAT_OPTIONS, chatBody, mapFinish, retryAfterMsOf, usageOf } from './wire';
export type { OpenAiStreamEvent } from './wire';

export const openaiChatProtocol: ProtocolDefinition = {
	apiVersion: 1,
	id: 'openai-chat',
	defaults: {
		chatPath: '/chat/completions',
		modelsPath: '/models',
		headers: { 'content-type': 'application/json' },
		auth: { kind: 'bearer' },
		optionsSchema: OPENAI_CHAT_OPTIONS,
		// The encoding can say every word the ecosystem uses; the model decides which ones it takes.
		thinking: { efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], canDisable: true, canDisplay: true },
	},
	create(transport: Transport, provider: ResolvedProvider): ProtocolImpl {
		return {
			chat: (request, emit) => runChat(transport, provider, request, emit),
			listModels: (ctx) => runListModels(transport, provider, ctx),
		};
	},
};

interface ChatCall {
	model: string;
	messages: Message[];
	tools: ToolDeclaration[];
	options: Record<string, unknown>;
	thinking: ResolvedThinking;
	ctx: InvocationContext;
}

/** One streamed chat: content events as they arrive, the assembled answer at the end. */
async function runChat(
	transport: Transport,
	provider: ResolvedProvider,
	request: ChatCall,
	emit: (event: ProviderStreamEvent) => void,
): Promise<{ message: Message; toolCalls: ToolCall[]; usage?: UsageRecord; finish: FinishReason }> {
	if (!provider.key) {
		const names = provider.keyEnvNames;
		throw new ModelError(
			'auth',
			names.length
				? `no API key — set ${names.join(' or ')} in the environment, or run "Comonad: Configure Model Provider"`
				: 'no API key configured; run "Comonad: Configure Model Provider"',
		);
	}
	const toolCalls = new Map<number, ToolCall>();
	const slots = new ToolSlots();
	let content = '';
	let reasoning = '';
	let usage: UsageRecord | undefined;
	let finishReason: string | undefined;

	const body = chatBody(provider, {
		model: request.model,
		messages: request.messages,
		tools: request.tools,
		options: request.options,
		thinking: request.thinking,
	});
	const response = await transport.send(chatRequest(provider, request.ctx, body));
	if (response.status < 200 || response.status >= 300) {
		const detail = await response.text();
		throw modelHttpError(response.status, trim(detail, 400), {
			retryAfterMs: retryAfterMsOf(response.headers),
			providerRequestId: response.headers['x-request-id'],
		});
	}

	try {
		for await (const sse of response.sse()) {
			if (request.ctx.signal.aborted) {
				break;
			}
			if (!sse.data) {
				continue;
			}
			if (sse.data === '[DONE]') {
				// The terminator is the end of the answer, not a hint to wait for the socket.
				break;
			}
			let event: OpenAiStreamEvent;
			try {
				event = JSON.parse(sse.data) as OpenAiStreamEvent;
			} catch {
				continue;
			}
			const recorded = usageOf(event);
			if (recorded) {
				// Only a reported number (including zero) may reach the accumulator.
				usage = recorded;
				emit({ type: 'usage', usage: recorded });
			}
			if (event.choices?.[0]?.finish_reason) {
				finishReason = event.choices[0].finish_reason;
			}
			const delta = event.choices?.[0]?.delta;
			if (!delta) {
				continue;
			}
			// Vendors disagree on the reasoning field name: `reasoning_content` (DeepSeek and
			// friends), `reasoning` (OpenRouter), or `reasoning_details[].text`. Read all three,
			// first non-empty wins, so thinking is visible instead of silently dropped.
			const reasoningDelta =
				delta.reasoning_content ||
				(typeof delta.reasoning === 'string' ? delta.reasoning : '') ||
				(delta.reasoning_details ?? []).map((detail) => detail.text ?? '').join('');
			const calls = delta.tool_calls ?? [];
			if (calls.length === 0) {
				if (reasoningDelta) {
					reasoning += reasoningDelta;
					emit({ type: 'reasoning', text: reasoningDelta });
				}
				if (delta.content) {
					content += delta.content;
					emit({ type: 'text', text: delta.content });
				}
				continue;
			}
			if (delta.content) {
				content += delta.content;
				emit({ type: 'text', text: delta.content });
			}
			if (reasoningDelta) {
				reasoning += reasoningDelta;
				emit({ type: 'reasoning', text: reasoningDelta });
			}
			for (const [offset, call] of calls.entries()) {
				const slot = slots.resolve({ index: call.index ?? offset, id: call.id });
				const current = toolCalls.get(slot.emitIndex) ?? { id: '', name: '', arguments: '' };
				if (slot.id) {
					current.id = slot.id;
				}
				current.name += call.function?.name ?? '';
				current.arguments += call.function?.arguments ?? '';
				// A thinking model's signature arrives with the call — usually in an earlier chunk than
				// its name — and is kept exactly as it came so the next request can hand it back.
				if (!current.extraContent && call.extra_content) {
					current.extraContent = call.extra_content;
				}
				toolCalls.set(slot.emitIndex, current);
				if (call.function?.name || call.function?.arguments) {
					emit({
						type: 'tool-call',
						call: { id: slot.id || current.id, name: current.name, arguments: current.arguments },
					});
				}
			}
		}
	} catch (error) {
		if (!request.ctx.signal.aborted) {
			throw toTransportError(error);
		}
	}

	if (request.ctx.signal.aborted) {
		// Stop keeps what the reader already saw: the text survives as a partial, tool-call
		// fragments do not.
		emit({ type: 'finish', reason: 'aborted' });
		return {
			message: { role: 'assistant', content, reasoning: reasoning || undefined },
			toolCalls: [],
			finish: 'aborted',
		};
	}

	const calls = [...toolCalls.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, call], index) => validateToolCall({ ...call, id: call.id || `call_${index}` }));
	const message: Message = {
		role: 'assistant',
		content,
		reasoning: reasoning || undefined,
		toolCalls: calls.length ? calls : undefined,
	};
	const finish = mapFinish(finishReason, calls.length > 0);
	emit({ type: 'finish', reason: finish });
	return { message, toolCalls: calls, usage, finish };
}

/**
 * The models the endpoint offers (`GET modelsPath`). Providers disagree on the shape —
 * OpenAI and Gemini wrap the list in `data`, some return a bare array — so both are read.
 * A row's `name` (or `display_name`) is the human label the menu shows; the id stays the
 * stable ref. Duplicate ids keep the first label the endpoint reported.
 */
async function runListModels(
	transport: Transport,
	provider: ResolvedProvider,
	ctx: InvocationContext,
): Promise<ModelInfo[]> {
	const response = await transport.send(modelsRequest(provider, ctx));
	if (response.status < 200 || response.status >= 300) {
		const detail = await response.text();
		throw new ModelError(
			classifyHttpRefusal(response.status, detail),
			`model list failed (${response.status}): ${trim(detail, 200)}`,
			{ status: response.status, detail },
		);
	}
	const body = (await response.json()) as unknown;
	const rows = Array.isArray(body) ? body : ((body as { data?: unknown }).data ?? []);
	const models = new Map<string, ModelInfo>();
	for (const row of Array.isArray(rows) ? rows : []) {
		const id = (typeof row === 'string' ? row : String((row as { id?: unknown })?.id ?? '')).trim();
		if (!id || models.has(id)) {
			continue;
		}
		if (typeof row === 'string') {
			models.set(id, { id });
			continue;
		}
		const record = row as {
			name?: unknown;
			display_name?: unknown;
			api?: unknown;
			recommended_api?: unknown;
			limit?: { context?: unknown; output?: unknown };
			capabilities?: { reasoning?: unknown };
		};
		const name = String(record.name ?? record.display_name ?? '').trim();
		// A gateway publishes one catalog for every wire it serves; `api` names the families
		// (an object keyed by family), `recommended_api` picks one. This is what lets a model
		// select its protocol instead of inheriting the provider's default.
		const families =
			record.api && typeof record.api === 'object' && !Array.isArray(record.api)
				? Object.keys(record.api as Record<string, unknown>)
				: undefined;
		const recommendedFamily = typeof record.recommended_api === 'string' ? record.recommended_api : undefined;
		const contextWindow = typeof record.limit?.context === 'number' ? record.limit.context : undefined;
		const maxOutput = typeof record.limit?.output === 'number' ? record.limit.output : undefined;
		const thinking = thinkingOf(record.capabilities?.reasoning);
		models.set(id, {
			id,
			...(name ? { label: name } : {}),
			...(families?.length ? { families } : {}),
			...(recommendedFamily ? { recommendedFamily } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(maxOutput ? { maxOutput } : {}),
			...(thinking ? { thinking } : {}),
		});
	}
	return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Ascending position of a rung in the shared ranking; a word outside it counts as the deepest. */
function rankOf(level: string): number {
	const index = EFFORT_ORDER.indexOf(level);
	return index === -1 ? EFFORT_ORDER.length - 1 : index;
}

/**
 * The catalog's `capabilities.reasoning`, as data. Words it declares are kept — including ones
 * this build has never seen — because the endpoint's vocabulary is not ours to narrow.
 */
function thinkingOf(raw: unknown): ThinkingCapability | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return undefined;
	}
	const record = raw as {
		supported?: unknown;
		toggle?: unknown;
		effort?: unknown;
		default_effort?: unknown;
		display?: unknown;
		budget?: { max?: unknown };
	};
	const words = Array.isArray(record.effort)
		? [...new Set(record.effort.filter((word): word is string => typeof word === 'string' && word.trim() !== ''))]
		: undefined;
	// `none` in a ladder is the endpoint saying it can be turned off — a mode, not a rung.
	const levels = words
		?.filter((word) => word !== 'none')
		// Ascending by the shared ranking; a word outside it keeps its declared place at the deep end.
		.sort((left, right) => rankOf(left) - rankOf(right));
	const canTurnOff = typeof record.toggle === 'boolean' ? record.toggle : words?.includes('none');
	const defaultEffort = typeof record.default_effort === 'string' && record.default_effort.trim() ? record.default_effort : undefined;
	const budgetMax = typeof record.budget?.max === 'number' && record.budget.max > 0 ? record.budget.max : undefined;
	return {
		supported: record.supported === true,
		...(canTurnOff !== undefined ? { toggle: canTurnOff } : {}),
		...(levels?.length ? { efforts: levels } : {}),
		...(defaultEffort ? { defaultEffort } : {}),
		...(typeof record.display === 'boolean' ? { display: record.display } : {}),
		...(budgetMax ? { budgetMax } : {}),
	};
}

function trim(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
