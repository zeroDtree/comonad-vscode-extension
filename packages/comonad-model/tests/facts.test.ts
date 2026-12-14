// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Fact merging: three sources describe one model, and none of them is complete. A field that is
 * present wins; a field that is absent says nothing. The tests below pin that rule, including the
 * case that motivated it — a gateway that mentions `supported` must not erase the ladder a
 * curated table spelled out.
 */
import * as assert from 'node:assert';
import { factDivergence, mergeFacts, mergeThinking } from '../src/config/facts';
import { anthropicProvider } from '../src/providers/anthropic';
import { anthropicMessagesProtocol } from '../src/protocols/anthropic-messages';
import { ModelRuntime } from '../src/runtime/runtime';
import { makeFakeEntry } from '../src/testing';
import type { SseEvent, Transport, TransportRequest, TransportResponse } from '../src/transport/transport';
import type { InvocationContext } from '../src/types';

/** A transport that answers the model list and refuses anything else. */
class CatalogTransport implements Transport {
	readonly requests: TransportRequest[] = [];

	constructor(private readonly body: unknown) {}

	async send(request: TransportRequest): Promise<TransportResponse> {
		this.requests.push(request);
		return {
			status: 200,
			headers: {},
			text: async () => JSON.stringify(this.body),
			json: async () => this.body,
			sse(): AsyncIterable<SseEvent> {
				throw new Error('no streams in this test');
			},
		};
	}
}

function ctxOf(): InvocationContext {
	return { conversationId: 's1', turnId: 's1:1', requestId: 'r1', signal: AbortSignal.timeout(5_000) };
}

suite('fact merging', () => {
	test('a later layer wins field by field, never whole-object', () => {
		const merged = mergeFacts(
			'm',
			{ contextWindow: 1_000_000, maxOutput: 128_000, label: 'Curated' },
			{ maxOutput: 64_000, label: 'Endpoint' },
		);
		assert.deepStrictEqual(merged, { id: 'm', contextWindow: 1_000_000, maxOutput: 64_000, label: 'Endpoint' });
	});

	test('a model nobody described has no facts at all', () => {
		assert.strictEqual(mergeFacts('m'), undefined);
		assert.strictEqual(mergeFacts('m', undefined, undefined), undefined);
	});

	test('pricing merges per key', () => {
		const merged = mergeFacts('m', { pricing: { inPerM: 3, outPerM: 15 } }, { pricing: { outPerM: 12, cachedInPerM: 0.3 } });
		assert.deepStrictEqual(merged?.pricing, { inPerM: 3, outPerM: 12, cachedInPerM: 0.3 });
	});

	test('thinking merges per field, so a partial endpoint does not erase a ladder', () => {
		const merged = mergeThinking(
			{ supported: true, toggle: true, efforts: ['low', 'high', 'max'], display: true },
			{ supported: true },
		);
		assert.deepStrictEqual(merged, { supported: true, toggle: true, efforts: ['low', 'high', 'max'], display: true });
	});

	test('an explicit `false` is a fact, not a gap', () => {
		const merged = mergeThinking({ supported: true, toggle: true, display: true }, { supported: true, toggle: false, display: false });
		assert.strictEqual(merged?.toggle, false);
		assert.strictEqual(merged?.display, false);
	});

	test('thinking modes merge per flag', () => {
		const merged = mergeThinking(
			{ supported: true, modes: { adaptive: true, enabled: true } },
			{ supported: true, modes: { adaptive: false } },
		);
		assert.deepStrictEqual(merged?.modes, { adaptive: false, enabled: true });
	});

	test('a divergence names the field and says which value won', () => {
		const lines = factDivergence(
			'claude-x',
			{ contextWindow: 200_000, thinking: { supported: true, efforts: ['low', 'high'] } },
			{ contextWindow: 128_000, thinking: { supported: true, efforts: ['low', 'high', 'max'] } },
		);
		assert.deepStrictEqual(lines, [
			'claude-x: contextWindow curated=200000 endpoint=128000; using 128000',
			'claude-x: efforts curated=low/high endpoint=low/high/max; using low/high/max',
		]);
	});

	test('agreement and silence produce no noise', () => {
		assert.deepStrictEqual(factDivergence('m', { contextWindow: 1 }, { contextWindow: 1 }), []);
		assert.deepStrictEqual(factDivergence('m', undefined, { contextWindow: 1 }), []);
		assert.deepStrictEqual(factDivergence('m', { contextWindow: 1 }, undefined), []);
	});

	test('the runtime folds the endpoint over the curated table, not around it', async () => {
		const entry = makeFakeEntry({ id: 'claude', provider: 'anthropic', base: 'https://api.anthropic.com', model: 'claude-haiku-5-5' });
		const transport = new CatalogTransport({
			// The endpoint names the window but says nothing about the ladder.
			data: [
				{ id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', max_input_tokens: 200_000, capabilities: { thinking: { supported: true } } },
			],
		});
		const runtime = new ModelRuntime({ transport, keys: { keyFor: async () => 'k', env: () => undefined }, entries: () => [entry] });
		runtime.registerProtocol(anthropicMessagesProtocol);
		runtime.registerDefinition(anthropicProvider);
		await runtime.listModels('claude', ctxOf());

		const info = runtime.modelInfo(entry, 'claude-haiku-5-5');
		assert.strictEqual(info?.contextWindow, 200_000, 'the endpoint wins where it spoke');
		assert.strictEqual(info?.label, 'Claude Haiku 5.5');
		assert.deepStrictEqual(info?.thinking?.efforts, ['low', 'medium', 'high', 'xhigh', 'max'], 'the curated ladder survives');
		assert.strictEqual(info?.thinking?.display, true);
		assert.deepStrictEqual(info?.pricing, { inPerM: 0.1, cacheWritePerM: 0.125, outPerM: 0.5 }, 'the curated price survives');
	});

	test('a listed model without facts still reports what the curated table knows', () => {
		const entry = makeFakeEntry({ id: 'claude', provider: 'anthropic', base: 'https://api.anthropic.com', model: 'claude-opus-5-5' });
		const runtime = new ModelRuntime({
			transport: new CatalogTransport({ data: [] }),
			keys: { keyFor: async () => 'k', env: () => undefined },
			entries: () => [entry],
		});
		runtime.registerProtocol(anthropicMessagesProtocol);
		runtime.registerDefinition(anthropicProvider);
		// Nothing was fetched at all: the curated table is still the better answer than "unknown".
		assert.strictEqual(runtime.modelInfo(entry, 'claude-opus-5-5')?.contextWindow, 1_000_000);
	});
});
