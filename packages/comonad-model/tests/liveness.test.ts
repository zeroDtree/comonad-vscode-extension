// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Liveness conformance: quiet is not dead. The transport owns connect and idle clocks, the
 * runtime owns progress; a deadline is always a `timeout`, and only the caller's signal is
 * `aborted`. An empty completion is an error, not a successful non-answer.
 */
import * as assert from 'node:assert';
import { ModelError } from '../src/errors';
import { anthropicMessagesProtocol } from '../src/protocols/anthropic-messages';
import { openaiChatProtocol } from '../src/protocols/openai-chat';
import { ModelRuntime } from '../src/runtime/runtime';
import { makeFakeEntry, makeFakeProtocol, makeFakeProvider, type FakeProtocolOptions } from '../src/testing';
import { HttpTransport } from '../src/transport/http';
import { parseSse } from '../src/transport/sse';
import type { ProviderEntry } from '../src/config/schema';
import type { SseEvent, Transport, TransportRequest, TransportResponse } from '../src/transport/transport';
import type { InvocationContext, RuntimeStreamEvent } from '../src/types';

function ctxOf(signal = new AbortController().signal): InvocationContext {
	return { conversationId: 's1', turnId: 's1:1', requestId: 'r1', signal };
}

const streamOf = (lines: string[], close: boolean): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder();
			for (const line of lines) {
				controller.enqueue(encoder.encode(line));
			}
			if (close) {
				controller.close();
			}
		},
	});

/** A transport whose SSE stream never closes after the given lines. */
class HeldOpenTransport implements Transport {
	constructor(private readonly lines: string[]) {}

	async send(_request: TransportRequest): Promise<TransportResponse> {
		const lines = this.lines;
		return {
			status: 200,
			headers: {},
			text: async () => '',
			json: async () => ({}),
			sse(): AsyncIterable<SseEvent> {
				return parseSse(streamOf(lines, false), undefined, 80);
			},
		};
	}
}

function entryOf(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
	return makeFakeEntry({ id: 'opencode-go', provider: 'opencode-go', base: 'https://opencode.ai', model: 'claude-haiku-5-5', keyEnv: 'OPENCODE_API_KEY', ...overrides });
}

suite('liveness clocks', () => {
	test('no response headers within connectMs is timeout(connect), not aborted', async () => {
		const original = globalThis.fetch;
		globalThis.fetch = ((_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
			})) as typeof fetch;
		try {
			await assert.rejects(
				new HttpTransport().send({
					url: 'https://example.test/v1/chat/completions',
					method: 'POST',
					headers: {},
					body: '{}',
					signal: new AbortController().signal,
					ctx: ctxOf(),
					timeouts: { connectMs: 20, idleMs: 50 },
				}),
				(error: unknown) => error instanceof ModelError && error.code === 'timeout' && error.phase === 'connect',
			);
		} finally {
			globalThis.fetch = original;
		}
	});

	test('the caller stopping during connect is aborted, not a timeout', async () => {
		const original = globalThis.fetch;
		globalThis.fetch = ((_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
			})) as typeof fetch;
		const controller = new AbortController();
		try {
			const pending = new HttpTransport().send({
				url: 'https://example.test/v1/chat/completions',
				method: 'POST',
				headers: {},
				body: '{}',
				signal: controller.signal,
				ctx: ctxOf(controller.signal),
				timeouts: { connectMs: 5_000, idleMs: 50 },
			});
			controller.abort();
			await assert.rejects(pending, (error: unknown) => error instanceof ModelError && error.code === 'aborted');
		} finally {
			globalThis.fetch = original;
		}
	});

	test('a body that stops moving is timeout(idle)', async () => {
		const stream = streamOf(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'], false);
		const events: SseEvent[] = [];
		await assert.rejects(
			(async () => {
				for await (const event of parseSse(stream, undefined, 20)) {
					events.push(event);
				}
			})(),
			(error: unknown) => error instanceof ModelError && error.code === 'timeout' && error.phase === 'idle',
		);
		assert.strictEqual(events.length, 1, 'the bytes that arrived before the silence are still delivered');
	});

	test('the caller stopping an open body aborts the fetch, not just the reader', async () => {
		const original = globalThis.fetch;
		const encoder = new TextEncoder();
		let bodySignal: AbortSignal | undefined;
		globalThis.fetch = ((_url: string, init?: RequestInit) => {
			bodySignal = init?.signal ?? undefined;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
					bodySignal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), {
						once: true,
					});
				},
			});
			return Promise.resolve(new Response(stream, { status: 200 }));
		}) as typeof fetch;
		const controller = new AbortController();
		try {
			const response = await new HttpTransport().send({
				url: 'https://example.test/v1/chat/completions',
				method: 'POST',
				headers: {},
				body: '{}',
				signal: controller.signal,
				ctx: ctxOf(controller.signal),
				timeouts: { connectMs: 5_000, idleMs: 5_000 },
			});
			const events: SseEvent[] = [];
			await assert.rejects(async () => {
				for await (const event of response.sse()) {
					events.push(event);
					controller.abort();
				}
			});
			assert.strictEqual(events.length, 1);
			assert.strictEqual(bodySignal?.aborted, true, 'the fetch body was aborted with the caller');
		} finally {
			globalThis.fetch = original;
		}
	});

	test('the resolved wire carries the entry timeouts over the defaults', async () => {
		const runtime = new ModelRuntime({
			transport: new HeldOpenTransport([]),
			keys: { keyFor: async () => 'k', env: () => undefined },
			entries: () => [entryOf({ timeouts: { idleMs: 1_234 } })],
		});
		runtime.registerProtocol(openaiChatProtocol);
		runtime.registerDefinition(makeFakeProvider({ id: 'opencode-go', wires: { 'chat-completions': { protocol: 'openai-chat' } } }));
		const call = await runtime.resolveCall({ providerId: 'opencode-go', model: 'claude-haiku-5-5' });
		assert.strictEqual(call.provider.timeouts.idleMs, 1_234);
		assert.strictEqual(call.provider.timeouts.connectMs, 60_000);
		assert.strictEqual(call.provider.timeouts.progressMs, 180_000);
	});
});

suite('termination events', () => {
	test('[DONE] ends the openai-chat stream without waiting for the socket', async () => {
		const runtime = new ModelRuntime({
			transport: new HeldOpenTransport([
				'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
				'data: [DONE]\n\n',
			]),
			keys: { keyFor: async () => 'k', env: () => undefined },
			entries: () => [entryOf({ timeouts: { idleMs: 80 } })],
		});
		runtime.registerProtocol(openaiChatProtocol);
		runtime.registerDefinition(
			makeFakeProvider({ id: 'opencode-go', wires: { 'chat-completions': { protocol: 'openai-chat' } }, defaultWire: 'chat-completions' }),
		);
		const result = await runtime.stream({
			model: 'opencode-go:claude-haiku-5-5',
			messages: [{ role: 'user', content: 'hi' }],
			tools: [],
			ctx: ctxOf(),
		});
		assert.strictEqual(result.message.content, 'hi');
	});

	test('message_stop ends the anthropic stream without waiting for the socket', async () => {
		const runtime = new ModelRuntime({
			transport: new HeldOpenTransport([
				'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
				'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
				'event: message_stop\ndata: {"type":"message_stop"}\n\n',
			]),
			keys: { keyFor: async () => 'k', env: () => undefined },
			entries: () => [entryOf({ timeouts: { idleMs: 80 } })],
		});
		runtime.registerProtocol(anthropicMessagesProtocol);
		runtime.registerDefinition(
			makeFakeProvider({ id: 'opencode-go', wires: { messages: { protocol: 'anthropic-messages' } }, defaultWire: 'messages' }),
		);
		const result = await runtime.stream({
			model: 'opencode-go:claude-haiku-5-5',
			messages: [{ role: 'user', content: 'hi' }],
			tools: [],
			ctx: ctxOf(),
		});
		assert.strictEqual(result.message.content, 'hi');
	});
});

suite('runtime liveness', () => {
	function fakeRuntime(handler: NonNullable<FakeProtocolOptions['handler']>, timeouts: ProviderEntry['timeouts'] = {}) {
		const fake = makeFakeProtocol({ handler });
		const runtime = new ModelRuntime({
			transport: new HeldOpenTransport([]),
			keys: { keyFor: async () => 'k', env: () => undefined },
			entries: () => [entryOf({ provider: 'fake', timeouts })],
		});
		runtime.registerProtocol(fake.definition);
		runtime.registerDefinition(makeFakeProvider());
		return { runtime, fake };
	}

	test('no provider event within progressMs is timeout(progress)', async () => {
		const { runtime } = fakeRuntime(
			(call) =>
				new Promise((resolve) => {
					call.ctx.signal.addEventListener(
						'abort',
						() => resolve({ message: { role: 'assistant', content: '' }, finish: 'aborted' }),
						{ once: true },
					);
				}),
			{ progressMs: 20 },
		);
		await assert.rejects(
			runtime.stream({
				model: 'opencode-go:claude-haiku-5-5',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [],
				ctx: ctxOf(),
			}),
			(error: unknown) => error instanceof ModelError && error.code === 'timeout' && error.phase === 'progress',
		);
	});

	test('an empty completion is empty_response', async () => {
		const { runtime } = fakeRuntime(async () => ({ message: { role: 'assistant', content: '' }, finish: 'stop' }));
		await assert.rejects(
			runtime.stream({
				model: 'opencode-go:claude-haiku-5-5',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [],
				ctx: ctxOf(),
			}),
			(error: unknown) => error instanceof ModelError && error.code === 'empty_response',
		);
	});

	test('reasoning-only with finish length names the output budget', async () => {
		const { runtime } = fakeRuntime(async () => ({
			message: { role: 'assistant', content: '', reasoning: 'thinking…' },
			usage: { input: 10, output: 4_096 },
			finish: 'length',
		}));
		await assert.rejects(
			runtime.stream({
				model: 'opencode-go:claude-haiku-5-5',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [],
				ctx: ctxOf(),
			}),
			(error: unknown) =>
				error instanceof ModelError && error.code === 'empty_response' && /output budget/.test(error.message),
		);
	});

	test('visible output is never retried after a timeout', async () => {
		let calls = 0;
		const { runtime } = fakeRuntime((_call, emit) => {
			calls += 1;
			emit({ type: 'text', text: 'partial' });
			throw new ModelError('timeout', 'late', { phase: 'idle' });
		});
		const events: RuntimeStreamEvent[] = [];
		await assert.rejects(
			runtime.chat({
				model: 'opencode-go:claude-haiku-5-5',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [],
				ctx: ctxOf(),
				onEvent: (event) => events.push(event),
			}),
			(error: unknown) => error instanceof ModelError && error.code === 'timeout',
		);
		assert.strictEqual(calls, 1);
		assert.ok(events.some((event) => event.type === 'text' && event.text === 'partial'));
	});
});
