// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The anthropic-messages protocol: the Messages API over SSE. One implementation serves
 * every vendor that speaks it — Anthropic itself, and proxies that mirror the wire. Tool
 * calls assemble from `tool_use` + `input_json_delta` pieces; usage folds from the two
 * halves the stream carries.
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
import { toToolCall, type AnthropicCallPiece } from './messages';
import { validateToolCall } from '../tool-call';
import {
	ANTHROPIC_MESSAGES_OPTIONS,
	chatBody,
	foldUsage,
	mapFinish,
	type AnthropicStreamEvent,
} from './wire';

export { toAnthropicMessages, toAnthropicTools } from './messages';
export { ANTHROPIC_MESSAGES_OPTIONS, chatBody, foldUsage, mapFinish } from './wire';
export type { AnthropicStreamEvent } from './wire';

export const anthropicMessagesProtocol: ProtocolDefinition = {
	apiVersion: 1,
	id: 'anthropic-messages',
	defaults: {
		chatPath: '/v1/messages',
		modelsPath: '/v1/models',
		headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
		auth: { kind: 'header', name: 'x-api-key' },
		optionsSchema: ANTHROPIC_MESSAGES_OPTIONS,
		// `disabled` is accepted only at or below `high`; the resolver pairs the two.
		thinking: {
			efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
			canDisable: true,
			canDisplay: true,
			offEffort: 'high',
			requiresFacts: true,
		},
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
	const pieces = new Map<number, AnthropicCallPiece>();
	/** One slot per thinking block: its signature, and whether it carried any text. */
	const thinkingSlots = new Map<number, { signature?: string; text: string }>();
	let content = '';
	let reasoning = '';
	let usageStart: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined;
	let outputTokens: number | undefined;
	let stopReason: string | null | undefined;

	const body = chatBody(provider, {
		model: request.model,
		messages: request.messages,
		tools: request.tools,
		options: request.options,
		thinking: request.thinking,
		ctx: request.ctx,
	});
	const response = await transport.send(chatRequest(provider, request.ctx, body));
	if (response.status < 200 || response.status >= 300) {
		const detail = await response.text();
		throw modelHttpError(response.status, trim(detail, 400), {
			retryAfterMs: retryAfterMsOf(response.headers),
			providerRequestId: response.headers['request-id'],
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
			let event: AnthropicStreamEvent;
			try {
				event = JSON.parse(sse.data) as AnthropicStreamEvent;
			} catch {
				continue;
			}
			switch (event.type) {
				case 'message_start':
					usageStart = event.message?.usage;
					break;
				case 'content_block_start': {
					const block = event.content_block;
					if (block?.type === 'tool_use') {
						const index = event.index ?? pieces.size;
						pieces.set(index, { id: block.id ?? `call_${index}`, name: block.name ?? '', arguments: '' });
						emit({
							type: 'tool-call',
							call: { id: block.id ?? `call_${index}`, name: block.name ?? '', arguments: '' },
						});
					} else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
						// A thinking block opens before its text does. With `display: omitted` the text
						// never arrives at all, but the signature still does — and it is what lets the
						// next turn hand the reasoning back instead of paying for it again.
						thinkingSlots.set(event.index ?? thinkingSlots.size, { text: '' });
					}
					break;
				}
				case 'content_block_delta': {
					const delta = event.delta;
					if (delta?.type === 'text_delta' && delta.text) {
						content += delta.text;
						emit({ type: 'text', text: delta.text });
					} else if (delta?.type === 'thinking_delta') {
						// An omitted chain streams empty deltas: they say it thought, not what it thought.
						const slot = thinkingSlots.get(event.index ?? 0) ?? { text: '' };
						if (delta.thinking) {
							slot.text += delta.thinking;
							reasoning += delta.thinking;
							emit({ type: 'reasoning', text: delta.thinking });
						}
						thinkingSlots.set(event.index ?? 0, slot);
					} else if (delta?.type === 'signature_delta') {
						const slot = thinkingSlots.get(event.index ?? 0) ?? { text: '' };
						if (delta.signature) {
							slot.signature = delta.signature;
						}
						thinkingSlots.set(event.index ?? 0, slot);
					} else if (delta?.type === 'input_json_delta') {
						const index = event.index ?? 0;
						const piece = pieces.get(index) ?? { id: `call_${index}`, name: '', arguments: '' };
						piece.arguments += delta.partial_json ?? '';
						pieces.set(index, piece);
						emit({
							type: 'tool-call',
							call: { id: piece.id, name: piece.name, arguments: piece.arguments },
						});
					}
					break;
				}
				case 'message_delta':
					if (event.delta?.stop_reason !== undefined) {
						stopReason = event.delta.stop_reason;
					}
					if (event.usage?.output_tokens !== undefined) {
						outputTokens = event.usage.output_tokens;
					}
					break;
				case 'error':
					throw new ModelError('protocol', event.error?.message ?? 'model stream error', {
						detail: event.error?.type,
					});
				default:
					break;
			}
			if (event.type === 'message_stop') {
				break;
			}
		}
	} catch (error) {
		if (!request.ctx.signal.aborted) {
			throw toTransportError(error);
		}
	}

	if (request.ctx.signal.aborted) {
		emit({ type: 'finish', reason: 'aborted' });
		return {
			message: {
				role: 'assistant',
				content,
				reasoning: reasoning || undefined,
				reasoningSignature: [...thinkingSlots.values()].find((slot) => slot.signature !== undefined)?.signature,
			},
			toolCalls: [],
			finish: 'aborted',
		};
	}

	const calls = [...pieces.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, piece]) => validateToolCall(toToolCall(piece)));
	const usage = foldUsage(usageStart, outputTokens);
	if (usage) {
		emit({ type: 'usage', usage });
	}
	// The earliest thinking block's signature is the one the next request replays.
	const signature = [...thinkingSlots.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, slot]) => slot.signature)
		.find((value) => value !== undefined);
	const message: Message = {
		role: 'assistant',
		content,
		reasoning: reasoning || undefined,
		reasoningSignature: signature,
		toolCalls: calls.length ? calls : undefined,
	};
	const finish = mapFinish(stopReason, calls.length > 0);
	emit({ type: 'finish', reason: finish });
	return { message, toolCalls: calls, usage, finish };
}

/**
 * The models the endpoint offers (`GET modelsPath`). The Messages API publishes the facts we
 * would otherwise hand-copy — window, output cap, effort rungs, thinking types — so they are
 * read here rather than curated. Retired models are skipped: listing one is not offering it.
 */
async function runListModels(
	transport: Transport,
	provider: ResolvedProvider,
	ctx: InvocationContext,
): Promise<ModelInfo[]> {
	const models: ModelInfo[] = [];
	const seen = new Set<string>();
	let lastId = '';
	let request = modelsRequest(provider, ctx);
	// The endpoint pages at 20 by default; ask for the largest page and follow the cursor.
	for (let page = 0; page < 10; page += 1) {
		const url = new URL(request.url);
		url.searchParams.set('limit', '1000');
		if (page > 0 && lastId) {
			url.searchParams.set('after_id', lastId);
		}
		const response = await transport.send({ ...request, url: url.toString() });
		if (response.status < 200 || response.status >= 300) {
			const detail = await response.text();
			throw new ModelError(classifyHttpRefusal(response.status, detail), `model list failed (${response.status}): ${trim(detail, 200)}`, {
				status: response.status,
				detail,
			});
		}
		const body = (await response.json()) as { data?: unknown; has_more?: unknown; last_id?: unknown };
		const rows = Array.isArray(body) ? body : (body.data ?? []);
		for (const row of Array.isArray(rows) ? rows : []) {
			const info = modelOf(row);
			if (!info || seen.has(info.id)) {
				continue;
			}
			seen.add(info.id);
			models.push(info);
		}
		lastId = typeof body.last_id === 'string' && body.last_id ? body.last_id : '';
		if (body.has_more !== true || !lastId) {
			break;
		}
	}
	return models;
}

/** One `ModelInfo` row: the id and label, plus every fact the endpoint chose to publish. */
function modelOf(raw: unknown): ModelInfo | undefined {
	if (!raw || typeof raw !== 'object') {
		return undefined;
	}
	const row = raw as {
		id?: unknown;
		display_name?: unknown;
		name?: unknown;
		lifecycle?: unknown;
		max_input_tokens?: unknown;
		max_tokens?: unknown;
		capabilities?: unknown;
	};
	const id = String(row.id ?? '').trim();
	if (!id || row.lifecycle === 'retired') {
		return undefined;
	}
	const name = String(row.display_name ?? row.name ?? '').trim();
	const contextWindow = typeof row.max_input_tokens === 'number' && row.max_input_tokens > 0 ? row.max_input_tokens : undefined;
	// `max_tokens` is the ceiling of the request parameter, which is the output window.
	const maxOutput = typeof row.max_tokens === 'number' && row.max_tokens > 0 ? row.max_tokens : undefined;
	const thinking = thinkingOf(row.capabilities);
	return {
		id,
		...(name ? { label: name } : {}),
		...(contextWindow ? { contextWindow } : {}),
		...(maxOutput ? { maxOutput } : {}),
		...(thinking ? { thinking } : {}),
	};
}

/** `capabilities.effort` and `capabilities.thinking`, as the facts the resolver wants. */
function thinkingOf(raw: unknown): ThinkingCapability | undefined {
	if (!raw || typeof raw !== 'object') {
		return undefined;
	}
	const capabilities = raw as { effort?: unknown; thinking?: unknown };
	const effort = capabilities.effort && typeof capabilities.effort === 'object' ? (capabilities.effort as Record<string, unknown>) : undefined;
	const efforts = effort
		? Object.entries(effort)
				.filter(([level, support]) => level !== 'supported' && supportedBy(support))
				.map(([level]) => level)
				.sort((left, right) => rankOf(left) - rankOf(right))
		: [];
	const thinking = capabilities.thinking && typeof capabilities.thinking === 'object' ? (capabilities.thinking as Record<string, unknown>) : undefined;
	if (!thinking) {
		return efforts.length ? { supported: true, efforts } : undefined;
	}
	const types = thinking.types && typeof thinking.types === 'object' ? (thinking.types as Record<string, unknown>) : undefined;
	const modes = types
		? {
				adaptive: supportedBy(types.adaptive),
				enabled: supportedBy(types.enabled),
			}
		: undefined;
	const toggle = types ? supportedBy(types.disabled) : undefined;
	return {
		supported: thinking.supported === true,
		...(efforts.length ? { efforts } : {}),
		...(modes ? { modes } : {}),
		...(toggle !== undefined ? { toggle } : {}),
	};
}

function supportedBy(value: unknown): boolean {
	return Boolean(value && typeof value === 'object' && (value as { supported?: unknown }).supported === true);
}

/** Ascending position of a rung in the shared ranking; a word outside it counts as the deepest. */
function rankOf(level: string): number {
	const index = EFFORT_ORDER.indexOf(level);
	return index === -1 ? EFFORT_ORDER.length - 1 : index;
}

function retryAfterMsOf(headers: Record<string, string>): number | undefined {
	const raw = headers['retry-after'];
	if (!raw) {
		return undefined;
	}
	const seconds = Number(raw);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function trim(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
