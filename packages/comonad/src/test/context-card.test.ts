// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { suite, test } from 'node:test';
import { COMONAD_BLOCK, type PromptBlock } from '../lib/blocks';
import {
	CONTEXT_ROWS,
	allocate,
	contextCardOf,
	sanitizeContextSnapshot,
	snapshotOf,
	systemRowsOf,
	type ContextSnapshot,
} from '../lib/context-card';
import type { Message, RuntimeSnapshot, ToolSpec } from '../lib/types';

function block(id: PromptBlock['id'], text: string, placement: 'system' | 'runtime' = 'system'): PromptBlock {
	return { id, name: id, body: text, text, placement };
}

function tool(name: string, origin?: 'mcp'): ToolSpec {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: 'object', properties: {}, additionalProperties: false },
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		...(origin ? { origin } : {}),
		execute: async () => '',
	};
}

const runtime: RuntimeSnapshot[] = [
	{ at: 10, text: 'Runtime state for this turn' },
	{ at: 20, text: 'Runtime state for the next turn' },
];

suite('Context card rows', () => {
	test('the system prompt is grouped by block and the runtime block is not one of its rows', () => {
		const rows = systemRowsOf([
			block(COMONAD_BLOCK.identity, 'identity text'),
			block(COMONAD_BLOCK.tools, 'tool guidance'),
			block(COMONAD_BLOCK.instructions, 'rules'),
			block(COMONAD_BLOCK.skills, 'skills'),
			block(COMONAD_BLOCK.orchestrator, 'orchestration'),
			block(COMONAD_BLOCK.runtime, 'runtime text', 'runtime'),
		]);
		assert.deepStrictEqual(Object.keys(rows).sort(), ['identity', 'instructions', 'orchestration', 'skills', 'tools']);
		assert.ok(rows.runtime === undefined, 'the runtime block travels as a message, not a system row');
		assert.ok((rows.identity ?? 0) > 0 && (rows.instructions ?? 0) > 0);
	});

	test('a request counts the runtime snapshots the history carries, not the stored ones it dropped', () => {
		const messages: Message[] = [
			{ role: 'system', content: 'the system prompt' },
			{ role: 'system', content: 'Conversation summary (compacted): earlier', summarized: true },
			{ role: 'user', content: runtime[0]!.text, at: 10 },
			{ role: 'user', content: 'hello', at: 10 },
			{ role: 'assistant', content: 'hi' },
		];
		const rows = snapshotOf({ systemRows: { identity: 3 }, messages, runtime, tools: [] });
		assert.ok((rows.runtime ?? 0) > 0, 'the inserted snapshot is a Runtime row');
		assert.ok((rows.conversation ?? 0) > 0, 'the summary and the tail are conversation');
		assert.ok(rows.identity === 3, 'the system rows pass through untouched');
	});

	test('MCP tools get their own row', () => {
		const rows = snapshotOf({
			systemRows: {},
			messages: [{ role: 'user', content: 'hi' }],
			runtime: [],
			tools: [tool('read_file'), tool('search', 'mcp'), tool('fetch', 'mcp')],
		});
		assert.ok((rows.toolDefinitions ?? 0) > 0);
		assert.ok((rows.mcpTools ?? 0) > 0, 'the two MCP tools are counted separately');
	});

	test('allocation makes the rows add up to the measured total exactly', () => {
		const snapshot: ContextSnapshot = { identity: 1, instructions: 2, conversation: 7 };
		const allocated = allocate(10, snapshot);
		assert.deepStrictEqual(allocated, { identity: 1, instructions: 2, conversation: 7 });
		for (const used of [0, 1, 2, 7, 99, 100_001]) {
			const rows = allocate(used, { identity: 1, conversation: 2 });
			const sum = CONTEXT_ROWS.reduce((total, row) => total + (rows[row] ?? 0), 0);
			assert.strictEqual(sum, used, `rows sum to ${used}`);
		}
	});

	test('an empty or zero snapshot cannot be allocated', () => {
		assert.deepStrictEqual(allocate(100, undefined), {});
		assert.deepStrictEqual(allocate(100, {}), {});
	});
});

suite('Context card', () => {
	test('a measured card splits the provider count and drops the tilde', () => {
		const card = contextCardOf({
			measured: 119_000,
			snapshot: { identity: 2_000, conversation: 117_000 },
			window: 1_048_576,
			windowSource: 'model',
			sessionDetail: '4.3M tokens · $0.000 · turn 7',
		});
		assert.strictEqual(card.estimated, false);
		assert.strictEqual(card.empty, false);
		assert.strictEqual(card.used, 119_000);
		assert.strictEqual(card.percent, 11);
		assert.deepStrictEqual(
			card.rows.map((row) => [row.id, row.tokens]),
			[
				['identity', 2_000],
				['conversation', 117_000],
			],
		);
		assert.ok(!card.tip.includes('~') && !card.tip.includes('estimate'));
		assert.match(card.note, /provider's count/);
		assert.equal(card.windowNote, 'Window 1M — from the model profile');
	});

	test('an estimated card marks every figure with the tilde and the estimate note', () => {
		const card = contextCardOf({
			snapshot: { identity: 500, conversation: 9_000 },
			window: 262_144,
			windowSource: 'chat',
			sessionDetail: '',
		});
		assert.strictEqual(card.estimated, true);
		assert.strictEqual(card.used, 9_500);
		assert.match(card.tip, /~.*estimate/);
		assert.match(card.percentText, /^~/);
		assert.match(card.note, /local estimates/);
		assert.equal(card.windowNote, 'Window 256K — set for this chat');
	});

	test('a chat with no request is an empty card, not a zero-filled one', () => {
		const card = contextCardOf({ window: 131_072, windowSource: 'fallback', sessionDetail: '' });
		assert.strictEqual(card.empty, true);
		assert.strictEqual(card.used, 0);
		assert.deepStrictEqual(card.rows, []);
		assert.match(card.tip, /No request yet/);
		assert.equal(card.windowNote, 'Window 128K — a fallback, not this model\'s own');
	});

	test('a stored snapshot keeps only known rows with sane counts', () => {
		assert.deepStrictEqual(
			sanitizeContextSnapshot({ identity: 3, bogus: 9, tools: -1, memory: 1.5, skills: 2e9, conversation: 7 }),
			{ identity: 3, conversation: 7 },
		);
		assert.strictEqual(sanitizeContextSnapshot(null), undefined);
		assert.strictEqual(sanitizeContextSnapshot({ bogus: 1 }), undefined);
	});
});
