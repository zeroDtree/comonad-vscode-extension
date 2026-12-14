// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasActiveWork } from '../lib/runs';
import type { TaskGraph, TaskRun } from '../lib/task-graph';
import type { TurnNote } from '../lib/types';
import { turnsOf } from '../lib/turns';
import type { QuietReply, Session } from '../services/sessions';
import { createTestKernel, type TestKernel } from './harness';

function note(anchor: number): TurnNote {
	return {
		anchor,
		at: anchor,
		version: 1,
		folded: 10,
		covers: anchor,
		before: 100,
		after: 50,
		window: 1_000,
		summary: `fold ${anchor}`,
	};
}

function quiet(id: string, anchor: number): QuietReply {
	return { id, anchor, text: id };
}

/** Three turns, the middle one carrying a tool call and its result. */
function transcript(): Session['transcript'] {
	return [
		{ role: 'user', content: 'one', at: 10 },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] },
		{ role: 'tool', content: 'body one', toolCallId: 'c1' },
		{ role: 'assistant', content: 'a1' },
		{ role: 'user', content: 'two', at: 20 },
		{ role: 'assistant', content: 'a2' },
		{ role: 'user', content: 'three', at: 30 },
		{ role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'read_file', arguments: '{}' }] },
		{ role: 'tool', content: 'body two', toolCallId: 'c2' },
		{ role: 'assistant', content: 'a3' },
	];
}

function build(kernel: TestKernel, id: string): Session {
	const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), id);
	session.transcript = transcript();
	session.turnIndex = 3;
	session.marks = [
		{ turn: 0, entryCount: 0, length: 0, at: 1 },
		{ turn: 1, entryCount: 1, length: 4, at: 2 },
		{ turn: 2, entryCount: 2, length: 6, at: 3 },
	];
	session.notes = [note(4), note(6)];
	session.quietReplies = [quiet('q0', 0), quiet('q4', 4), quiet('q6', 6)];
	session.runtime = [
		{ at: 10, text: 'runtime one' },
		{ at: 20, text: 'runtime two' },
		{ at: 30, text: 'runtime three' },
	];
	session.subagents = { c1: 'child-one', c2: 'child-two' };
	session.modelContext = { summary: 'the first two turns', covers: 6, version: 1, at: 1 };
	session.lastInputTokens = 1_000;
	session.lastEstimateTokens = 1_200;
	session.lastInputModel = session.policy.model;
	session.lastContext = { identity: 100, conversation: 900 };
	session.usage = { inputTokens: 100, outputTokens: 50, requests: 2, cost: 0.01 };
	kernel.ctx.sessions.save(session);
	return session;
}

suite('Chat message deletion', () => {
	test('deleteFrom cuts at the selected prompt and cleans its metadata', async () => {
		const kernel = await createTestKernel();
		try {
			const session = build(kernel, 'delete-from');
			const changes: string[] = [];
			kernel.ctx.on('sessions/changed', (id?: string) => changes.push(id ?? ''));
			const outcome = kernel.ctx.sessions.deleteFrom(session, 1);
			assert.strictEqual(typeof outcome, 'object');
			assert.deepStrictEqual(outcome, { from: 4, messages: 6, turns: 2 });
			assert.deepStrictEqual(changes, ['delete-from'], 'one change notification');

			const stored = kernel.ctx.sessions.require('delete-from');
			assert.deepStrictEqual(
				stored.transcript.map((message) => message.content),
				['one', '', 'body one', 'a1'],
				'the selected turn and every later one are gone; the earlier tool call keeps its result',
			);
			assert.deepStrictEqual(
				turnsOf(stored.transcript).map((turn) => ({ index: turn.index, promptAt: turn.promptAt, at: turn.at })),
				[{ index: 0, promptAt: 0, at: 4 }],
			);
			assert.deepStrictEqual(stored.marks.map((mark) => mark.length), [0], 'marks at or after the cut go');
			assert.deepStrictEqual(stored.notes?.map((entry) => entry.anchor), [4], 'fold markers after the cut go');
			assert.deepStrictEqual(stored.quietReplies?.map((entry) => entry.id), ['q0', 'q4'], 'quiet cards after the cut go');
			assert.deepStrictEqual(stored.runtime?.map((entry) => entry.at), [10], 'runtime snapshots for removed prompts go');
			assert.deepStrictEqual(stored.subagents, { c1: 'child-one' }, 'links to removed tool calls go');
			assert.strictEqual(stored.modelContext, undefined, 'a summary covering the removed turn is dropped');
			assert.strictEqual(stored.lastInputTokens, undefined);
			assert.strictEqual(stored.lastEstimateTokens, undefined);
			assert.strictEqual(stored.lastInputModel, undefined);
			assert.strictEqual(stored.lastContext, undefined);
			assert.strictEqual(stored.turnIndex, 3, 'turnIndex stays a monotonic sequence');
			assert.deepStrictEqual(stored.usage, { inputTokens: 100, outputTokens: 50, requests: 2, cost: 0.01 });
			assert.strictEqual(stored.title, session.title);
		} finally {
			await kernel.dispose();
		}
	});

	test('a summary ending exactly at the cut survives', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'summary-kept');
			session.transcript = transcript();
			session.modelContext = { summary: 'the first turn', covers: 4, version: 1, at: 1 };
			kernel.ctx.sessions.save(session);
			const outcome = kernel.ctx.sessions.deleteFrom(session, 1);
			assert.notStrictEqual(typeof outcome, 'string');
			const stored = kernel.ctx.sessions.require('summary-kept');
			assert.strictEqual(stored.modelContext?.summary, 'the first turn', 'a summary of the kept prefix stays');
			assert.strictEqual(stored.modelContext?.covers, 4);
			assert.deepStrictEqual(stored.marks, []);
		} finally {
			await kernel.dispose();
		}
	});

	test('deleting the first turn empties the chat and drops a legacy zero-cover summary', async () => {
		const kernel = await createTestKernel();
		try {
			const session = build(kernel, 'delete-all');
			session.modelContext = { summary: 'legacy', covers: 0, version: 1, at: 1 };
			kernel.ctx.sessions.save(session);
			const outcome = kernel.ctx.sessions.deleteFrom(session, 0);
			assert.deepStrictEqual(outcome, { from: 0, messages: 10, turns: 3 });
			const stored = kernel.ctx.sessions.require('delete-all');
			assert.deepStrictEqual(stored.transcript, []);
			assert.strictEqual(stored.modelContext, undefined);
			assert.deepStrictEqual(stored.marks, []);
			assert.strictEqual(stored.notes, undefined);
			assert.strictEqual(stored.runtime, undefined);
			assert.strictEqual(stored.subagents, undefined);
			assert.strictEqual(stored.quietReplies?.map((entry) => entry.id).join(','), 'q0', 'a quiet card at the boundary stays');
			assert.strictEqual(stored.turnIndex, 3);
		} finally {
			await kernel.dispose();
		}
	});

	test('deleteFrom refuses a suspended turn, a running agent and live task work', async () => {
		const kernel = await createTestKernel();
		try {
			const suspended = build(kernel, 'refuse-suspended');
			const before = suspended.transcript.length;
			suspended.cursor = { node: 'x', payload: null, step: 0, state: {} };
			const suspendedReason = kernel.ctx.sessions.deleteFrom(suspended, 1);
			assert.match(String(suspendedReason), /suspended/);
			assert.strictEqual(suspended.transcript.length, before);
			suspended.cursor = null;
			kernel.ctx.sessions.save(suspended);

			const graph = build(kernel, 'refuse-graph');
			graph.taskGraph = { nodes: [{ status: 'running' }] } as unknown as TaskGraph;
			assert.match(String(kernel.ctx.sessions.deleteFrom(graph, 1)), /tasks in flight/);
			graph.taskGraph = { nodes: [{ status: 'paused' }] } as unknown as TaskGraph;
			assert.notStrictEqual(typeof kernel.ctx.sessions.deleteFrom(graph, 1), 'string', 'paused work does not block');

			const runs = build(kernel, 'refuse-run');
			runs.runs = { 'run-1': { status: 'queued' } as unknown as TaskRun };
			assert.match(String(kernel.ctx.sessions.deleteFrom(runs, 1)), /tasks in flight/);

			const live = build(kernel, 'refuse-agent');
			const agent = kernel.ctx.agent as unknown as { isRunning(id: string): boolean };
			const original = agent.isRunning;
			agent.isRunning = () => true;
			try {
				assert.match(String(kernel.ctx.sessions.deleteFrom(live, 1)), /turn is running/);
			} finally {
				agent.isRunning = original;
			}

			const invalid = build(kernel, 'refuse-index');
			assert.match(String(kernel.ctx.sessions.deleteFrom(invalid, 99)), /not a prompt/);
			assert.match(String(kernel.ctx.sessions.deleteFrom(invalid, 1.5)), /not a prompt/);
			assert.strictEqual(invalid.transcript.length, 10, 'a refusal changes nothing');
		} finally {
			await kernel.dispose();
		}
	});

	test('hasActiveWork reads graph nodes and durable runs', () => {
		assert.strictEqual(hasActiveWork({}), false);
		assert.strictEqual(hasActiveWork({ taskGraph: { nodes: [{ status: 'running' }] } as unknown as TaskGraph }), true);
		assert.strictEqual(hasActiveWork({ taskGraph: { nodes: [{ status: 'verifying' }] } as unknown as TaskGraph }), true);
		assert.strictEqual(hasActiveWork({ taskGraph: { nodes: [{ status: 'paused' }] } as unknown as TaskGraph }), false);
		assert.strictEqual(hasActiveWork({ runs: { r: { status: 'queued' } as unknown as TaskRun } }), true);
		assert.strictEqual(hasActiveWork({ runs: { r: { status: 'settling' } as unknown as TaskRun } }), true);
		assert.strictEqual(hasActiveWork({ runs: { r: { status: 'completed' } as unknown as TaskRun } }), false);
	});

	test('the title bar and prompt offer one selection mode', () => {
		const root = join(__dirname, '..', '..');
		const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
			contributes: {
				commands: { command: string; icon?: string }[];
				menus: Record<string, { command: string; when?: string }[]>;
			};
		};
		const command = manifest.contributes.commands.find((entry) => entry.command === 'comonad.selectMessages');
		assert.ok(command, 'the command is contributed');
		assert.match(String(command.icon), /^\$\(checklist\)$/);
		for (const menu of ['view/title', 'editor/title']) {
			assert.ok(
				manifest.contributes.menus[menu].some((entry) => entry.command === 'comonad.selectMessages' && String(entry.when).includes('comonad.chat')),
				`${menu} exposes the command on the chat`,
			);
		}

		const panel = readFileSync(join(root, 'src/ui/chat-panel.ts'), 'utf8');
		assert.match(panel, /case 'deleteMessages'/);
		assert.match(panel, /ctx\.sessions\.deleteFrom\(/);
		assert.match(panel, /ctx\.agent\.isRunning\(/);
		assert.match(panel, /showWarningMessage\(/);
		assert.match(panel, /delete-cancelled/);
		assert.match(panel, /delete-done/);
		assert.match(panel, /comonad\.selectMessages/);
		assert.match(panel, /id="delete-bar"/);

		const guest = readFileSync(join(root, 'resources/chat.js'), 'utf8');
		assert.match(guest, /let deleteMode = null/);
		assert.match(guest, /function startDeleteMode/);
		assert.match(guest, /function applyDeleteSelection/);
		assert.match(guest, /delete-confirm/);
		assert.match(guest, /type: 'deleteMessages'/);
		assert.match(guest, /turn-pick/);
		const css = readFileSync(join(root, 'resources/chat.css'), 'utf8');
		assert.match(css, /#delete-bar/);
		assert.match(css, /#messages\.selecting/);
		assert.match(css, /\.turn-pick/);
		assert.match(css, /\.turn\.selected/);
	});
});
