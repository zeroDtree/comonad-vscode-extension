// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { cacheFingerprint, firstCacheChange } from '../lib/cache';
import type { PromptBlock } from '../lib/blocks';
import { objectSchema, type Message } from '../lib/types';

function input() {
	const messages: Message[] = [
		{ role: 'system', content: 'S' },
		{ role: 'user', content: 'one', at: 1 },
	];
	const blocks: PromptBlock[] = [
		{ id: 'comonad', name: 'Identity', text: 'I' },
		{ id: 'comonad-runtime', name: 'Runtime', text: 'R', placement: 'runtime' },
	];
	return { system: 'S', tools: [{ name: 't', description: 'd', parameters: objectSchema({}) }], blocks, messages };
}

suite('Cache fingerprints', () => {
	test('the same request prefix fingerprints the same', () => {
		const base = input();
		assert.deepStrictEqual(
			cacheFingerprint(base),
			cacheFingerprint({ ...base, messages: base.messages.map((message) => ({ ...message })) }),
		);
	});

	test('the first changed system block, tools or message is named', () => {
		const base = cacheFingerprint(input());
		const next = input();
		next.blocks = [
			{ id: 'comonad', name: 'Identity', text: 'I2' },
			{ id: 'comonad-runtime', name: 'Runtime', text: 'R', placement: 'runtime' },
		];
		assert.strictEqual(firstCacheChange(base, cacheFingerprint(next)), 'system block comonad changed');

		const tools = input();
		tools.tools = [{ name: 't', description: 'd2', parameters: objectSchema({}) }];
		assert.strictEqual(firstCacheChange(base, cacheFingerprint(tools)), 'tool definitions changed');

		const message = input();
		message.messages = [
			{ role: 'system', content: 'S' },
			{ role: 'user', content: 'two', at: 2 },
		];
		assert.strictEqual(firstCacheChange(base, cacheFingerprint(message)), 'message 1 (user) changed');
	});

	test('a runtime block change is not a system change', () => {
		const base = input();
		const runtime = input();
		runtime.blocks = [
			{ id: 'comonad', name: 'Identity', text: 'I' },
			{ id: 'comonad-runtime', name: 'Runtime', text: 'R2', placement: 'runtime' },
		];
		assert.strictEqual(firstCacheChange(cacheFingerprint(base), cacheFingerprint(runtime)), 'prefix unchanged (provider/route/TTL miss)');
	});

	test('a pure extension is not a prefix change', () => {
		const base = input();
		const longer = input();
		longer.messages = [...longer.messages, { role: 'assistant', content: 'ok' }];
		assert.strictEqual(firstCacheChange(cacheFingerprint(base), cacheFingerprint(longer)), 'prefix unchanged (+new messages)');
	});

	test('policy metadata does not change the wire tool fingerprint', () => {
		const base = input();
		const metadata = input();
		const tool = {
			name: 't',
			description: 'd',
			parameters: objectSchema({}),
			capability: 'rw',
			needsNetwork: true,
			needsWorkspace: true,
		};
		metadata.tools = [tool];
		assert.strictEqual(
			firstCacheChange(cacheFingerprint(base), cacheFingerprint(metadata)),
			'prefix unchanged (provider/route/TTL miss)',
			'only name, description and parameters reach the provider',
		);
	});
});
