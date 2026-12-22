// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Routing conformance: the wire follows the model, not the vendor. A gateway publishes one
 * catalog for several API families; the family selects the protocol, path, headers and auth.
 */
import * as assert from 'node:assert';
import { ModelError } from '../src/errors';
import { wireKeyFor } from '../src/config/merge';
import { anthropicMessagesProtocol } from '../src/protocols/anthropic-messages';
import { openaiChatProtocol } from '../src/protocols/openai-chat';
import { opencodeGoProvider } from '../src/providers/opencode-go';
import { ModelRuntime } from '../src/runtime/runtime';
import { parseSse } from '../src/transport/sse';
import type { ProviderEntry, ProviderDefinition } from '../src/config/schema';
import type { SseEvent, Transport, TransportRequest, TransportResponse } from '../src/transport/transport';
import type { InvocationContext } from '../src/types';

interface Reply {
	status?: number;
	headers?: Record<string, string>;
	body?: unknown;
	sse?: string[];
}

/** A transport that answers by URL and records every request, so the wire is observable. */
class ScriptedTransport implements Transport {
	readonly requests: TransportRequest[] = [];

	constructor(private readonly reply: (request: TransportRequest) => Reply) {}

	async send(request: TransportRequest): Promise<TransportResponse> {
		this.requests.push(request);
		const answer = this.reply(request);
		const lines = answer.sse ?? [];
		return {
			status: answer.status ?? 200,
			headers: answer.headers ?? {},
			text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? '')),
			json: async () => answer.body,
			sse(): AsyncIterable<SseEvent> {
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						const encoder = new TextEncoder();
						for (const line of lines) {
							controller.enqueue(encoder.encode(line));
						}
						controller.close();
					},
				});
				return parseSse(stream);
			},
		};
	}
}

const CATALOG = {
	object: 'list',
	data: [
		{
			id: 'claude-haiku-5-5',
			name: 'Claude Haiku 5.5',
			api: { messages: { base_url: 'https://opencode.ai/inference/go/anthropic/v1' } },
			recommended_api: 'messages',
			limit: { context: 1_000_000, output: 128_000 },
		},
		{
			id: 'deepseek-v4.1-flash',
			name: 'DeepSeek V4.1 Flash',
			api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
			recommended_api: 'chat-completions',
			limit: { context: 1_000_000, output: 384_000 },
			capabilities: { reasoning: { supported: true, toggle: true, effort: ['max', 'low', 'high'] } },
		},
		{
			id: 'muse-minimal',
			api: { 'chat-completions': {} },
			recommended_api: 'chat-completions',
			capabilities: { reasoning: { supported: true, effort: ['minimal', 'low', 'medium', 'high', 'xhigh'] } },
		},
		{
			id: 'decider',
			api: { 'chat-completions': {} },
			capabilities: { reasoning: { supported: true, effort: ['none', 'high'] } },
		},
		{
			id: 'embed-only',
			api: { embeddings: {} },
		},
	],
};

const ANTHROPIC_SSE = [
	'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
	'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
	'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
	'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

const OPENAI_SSE = [
	'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
	'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
	'data: [DONE]\n\n',
];

function ctxOf(): InvocationContext {
	return {
		conversationId: 'sess-42',
		turnId: 'sess-42:1',
		requestId: 'r1',
		signal: new AbortController().signal,
	};
}

function entryOf(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
	return {
		id: 'opencode-go',
		provider: 'opencode-go',
		base: 'https://opencode.ai',
		model: 'claude-haiku-5-5',
		keyEnv: 'OPENCODE_API_KEY',
		...overrides,
	};
}

function setup(options: { catalog?: unknown; catalogStatus?: number; entry?: ProviderEntry; sse?: string[] } = {}) {
	const transport = new ScriptedTransport((request) =>
		request.method === 'GET'
			? { status: options.catalogStatus, body: options.catalog ?? CATALOG }
			: { sse: options.sse ?? ANTHROPIC_SSE },
	);
	const entry = options.entry ?? entryOf();
	const runtime = new ModelRuntime({
		transport,
		keys: { keyFor: async () => 'sk-test', env: () => undefined },
		entries: () => [entry],
	});
	runtime.registerProtocol(openaiChatProtocol);
	runtime.registerProtocol(anthropicMessagesProtocol);
	runtime.registerDefinition(opencodeGoProvider);
	return { runtime, transport, entry };
}

suite('wire routing', () => {
	test('the catalog family selects the wire, not the provider default', async () => {
		const { runtime } = setup();
		const call = await runtime.resolveCall({ providerId: 'opencode-go', model: 'claude-haiku-5-5' }, ctxOf());
		assert.strictEqual(call.provider.wire, 'messages');
		assert.strictEqual(call.provider.protocolId, 'anthropic-messages');
		assert.strictEqual(call.provider.chatURL, 'https://opencode.ai/inference/go/anthropic/v1/messages');
	});

	test('the messages wire sends the gateway the headers and auth it expects', async () => {
		const { runtime, transport } = setup();
		const result = await runtime.stream({
			model: 'opencode-go:claude-haiku-5-5',
			messages: [{ role: 'user', content: 'hi' }],
			tools: [],
			ctx: ctxOf(),
		});
		assert.strictEqual(result.message.content, 'hi');
		// Request 0 is the catalog fetch (default wire), request 1 is the chat.
		const chat = transport.requests[1]!;
		assert.strictEqual(chat.url, 'https://opencode.ai/inference/go/anthropic/v1/messages');
		assert.strictEqual(chat.headers.authorization, 'Bearer sk-test');
		assert.strictEqual(chat.headers['x-api-key'], undefined, 'the gateway wants the OpenCode key as a bearer');
		assert.strictEqual(chat.headers['x-opencode-session'], 'sess-42');
		assert.strictEqual(chat.headers['anthropic-version'], '2026-10-21');
		assert.strictEqual(transport.requests[0]!.url, 'https://opencode.ai/inference/go/v1/models');
	});

	test('a chat-completions model keeps the OpenAI-compatible wire', async () => {
		const { runtime, transport } = setup({ entry: entryOf({ model: 'deepseek-v4.1-flash' }), sse: OPENAI_SSE });
		await runtime.stream({
			model: 'opencode-go:deepseek-v4.1-flash',
			messages: [{ role: 'user', content: 'hi' }],
			tools: [],
			ctx: ctxOf(),
		});
		const chat = transport.requests[1]!;
		assert.strictEqual(chat.url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
		assert.strictEqual(chat.headers.authorization, 'Bearer sk-test');
	});

	test('entry.wire pins a wire and wins over the catalog', async () => {
		const { runtime } = setup({ entry: entryOf({ model: 'deepseek-v4.1-flash', wire: 'messages' }) });
		const call = await runtime.resolveCall({ providerId: 'opencode-go', model: 'deepseek-v4.1-flash' }, ctxOf());
		assert.strictEqual(call.provider.wire, 'messages');
		assert.strictEqual(call.provider.protocolId, 'anthropic-messages');
	});

	test('an unknown pinned wire is unroutable', async () => {
		const { runtime, entry } = setup({ entry: entryOf({ wire: 'responses' }) });
		assert.strictEqual(runtime.routeOf(entry, { id: 'claude-haiku-5-5', families: ['messages'] }), undefined);
		await assert.rejects(
			runtime.resolveCall({ providerId: 'opencode-go', model: 'claude-haiku-5-5' }, ctxOf()),
			(error: unknown) => error instanceof ModelError && error.code === 'invalid_request',
		);
	});

	test('a family the provider declares no wire for is unroutable and hidden', async () => {
		const { runtime, entry } = setup();
		assert.strictEqual(runtime.routeOf(entry, { id: 'embed-only', families: ['embeddings'] }), undefined);
		await assert.rejects(
			runtime.resolveCall({ providerId: 'opencode-go', model: 'embed-only' }, ctxOf()),
			(error: unknown) =>
				error instanceof ModelError &&
				error.code === 'invalid_request' &&
				/messages|embeddings/.test(error.message),
		);
	});

	test('a model without catalog family facts uses the default wire', async () => {
		const { runtime } = setup({ catalog: { data: [{ id: 'mystery-model' }] } });
		const call = await runtime.resolveCall({ providerId: 'opencode-go', model: 'mystery-model' }, ctxOf());
		assert.strictEqual(call.provider.wire, 'chat-completions');
	});

	// Selection must consider only the families this provider declares. Picking first and
	// validating second hides a model that speaks a family we serve.
	const chatOnly: ProviderDefinition = {
		apiVersion: 1,
		id: 'chat-only',
		wires: { 'chat-completions': { protocol: 'openai-chat' } },
		defaultWire: 'chat-completions',
	};
	const bare = { id: 'x', base: 'https://x' } as ProviderEntry;

	test('a second, served family rescues a model whose first family is not declared', () => {
		const key = wireKeyFor(bare, chatOnly, { id: 'm', families: ['responses', 'chat-completions'] });
		assert.strictEqual(key, 'chat-completions');
	});

	test('a model that lists only undeclared families stays unroutable', () => {
		assert.strictEqual(wireKeyFor(bare, chatOnly, { id: 'm', families: ['responses'] }), undefined);
	});

	test('an undeclared recommended family falls through to a served one', () => {
		const key = wireKeyFor(bare, opencodeGoProvider, {
			id: 'm',
			families: ['generate-content', 'chat-completions'],
			recommendedFamily: 'generate-content',
		});
		assert.strictEqual(key, 'chat-completions');
	});

	test('a failed catalog fetch degrades to the default wire instead of blocking', async () => {
		const { runtime } = setup({ catalogStatus: 500, catalog: { error: 'nope' } });
		const call = await runtime.resolveCall({ providerId: 'opencode-go', model: 'claude-haiku-5-5' }, ctxOf());
		assert.strictEqual(call.provider.wire, 'chat-completions');
	});

	test('the catalog is account-level: listModels always uses the default wire', async () => {
		const { runtime, transport } = setup();
		const models = await runtime.listModels('opencode-go', ctxOf());
		assert.deepStrictEqual(models.map((model) => model.id), ['claude-haiku-5-5', 'decider', 'deepseek-v4.1-flash', 'embed-only', 'muse-minimal']);
		assert.strictEqual(transport.requests[0]!.url, 'https://opencode.ai/inference/go/v1/models');
		const haiku = models.find((model) => model.id === 'claude-haiku-5-5');
		assert.deepStrictEqual(haiku?.families, ['messages']);
		assert.strictEqual(haiku?.recommendedFamily, 'messages');
		assert.strictEqual(haiku?.contextWindow, 1_000_000);
		assert.strictEqual(haiku?.maxOutput, 128_000);
		// The catalog's thinking words survive the read, sorted by the shared ranking.
		const deepseek = models.find((model) => model.id === 'deepseek-v4.1-flash');
		assert.deepStrictEqual(deepseek?.thinking, { supported: true, toggle: true, efforts: ['low', 'high', 'max'] });
		assert.strictEqual(haiku?.thinking, undefined, 'a listing without capabilities adds no facts');
		// A word we never shipped is a rung like any other, and `none` becomes the off switch.
		const muse = models.find((model) => model.id === 'muse-minimal');
		assert.deepStrictEqual(muse?.thinking?.efforts, ['minimal', 'low', 'medium', 'high', 'xhigh']);
		const decider = models.find((model) => model.id === 'decider');
		assert.deepStrictEqual(decider?.thinking?.efforts, ['high']);
		assert.strictEqual(decider?.thinking?.toggle, true, '`none` in the ladder means it can be turned off');
	});

	test('preview follows the cached catalog once it is warm', async () => {
		const { runtime } = setup();
		assert.strictEqual(runtime.previewCall({ providerId: 'opencode-go', model: 'claude-haiku-5-5' }).wireKey, 'chat-completions');
		await runtime.listModels('opencode-go', ctxOf());
		assert.strictEqual(runtime.previewCall({ providerId: 'opencode-go', model: 'claude-haiku-5-5' }).wireKey, 'messages');
	});
});
