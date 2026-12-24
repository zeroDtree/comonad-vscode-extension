// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestKernel, useFakeModel, waitFor, type FakeModel, type TestKernel } from './harness';
import { BUILTIN_ROLES } from '../lib/agents';
import { COMONAD_BLOCK } from '../lib/blocks';
import { clampResumeBudget } from '../lib/budget';
import { STOPPED_BY_USER } from '../lib/runs';
import { reconcileTaskGraph, taskChildrenOf, type TaskBoard } from '../lib/task-graph';
import { fsTools } from '../tools/fs';
import { messageTools } from '../tools/message';
import { orchestrateTools } from '../tools/orchestrate';
import { planTools } from '../tools/plan';
import { shellTools } from '../tools/shell';
import type { Message, ToolCall } from '../lib/types';

const reply = (content: string, toolCalls: ToolCall[] = []) => ({
	message: { role: 'assistant' as const, content, toolCalls },
	toolCalls,
	usage: { input: 1, output: 1 },
});

const graphCall = (tasks: unknown[]): ToolCall => ({
	id: 'plan-1',
	name: 'task_graph',
	arguments: JSON.stringify({ objective: 'ship the change', nodes: tasks }),
});

const delegateCall = (ids: string[]): ToolCall => ({
	id: 'delegate',
	name: 'delegate',
	arguments: JSON.stringify({ tasks: ids }),
});

const resumeCall = (ids: string[], budget: unknown): ToolCall => ({
	id: 'resume',
	name: 'resume',
	arguments: JSON.stringify({ tasks: ids, budget }),
});

const waitCall = (ids: string[], until: 'settled' | 'verified' = 'verified', mode: 'any' | 'all' = 'all'): ToolCall => ({
	id: 'wait',
	name: 'task_wait',
	arguments: JSON.stringify({ tasks: ids, mode, until, timeoutMs: 5000 }),
});

/** The debounce these tests run with: short enough to assert on, real enough to sequence turns. */
const NOTIFY_DELAY = 20;

/**
 * The quiet window a "nothing woke" assertion waits: several debounce periods. That is stricter than
 * the 700ms-vs-500ms gamble it replaces (1.4 periods) and an order of magnitude faster.
 */
const quiet = (kernel: TestKernel, periods = 5): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, kernel.ctx.runs.notificationDelayMs * periods));

function rootStep(request: { messages: Array<{ role: string; toolCalls?: ToolCall[] }> }): ToolCall['name'] | undefined {
	const calls = request.messages.filter((message) => message.role === 'assistant').flatMap((message) => message.toolCalls ?? []);
	return calls[calls.length - 1]?.name;
}

/**
 * One read-only task whose child waits until a user stop aborts it. The model records the wake turn's
 * prompt so a test can read what the Orchestrator was told; the wake itself replies in one sentence.
 */
function stopFixture(target: { started: () => void; wake: (text: string) => void }): FakeModel {
	return {
		name: 'user-stop-notice',
		async chat(request) {
			const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
			const wake = request.messages.filter(
				(message) => message.role === 'user' && message.content.includes('[automated runtime event]'),
			);
			if (wake.length) {
				target.wake(wake[wake.length - 1]!.content);
				return reply('Stopped.');
			}
			if (system.includes('You are the general-purpose subagent of Comonad')) {
				target.started();
				await new Promise<void>((_resolve, reject) => {
					if (request.signal.aborted) {
						reject(new Error('stopped'));
						return;
					}
					request.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
				});
				return reply('never reached');
			}
			const last = rootStep(request);
			if (!last) {
				return reply('', [
					graphCall([
						{
							id: 'a',
							title: 'Waits for a stop',
							role: 'general-purpose',
							objective: 'Wait until the user stops this task, then report it.',
							acceptance: [{ id: 'a1', description: 'the task was stopped', check: 'evidence' }],
						},
					]),
				]);
			}
			if (last === 'task_graph') {
				return reply('', [delegateCall(['a'])]);
			}
			return reply('done');
		},
	};
}

suite('Orchestrator task loop', () => {
	test('a write task plans, delegates, verifies through the pinned reviewer, and accepts', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true } });
		try {
			const workspace = kernel.host.workspace();
			let coderOffered: string[] = [];
			let coderApproval: string | undefined;
			useFakeModel(kernel, {
				name: 'orchestrator',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						coderOffered = (request.tools ?? []).map((tool) => tool.name);
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-1', name: 'write_file', arguments: JSON.stringify({ path: 'made.txt', content: 'made\n' }) }]);
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: 'wrote made.txt',
								evidence: [{ kind: 'file', path: 'made.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(
							JSON.stringify({
								verdict: 'pass',
								summary: 'made.txt exists and matches the criterion',
								evidence: [{ kind: 'file', path: 'made.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'code',
									title: 'Write made.txt',
									role: 'coder',
									objective: 'Create made.txt containing made.',
									writes: ['made.txt'],
									acceptance: [{ id: 'a1', description: 'made.txt contains made', check: 'review', files: ['made.txt'] }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['code'])]);
					}
					if (last === 'delegate') {
						return reply('', [waitCall(['code'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			const starts: Array<{ callId?: string; id: string; name: string }> = [];
			kernel.ctx.on('agent/subagent-start', (_ref, info) => starts.push(info));
			const estimates: string[] = [];
			kernel.ctx.on('agent/estimate', (ref) => estimates.push(ref.sessionId));

			await kernel.ctx.agent.runTurn({ text: 'make made.txt', surface: 'test' });

			assert.strictEqual(readFileSync(join(workspace, 'made.txt'), 'utf8'), 'made\n');
			const parent = kernel.ctx.sessions.active()!;
			assert.deepStrictEqual(estimates, [parent.id], 'a child request never paints the parent status line');
			const graph = parent.taskGraph!;
			assert.ok(graph, 'the task graph is persisted');
			const node = graph.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			assert.strictEqual(node.attempts, 1);
			assert.strictEqual(node.verification?.checks[0]?.met, true);
			assert.strictEqual(node.verification?.checks[0]?.by, 'reviewer');

			const childId = parent.subagents?.delegate;
			assert.ok(childId, 'a single delegated task links its child to the tool card');
			const child = kernel.ctx.sessions.require(childId);
			assert.strictEqual(child.subagent, 'coder');
			assert.strictEqual(child.parentId, parent.id);
			assert.strictEqual(child.subagentDone, true);
			coderApproval = child.policy.approval;
			assert.strictEqual(coderApproval, 'universal_accept', 'the child inherits the parent approval');
			assert.ok(!coderOffered.includes('delegate'), `delegate is not offered to a child: ${coderOffered.join(', ')}`);
			assert.ok(!coderOffered.includes('task_graph'));
			assert.ok(!coderOffered.includes('task_status'));
			assert.ok(!coderOffered.includes('agent'));

			const verifierId = node.verificationSessionIds?.[0];
			assert.ok(verifierId, 'the reviewer has a hidden session');
			assert.strictEqual(kernel.ctx.sessions.require(verifierId).subagent, 'reviewer');
			assert.deepStrictEqual(
				taskChildrenOf(node, (id) => kernel.ctx.sessions.get(id)),
				[
					{ id: childId, role: 'coder', done: true },
					{ id: verifierId, role: 'reviewer', done: true },
				],
				'the overlay lists the worker and its verifier',
			);
			assert.deepStrictEqual(
				starts.map((start) => start.name),
				['coder', 'reviewer'],
			);
			assert.strictEqual(starts[0]?.callId, 'delegate');

			const pending = await kernel.ctx.checkpoints.pending(workspace, parent.id);
			assert.ok(pending.files.some((file) => file.path === 'made.txt'), 'the child write lands in the parent journal');
		} finally {
			await kernel.dispose();
		}
	});

	test('a tool-budget pause keeps the child transcript and resume finishes the task', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true } });
		try {
			const workspace = kernel.host.workspace();
			let childCalls = 0;
			const childSystems: string[] = [];
			useFakeModel(kernel, {
				name: 'budget-orchestrator',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						childCalls += 1;
						childSystems.push(system);
						const last = request.messages[request.messages.length - 1];
						if (last?.role === 'tool') {
							return reply(
								JSON.stringify({
									status: 'ok',
									summary: 'wrote a.txt',
									evidence: [{ kind: 'file', path: 'a.txt' }],
									acceptance: [{ id: 'a1', met: true }],
								}),
							);
						}
						return reply('', [
							{ id: 'write-a', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'a\n' }) },
							{ id: 'write-b', name: 'write_file', arguments: JSON.stringify({ path: 'b.txt', content: 'b\n' }) },
						]);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(
							JSON.stringify({
								verdict: 'pass',
								summary: 'a.txt exists',
								evidence: [{ kind: 'file', path: 'a.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'code',
									title: 'Write a.txt',
									role: 'coder',
									objective: 'Create a.txt.',
									writes: ['a.txt'],
									budget: { tools: 1 },
									acceptance: [{ id: 'a1', description: 'a.txt contains a', check: 'review', files: ['a.txt'] }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['code'])]);
					}
					if (last === 'delegate') {
						return reply('', [waitCall(['code'])]);
					}
					if (last === 'task_wait') {
						const paused = request.messages.find(
							(message) => message.role === 'tool' && (message.content ?? '').includes('budget_exhausted'),
						);
						assert.ok(paused, 'the wait result reports the pause');
						return reply('', [resumeCall(['code'], { turns: 4, tools: 4 })]);
					}
					if (last === 'resume') {
						return reply('', [waitCall(['code'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'make a.txt', surface: 'test' });

			const parent = kernel.ctx.sessions.active()!;
			const node = parent.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			assert.strictEqual(node.attempts, 1);
			assert.strictEqual(node.resumes, 1);
			assert.ok(
				parent.inbox?.some((item) => item.kind === 'paused' && item.resumable === true),
				'the pause produced a resumable inbox notice',
			);
			assert.ok(node.subagentSessionId, 'the child session survives the pause');
			assert.strictEqual(childCalls, 2, 'the resumed child asks the model again in the same session');
			assert.strictEqual(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'a\n');
			assert.ok(!existsSync(join(workspace, 'b.txt')), 'the second call was denied by the tool budget');

			const child = kernel.ctx.sessions.require(node.subagentSessionId!);
			assert.strictEqual(child.subagentDone, true);
			assert.ok(
				child.transcript.some((message) => message.role === 'tool' && (message.content ?? '').includes('tool budget')),
				'the paused transcript carries a synthetic result for the denied call',
			);
			const resumed = parent.transcript.find((message) => message.role === 'tool' && message.toolCallId === 'resume');
			assert.ok(resumed, 'the root saw the resume result');
			assert.match(resumed.content ?? '', /Resume budgets raised/);
			assert.match(resumed.content ?? '', /turns 4 -> 16/);
			assert.match(childSystems[1] ?? '', /16 turns, 4 tools/, 'the resumed segment gets the raised turn limit');
		} finally {
			await kernel.dispose();
		}
	});

	test('inherit mode gives the child the parent limits, not its role or default budget', async () => {
		const kernel = await createTestKernel({
			config: {
				budget: { turns: 40, tools: 50, tokens: 0, milliseconds: 0 },
				subagentBudget: { turns: 1, tools: 1, tokens: 0, milliseconds: 0 },
				subagentBudgetMode: 'inherit',
			},
		});
		try {
			let childSystem = '';
			useFakeModel(kernel, {
				name: 'inherit-budget',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the explorer subagent of Comonad')) {
						childSystem = system;
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: 'mapped the entry points',
								evidence: [{ kind: 'note', text: 'entry points found' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'look',
									title: 'Map the entry points',
									role: 'explorer',
									objective: 'List the entry points.',
									acceptance: [{ id: 'a1', description: 'Entry points listed', check: 'evidence' }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['look'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'map it', surface: 'test' });
			assert.match(childSystem, /Native run budget: 40 turns, 50 tools\./, 'the child copies the root limits');
			assert.doesNotMatch(childSystem, /Native run budget: 1 turns, 1 tools\./, 'the child default is ignored');
			assert.doesNotMatch(childSystem, /Native run budget: 6 turns, 25 tools\./, 'the role default is ignored under inherit');
			assert.strictEqual(kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status, 'accepted');
		} finally {
			await kernel.dispose();
		}
	});

	test('a worker report longer than the storage bound is still accepted', async () => {
		const kernel = await createTestKernel();
		try {
			const report = JSON.stringify({
				status: 'ok',
				summary: 'mapped everything',
				evidence: [{ kind: 'note', text: 'entry points found' }],
				acceptance: [{ id: 'a1', met: true }],
				padding: 'x'.repeat(20_200),
			});
			assert.ok(report.length > 20_000, 'the fixture must exceed MAX_REPORT');
			useFakeModel(kernel, {
				name: 'long-report',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the explorer subagent of Comonad')) {
						return reply(report);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'look',
									title: 'Map the entry points',
									role: 'explorer',
									objective: 'List the entry points.',
									acceptance: [{ id: 'a1', description: 'Entry points listed', check: 'evidence' }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['look'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'map it', surface: 'test' });
			const session = kernel.ctx.sessions.active()!;
			const node = session.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted', 'a longer report must not be read as invalid output');
			assert.strictEqual(node.result?.summary, 'mapped everything');
			const run = Object.values(session.runs ?? {}).find((entry) => entry.nodeId === 'look');
			assert.strictEqual(run?.outcome?.report.length, 20_000, 'storage still bounds the report');
			assert.strictEqual(run?.outcome?.reportLength, report.length);
			assert.strictEqual(run?.outcome?.truncated, true);
		} finally {
			await kernel.dispose();
		}
	});

	test('parallel write tasks run together and coordinate through the mailbox', async () => {
		const kernel = await createTestKernel({ config: { checkpoints: true } });
		try {
			const workspace = kernel.host.workspace();
			const messages: string[] = [];
			useFakeModel(kernel, {
				name: 'parallel',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
						const task = prompt.includes('# Task a') ? 'a' : prompt.includes('# Task b') ? 'b' : '';
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [
								{ id: `message-${task}`, name: 'message', arguments: JSON.stringify({ action: 'send', to: 'all', text: `writing ${task}.txt` }) },
								{ id: `write-${task}`, name: 'write_file', arguments: JSON.stringify({ path: `${task}.txt`, content: `${task}\n` }) },
							]);
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: `wrote ${task}.txt`,
								evidence: [{ kind: 'file', path: `${task}.txt` }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(
							JSON.stringify({
								verdict: 'pass',
								summary: 'the file exists',
								evidence: [{ kind: 'note', text: 'checked' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'a',
									title: 'Write a.txt',
									role: 'coder',
									objective: 'Create a.txt.',
									writes: ['a.txt'],
									acceptance: [{ id: 'a1', description: 'a.txt exists', check: 'review' }],
								},
								{
									id: 'b',
									title: 'Write b.txt',
									role: 'coder',
									objective: 'Create b.txt.',
									writes: ['b.txt'],
									acceptance: [{ id: 'a1', description: 'b.txt exists', check: 'review' }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['a', 'b'])]);
					}
					if (last === 'delegate') {
						return reply('', [waitCall(['a', 'b'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(messageTools);
			await kernel.ctx.plugin(orchestrateTools);

			await kernel.ctx.agent.runTurn({ text: 'make both files', surface: 'test' });

			assert.strictEqual(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'a\n');
			assert.strictEqual(readFileSync(join(workspace, 'b.txt'), 'utf8'), 'b\n');
			const parent = kernel.ctx.sessions.active()!;
			const graph = parent.taskGraph!;
			assert.deepStrictEqual(
				graph.nodes.map((node) => [node.id, node.status]),
				[
					['a', 'accepted'],
					['b', 'accepted'],
				],
			);
			for (const node of graph.nodes) {
				assert.ok(node.subagentSessionId, `${node.id} has a child session`);
				assert.deepStrictEqual(node.verification?.checks.map((check) => check.by), ['reviewer']);
			}
			const mailbox = kernel.ctx.mailbox.recent(parent.id);
			assert.deepStrictEqual(
				mailbox.map((record) => record.text).sort(),
				['writing a.txt', 'writing b.txt'],
			);
			assert.deepStrictEqual(
				mailbox.map((record) => record.from.task).sort(),
				['a', 'b'],
			);
			messages.push(...mailbox.map((record) => record.text));
			assert.strictEqual(messages.length, 2);
		} finally {
			await kernel.dispose();
		}
	});

	test('auto mode starts ready nodes without a delegate and task_wait waits for acceptance', async () => {
		const kernel = await createTestKernel({ config: { orchestrationMode: 'auto', subagentConcurrency: 2 } });
		try {
			const workspace = kernel.host.workspace();
			useFakeModel(kernel, {
				name: 'auto-orchestrator',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-auto', name: 'write_file', arguments: JSON.stringify({ path: 'auto.txt', content: 'auto\n' }) }]);
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: 'wrote auto.txt',
								evidence: [{ kind: 'file', path: 'auto.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(
							JSON.stringify({
								verdict: 'pass',
								summary: 'auto.txt exists',
								evidence: [{ kind: 'file', path: 'auto.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-auto',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'auto',
									mode: 'auto',
									nodes: [
										{
											id: 'auto',
											title: 'Write auto.txt',
											role: 'coder',
											objective: 'Create auto.txt.',
											writes: ['auto.txt'],
											acceptance: [{ id: 'a1', description: 'auto.txt exists', check: 'review' }],
										},
									],
								}),
							},
						]);
					}
					if (last === 'task_graph') {
						return reply('', [
							{
								id: 'wait-auto',
								name: 'task_wait',
								arguments: JSON.stringify({ tasks: ['auto'], mode: 'all', until: 'verified', timeoutMs: 5000 }),
							},
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'auto run', surface: 'test' });
			assert.strictEqual(readFileSync(join(workspace, 'auto.txt'), 'utf8'), 'auto\n');
			assert.strictEqual(kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status, 'accepted');
		} finally {
			await kernel.dispose();
		}
	});

	test('auto mode starts a dependent node only after its dependency is accepted', async () => {
		const kernel = await createTestKernel({ config: { orchestrationMode: 'auto' } });
		try {
			const workspace = kernel.host.workspace();
			const order: string[] = [];
			useFakeModel(kernel, {
				name: 'auto-dependent',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
						const task = prompt.includes('# Task a') ? 'a' : 'b';
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							order.push(task);
							return reply('', [{ id: `write-${task}`, name: 'write_file', arguments: JSON.stringify({ path: `${task}.txt`, content: `${task}\n` }) }]);
						}
						return reply(JSON.stringify({ status: 'ok', summary: `${task}`, evidence: [{ kind: 'file', path: `${task}.txt` }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-dependent',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'dependent',
									mode: 'auto',
									nodes: [
										{ id: 'a', title: 'A', role: 'coder', objective: 'Create a.txt.', writes: ['a.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
										{ id: 'b', title: 'B', role: 'coder', objective: 'Create b.txt.', writes: ['b.txt'], dependsOn: ['a'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
									],
								}),
							},
						]);
					}
					if (last === 'task_graph') {
						return reply('', [{ id: 'wait-b', name: 'task_wait', arguments: JSON.stringify({ tasks: ['b'], mode: 'all', until: 'verified', timeoutMs: 5000 }) }]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'dependent auto', surface: 'test' });
			assert.deepStrictEqual(order, ['a', 'b']);
			assert.deepStrictEqual(
				kernel.ctx.sessions.active()!.taskGraph!.nodes.map((node) => node.status),
				['accepted', 'accepted'],
			);
			assert.strictEqual(readFileSync(join(workspace, 'b.txt'), 'utf8'), 'b\n');
		} finally {
			await kernel.dispose();
		}
	});

	test('delegate returns before the child finishes and the child outlives the turn', async () => {
		const kernel = await createTestKernel();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const workspace = kernel.host.workspace();
			let childStarted = false;
			useFakeModel(kernel, {
				name: 'detach-orchestrator',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						childStarted = true;
						await gate;
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-detach', name: 'write_file', arguments: JSON.stringify({ path: 'detach.txt', content: 'detach\n' }) }]);
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: 'wrote detach.txt',
								evidence: [{ kind: 'file', path: 'detach.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(
							JSON.stringify({
								verdict: 'pass',
								summary: 'detach.txt exists',
								evidence: [{ kind: 'file', path: 'detach.txt' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [graphCall([{ id: 'detach', title: 'Write detach.txt', role: 'coder', objective: 'Create detach.txt.', writes: ['detach.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] }])]);
					}
					if (last === 'task_graph') {
						return reply('', [
							{
								id: 'delegate-detach',
								name: 'delegate',
								arguments: JSON.stringify({ tasks: ['detach'] }),
							},
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			const turn = kernel.ctx.agent.runTurn({ text: 'detach run', surface: 'test' });
			await turn;
			assert.ok(childStarted, 'the child was started');
			assert.strictEqual(existsSync(join(workspace, 'detach.txt')), false, 'the turn returned before the child wrote');
			release();
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline && kernel.ctx.sessions.active()!.taskGraph?.nodes[0]?.status !== 'accepted') {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			assert.strictEqual(kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status, 'accepted');
		} finally {
			release();
			await kernel.dispose();
		}
	});

	test('the concurrency setting queues extra background work and runs it in order', async () => {
		const kernel = await createTestKernel({ config: { subagentConcurrency: 1 } });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const workspace = kernel.host.workspace();
			useFakeModel(kernel, {
				name: 'concurrency',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
						const task = prompt.includes('# Task a') ? 'a' : 'b';
						await gate;
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: `write-${task}`, name: 'write_file', arguments: JSON.stringify({ path: `${task}.txt`, content: `${task}\n` }) }]);
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: `wrote ${task}.txt`,
								evidence: [{ kind: 'file', path: `${task}.txt` }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [graphCall([
							{ id: 'a', title: 'A', role: 'coder', objective: 'Create a.txt.', writes: ['a.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
							{ id: 'b', title: 'B', role: 'coder', objective: 'Create b.txt.', writes: ['b.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
						])]);
					}
					if (last === 'task_graph') {
						return reply('', [{ id: 'delegate-many', name: 'delegate', arguments: JSON.stringify({ tasks: ['a', 'b'] }) }]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'queue them', surface: 'test' });
			const statuses = kernel.ctx.sessions.active()!.taskGraph!.nodes.map((node) => node.status).sort();
			assert.deepStrictEqual(statuses, ['queued', 'running']);
			release();
			const deadline = Date.now() + 2000;
			const accepted = (): boolean =>
				(kernel.ctx.sessions.active()!.taskGraph?.nodes ?? []).every((node) => node.status === 'accepted');
			while (Date.now() < deadline && !accepted()) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			assert.deepStrictEqual(
				kernel.ctx.sessions.active()!.taskGraph!.nodes.map((node) => node.status),
				['accepted', 'accepted'],
			);
			assert.strictEqual(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'a\n');
			assert.strictEqual(readFileSync(join(workspace, 'b.txt'), 'utf8'), 'b\n');
		} finally {
			release();
			await kernel.dispose();
		}
	});

	test('task_cancel stops one run without aborting its sibling', async () => {
		const kernel = await createTestKernel({ config: { subagentConcurrency: 2 } });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			useFakeModel(kernel, {
				name: 'cancel-one',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
						const task = prompt.includes('# Task a') ? 'a' : 'b';
						if (task === 'a') {
							await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
						} else {
							await gate;
						}
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: `write-${task}`, name: 'write_file', arguments: JSON.stringify({ path: `${task}.txt`, content: `${task}\n` }) }]);
						}
						return reply(JSON.stringify({ status: 'ok', summary: `${task}`, evidence: [{ kind: 'file', path: `${task}.txt` }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [graphCall([
							{ id: 'a', title: 'A', role: 'coder', objective: 'Create a.txt.', writes: ['a.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
							{ id: 'b', title: 'B', role: 'coder', objective: 'Create b.txt.', writes: ['b.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
						])]);
					}
					if (last === 'task_graph') {
						return reply('', [{ id: 'delegate-cancel', name: 'delegate', arguments: JSON.stringify({ tasks: ['a', 'b'] }) }]);
					}
					if (last === 'delegate') {
						return reply('', [{ id: 'cancel-a', name: 'task_cancel', arguments: JSON.stringify({ tasks: ['a'], reason: 'no longer needed' }) }]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'cancel one', surface: 'test' });
			const statusOf = (id: string): string | undefined =>
				kernel.ctx.sessions.active()!.taskGraph?.nodes.find((node) => node.id === id)?.status;
			assert.strictEqual(statusOf('a'), 'cancelled');
			release();
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline && statusOf('b') !== 'accepted') {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			assert.strictEqual(statusOf('b'), 'accepted');
			assert.strictEqual(statusOf('a'), 'cancelled');
		} finally {
			release();
			await kernel.dispose();
		}
	});

	test('a user stop interrupts a live worker and resume finishes it in the same child session', async () => {
		// Notifications off: this test is about the interrupt and the notice, not the wake turn.
		const kernel = await createTestKernel({ config: { subagentConcurrency: 2, backgroundNotifications: false } });
		let startedA!: () => void;
		const aStarted = new Promise<void>((resolve) => {
			startedA = resolve;
		});
		let aCalls = 0;
		try {
			useFakeModel(kernel, {
				name: 'user-stop',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
						const task = prompt.includes('# Task a') ? 'a' : 'b';
						if (task === 'a') {
							aCalls += 1;
							if (aCalls === 1) {
								startedA();
								// The user's Stop aborts the model request; the fake model settles it like a provider.
								await new Promise<void>((_resolve, reject) => {
									if (request.signal.aborted) {
										reject(new Error('stopped'));
										return;
									}
									request.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
								});
							}
						}
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [
								{ id: `write-${task}`, name: 'write_file', arguments: JSON.stringify({ path: `${task}.txt`, content: `${task}\n` }) },
							]);
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: `${task} written`,
								evidence: [{ kind: 'file', path: `${task}.txt` }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{ id: 'a', title: 'A', role: 'coder', objective: 'Create a.txt.', writes: ['a.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
								{ id: 'b', title: 'B', role: 'coder', objective: 'Create b.txt.', writes: ['b.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['a', 'b'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'stop one', surface: 'test' });

			await aStarted;
			const rootId = kernel.ctx.sessions.active()!.id;
			const childId = kernel.ctx.sessions.require(rootId).taskGraph!.nodes.find((node) => node.id === 'a')!.subagentSessionId;
			assert.ok(childId, 'the worker session is attached while the task runs');

			// An empty list means no task; only `undefined` means every live one.
			assert.deepStrictEqual(await kernel.ctx.runs.stop(rootId, []), []);
			assert.strictEqual(
				kernel.ctx.sessions.get(rootId)?.taskGraph?.nodes.find((node) => node.id === 'a')?.status,
				'running',
				'an empty stop list changes nothing',
			);

			const stopped = await kernel.ctx.runs.stop(rootId, ['a']);
			assert.strictEqual(stopped.length, 1);

			const afterStop = kernel.ctx.sessions.require(rootId);
			const nodeA = afterStop.taskGraph!.nodes.find((node) => node.id === 'a')!;
			assert.strictEqual(nodeA.status, 'interrupted');
			assert.strictEqual(nodeA.interrupted?.phase, 'worker');
			assert.strictEqual(nodeA.interrupted?.reason, STOPPED_BY_USER);
			const runsA = Object.values(afterStop.runs ?? {})
				.filter((run) => run.nodeId === 'a')
				.sort((left, right) => left.createdAt - right.createdAt);
			assert.strictEqual(runsA.at(-1)?.status, 'interrupted');
			// The abort unwinds the child turn asynchronously; the state is already durable.
			const childDeadline = Date.now() + 3000;
			while (Date.now() < childDeadline && !kernel.ctx.sessions.get(childId)?.subagentDone) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			const child = kernel.ctx.sessions.require(childId);
			assert.strictEqual(child.subagentDone, true, 'the child transcript is settled, not discarded');
			assert.ok(child.transcript.length > 0);
			const stopNotice = afterStop.inbox?.find((item) => item.nodeId === 'a' && item.kind === 'interrupted');
			assert.ok(stopNotice, 'a user stop leaves a task notice');
			assert.strictEqual(stopNotice.userStopped, true, 'the notice says who stopped it');
			assert.strictEqual(stopNotice.resumable, true, 'the notice offers the resume it still has');
			assert.strictEqual(stopNotice.readAt, undefined, 'with notifications off it waits for the next user turn');

			// The sibling keeps its own lifecycle: a user stop is never a batch-wide abort.
			const statusOf = (id: string): string | undefined =>
				kernel.ctx.sessions.get(rootId)?.taskGraph?.nodes.find((node) => node.id === id)?.status;
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline && statusOf('b') !== 'accepted') {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			assert.strictEqual(statusOf('b'), 'accepted');
			assert.strictEqual(statusOf('a'), 'interrupted');

			// Resume continues the same child session; stopping is not an attempt.
			await kernel.ctx.runs.resumeTask(rootId, 'a');
			const resumedBy = Date.now() + 3000;
			while (Date.now() < resumedBy && statusOf('a') !== 'accepted') {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			assert.strictEqual(statusOf('a'), 'accepted');
			const nodeAfter = kernel.ctx.sessions.require(rootId).taskGraph!.nodes.find((node) => node.id === 'a')!;
			assert.strictEqual(nodeAfter.attempts, 1, 'a stop and its resume spend no attempt');
			assert.strictEqual(nodeAfter.resumes, 1);
			assert.strictEqual(nodeAfter.subagentSessionId, childId, 'the resume continues the child it stopped');
			// The aborted turn never saw a reply, so the resumed segment asks for the write and then
			// for the report: three requests in total, all in the same child session.
			assert.strictEqual(aCalls, 3);
			assert.strictEqual(readFileSync(join(kernel.host.workspace(), 'a.txt'), 'utf8'), 'a\n');
		} finally {
			await kernel.dispose();
		}
	});

	test('stop without a list interrupts every live task', async () => {
		// Notifications off: the engine's stop-all is what is under test here.
		const kernel = await createTestKernel({ config: { subagentConcurrency: 2, backgroundNotifications: false } });
		let started = 0;
		let both!: () => void;
		const startedBoth = new Promise<void>((resolve) => {
			both = resolve;
		});
		try {
			useFakeModel(kernel, {
				name: 'stop-all',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						started += 1;
						if (started === 2) {
							both();
						}
						await new Promise<void>((_resolve, reject) => {
							if (request.signal.aborted) {
								reject(new Error('stopped'));
								return;
							}
							request.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
						});
						return reply('never reached');
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{ id: 'a', title: 'A', role: 'coder', objective: 'Create a.txt.', writes: ['a.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
								{ id: 'b', title: 'B', role: 'coder', objective: 'Create b.txt.', writes: ['b.txt'], acceptance: [{ id: 'a1', description: 'exists', check: 'review' }] },
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['a', 'b'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'stop all', surface: 'test' });

			await startedBoth;
			const rootId = kernel.ctx.sessions.active()!.id;
			const stopped = await kernel.ctx.runs.stop(rootId);
			assert.strictEqual(stopped.length, 2);
			const statuses = kernel.ctx.sessions
				.require(rootId)
				.taskGraph!.nodes.map((node) => node.status)
				.sort();
			assert.deepStrictEqual(statuses, ['interrupted', 'interrupted']);
			assert.ok(
				kernel.ctx.sessions
					.require(rootId)
					.taskGraph!.nodes.every((node) => node.interrupted?.reason === STOPPED_BY_USER),
				'every stopped node says why',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('stop and cancel-all leave work that is not live alone', async () => {
		const kernel = await createTestKernel({ config: { orchestrationMode: 'auto' } });
		try {
			useFakeModel(kernel, {
				name: 'paused-target',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						const last = request.messages[request.messages.length - 1];
						if (last?.role === 'tool') {
							return reply(
								JSON.stringify({
									status: 'ok',
									summary: 'wrote one file',
									evidence: [{ kind: 'file', path: 'one.txt' }],
									acceptance: [{ id: 'a1', met: true }],
								}),
							);
						}
						// Two calls with a one-call tool budget: the second is denied and the task pauses.
						return reply('', [
							{ id: 'one', name: 'write_file', arguments: JSON.stringify({ path: 'one.txt', content: 'one\n' }) },
							{ id: 'two', name: 'write_file', arguments: JSON.stringify({ path: 'two.txt', content: 'two\n' }) },
						]);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-paused',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'pause one task',
									mode: 'auto',
									nodes: [
										{
											id: 'code',
											title: 'Paused task',
											role: 'coder',
											objective: 'Write two files.',
											writes: ['one.txt', 'two.txt'],
											budget: { tools: 1 },
											acceptance: [{ id: 'a1', description: 'one.txt exists', check: 'review' }],
										},
									],
								}),
							},
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'pause it', surface: 'test' });
			const rootId = kernel.ctx.sessions.active()!.id;

			const paused = Date.now() + 3000;
			while (Date.now() < paused && kernel.ctx.sessions.get(rootId)?.taskGraph?.nodes[0]?.status !== 'paused') {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			assert.strictEqual(kernel.ctx.sessions.get(rootId)?.taskGraph?.nodes[0]?.status, 'paused');

			assert.deepStrictEqual(await kernel.ctx.runs.stop(rootId), [], 'only live tasks are stoppable');
			assert.deepStrictEqual(await kernel.ctx.runs.stop(rootId, ['code']), []);
			assert.strictEqual(kernel.ctx.sessions.get(rootId)?.taskGraph?.nodes[0]?.status, 'paused');

			// `cancel all` is documented as cancelling active runs; a paused task is not one.
			await kernel.ctx.runs.cancel(rootId, undefined, 'tidy up');
			assert.strictEqual(kernel.ctx.sessions.get(rootId)?.taskGraph?.nodes[0]?.status, 'paused');
		} finally {
			await kernel.dispose();
		}
	});

	test('a user stop writes a notice and wakes one turn that must not resume it', async () => {
		const kernel = await createTestKernel({ notificationDelayMs: NOTIFY_DELAY });
		let startedA!: () => void;
		const aStarted = new Promise<void>((resolve) => {
			startedA = resolve;
		});
		let wakes = 0;
		let wakeText = '';
		try {
			useFakeModel(
				kernel,
				stopFixture({
					started: () => startedA(),
					wake: (text) => {
						wakes += 1;
						wakeText = text;
					},
				}),
			);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'stop it', surface: 'test' });
			await aStarted;
			const rootId = kernel.ctx.sessions.active()!.id;
			await kernel.ctx.runs.stop(rootId, ['a']);
			await waitFor('the wake turn', () => wakes === 1, { timeoutMs: 2_000 });
			await waitFor(
				'the wake to consume the notice',
				() => Boolean(kernel.ctx.sessions.require(rootId).inbox?.find((item) => item.nodeId === 'a')?.readAt),
				{ timeoutMs: 2_000 },
			);
			assert.strictEqual(wakes, 1, 'a user stop wakes exactly one notification turn');
			assert.match(wakeText, /interrupted: stopped by the user/);
			assert.match(wakeText, /The user stopped: a\./);
			assert.match(wakeText, /Do not resume, replan or restart/);

			const after = kernel.ctx.sessions.require(rootId);
			const synthetic = after.transcript.find((message) => message.synthetic === true);
			assert.ok(synthetic, 'the wake is a runtime notice in the transcript');
			assert.strictEqual(synthetic.notice?.title, 'Task stopped');
			assert.deepStrictEqual(synthetic.notice?.counts, { interrupted: 1 });
			assert.ok(after.inbox?.find((item) => item.nodeId === 'a')?.readAt, 'the wake consumed the notice');
			assert.strictEqual(
				after.taskGraph?.nodes.find((node) => node.id === 'a')?.status,
				'interrupted',
				'the wake turn did not resume the task it was told to leave alone',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('background notifications off keeps a user stop in the inbox', async () => {
		const kernel = await createTestKernel({ config: { backgroundNotifications: false }, notificationDelayMs: NOTIFY_DELAY });
		let startedA!: () => void;
		const aStarted = new Promise<void>((resolve) => {
			startedA = resolve;
		});
		let wakes = 0;
		try {
			useFakeModel(kernel, stopFixture({ started: () => startedA(), wake: () => (wakes += 1) }));
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'stop quietly', surface: 'test' });
			await aStarted;
			const rootId = kernel.ctx.sessions.active()!.id;
			await kernel.ctx.runs.stop(rootId, ['a']);
			// Any wake that ignored the setting would still land inside this window: it is several
			// debounce periods long, not an arbitrary sleep.
			await quiet(kernel);

			assert.strictEqual(wakes, 0, 'notifications off schedules no wake turn');
			const after = kernel.ctx.sessions.require(rootId);
			const item = after.inbox?.find((entry) => entry.nodeId === 'a' && entry.kind === 'interrupted');
			assert.ok(item && item.userStopped === true, 'the notice is still written');
			assert.strictEqual(item.readAt, undefined, 'and waits for the next user turn');
			const status = kernel.ctx.runs.status(rootId);
			assert.match(status, /Inbox:/);
			assert.match(status, /interrupted: stopped by the user/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a settled background run wakes a notification turn', async () => {
		const kernel = await createTestKernel({ config: { orchestrationMode: 'auto' }, notificationDelayMs: NOTIFY_DELAY });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const workspace = kernel.host.workspace();
			let updates = 0;
			useFakeModel(kernel, {
				name: 'notify',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						await gate;
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-notify', name: 'write_file', arguments: JSON.stringify({ path: 'notify.txt', content: 'notify\n' }) }]);
						}
						return reply(JSON.stringify({ status: 'ok', summary: 'wrote notify.txt', evidence: [{ kind: 'file', path: 'notify.txt' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (request.messages.some((message) => message.role === 'user' && message.content.includes('[automated runtime event]'))) {
						updates += 1;
						return reply('notified');
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-notify',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'notify',
									mode: 'auto',
									nodes: [
										{
											id: 'notify',
											title: 'Write notify.txt',
											role: 'coder',
											objective: 'Create notify.txt.',
											writes: ['notify.txt'],
											acceptance: [{ id: 'a1', description: 'exists', check: 'review' }],
										},
									],
								}),
							},
						]);
					}
					if (last === 'task_graph') {
						return reply('done');
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'notify me', surface: 'test' });
			release();
			const synthetic = (): boolean =>
				kernel.ctx.sessions.active()!.transcript.some((message) => message.role === 'user' && message.synthetic === true);
			await waitFor('the notice turn', () => updates > 0 && synthetic(), { timeoutMs: 2_000 });
			assert.strictEqual(updates, 1, 'a notification turn ran');
			assert.ok(synthetic(), 'the update is a synthetic prompt');
			assert.strictEqual(
				kernel.ctx.sessions.active()!.transcript.find((message) => message.synthetic === true)?.origin,
				'runtime',
				'the update is marked as a runtime event',
			);
			// The model's copy is unchanged, and the card the chat draws rides the same message.
			const woke = kernel.ctx.sessions.active()!.transcript.find((message) => message.synthetic === true)!;
			assert.ok(woke.content.startsWith('[automated runtime event] Background task update.'), 'the wake text is still the model prompt');
			assert.strictEqual(woke.notice?.title, 'Task update', 'the notice carries a card');
			assert.deepStrictEqual(woke.notice?.counts, { accepted: 1 }, 'the head counts what settled');
			assert.strictEqual(woke.notice?.items[0]?.id, 'notify', 'the card names the task');
			assert.strictEqual(woke.notice?.items[0]?.kind, 'accepted', 'and how it settled');
			assert.ok(woke.notice?.items[0]?.detail?.includes('exists'), 'and what the verifier said about it');
			assert.strictEqual(kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status, 'accepted');
			assert.strictEqual(readFileSync(join(workspace, 'notify.txt'), 'utf8'), 'notify\n');
		} finally {
			release();
			await kernel.dispose();
		}
	});

	test('a user turn wins over a background notification and the notice arrives afterwards', async () => {
		const kernel = await createTestKernel({ config: { orchestrationMode: 'auto' }, notificationDelayMs: NOTIFY_DELAY });
		let releaseChild!: () => void;
		let releaseUser!: () => void;
		const childGate = new Promise<void>((resolve) => {
			releaseChild = resolve;
		});
		const userGate = new Promise<void>((resolve) => {
			releaseUser = resolve;
		});
		let userStarted!: () => void;
		const userRunning = new Promise<void>((resolve) => {
			userStarted = resolve;
		});
		let notifications = 0;
		try {
			useFakeModel(kernel, {
				name: 'user-priority',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						await childGate;
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-user', name: 'write_file', arguments: JSON.stringify({ path: 'user.txt', content: 'user\n' }) }]);
						}
						return reply(JSON.stringify({ status: 'ok', summary: 'wrote user.txt', evidence: [{ kind: 'file', path: 'user.txt' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (request.messages.some((message) => message.role === 'user' && message.content.includes('[automated runtime event]'))) {
						notifications += 1;
						return reply('notified');
					}
					const prompt = request.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
					if (prompt.includes('chat now')) {
						userStarted();
						await userGate;
						return reply('chat reply');
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-user',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'user priority',
									mode: 'auto',
									nodes: [
										{
											id: 'user',
											title: 'Write user.txt',
											role: 'coder',
											objective: 'Create user.txt.',
											writes: ['user.txt'],
											acceptance: [{ id: 'a1', description: 'exists', check: 'review' }],
										},
									],
								}),
							},
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'dispatch', surface: 'test' });
			const userTurn = kernel.ctx.agent.runTurn({ text: 'chat now', surface: 'test' });
			await userRunning;
			releaseChild();
			// The settled notice may not take the chat while the user turn owns it. Wait for the run to
			// settle, then sit through several debounce periods: a window derived from the delay says
			// more than the fixed 700ms this used to sleep, and costs a fraction of it.
			await waitFor('the run to settle', () => kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status === 'accepted');
			await quiet(kernel);
			assert.strictEqual(notifications, 0, 'the notification did not interrupt the user turn');
			releaseUser();
			await userTurn;
			await waitFor('the notice turn', () => notifications > 0);
			assert.strictEqual(notifications, 1, 'the notice arrived after the user turn');
		} finally {
			releaseChild();
			releaseUser();
			await kernel.dispose();
		}
	});

	test('background notifications off leaves the notice in the inbox', async () => {
		const kernel = await createTestKernel({
			config: { orchestrationMode: 'auto', backgroundNotifications: false },
			notificationDelayMs: NOTIFY_DELAY,
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let notifications = 0;
		try {
			useFakeModel(kernel, {
				name: 'inbox-only',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						await gate;
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-inbox', name: 'write_file', arguments: JSON.stringify({ path: 'inbox.txt', content: 'inbox\n' }) }]);
						}
						return reply(JSON.stringify({ status: 'ok', summary: 'wrote inbox.txt', evidence: [{ kind: 'file', path: 'inbox.txt' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (request.messages.some((message) => message.role === 'user' && message.content.includes('[automated runtime event]'))) {
						notifications += 1;
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-inbox',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'inbox',
									mode: 'auto',
									nodes: [
										{
											id: 'inbox',
											title: 'Write inbox.txt',
											role: 'coder',
											objective: 'Create inbox.txt.',
											writes: ['inbox.txt'],
											acceptance: [{ id: 'a1', description: 'exists', check: 'review' }],
										},
									],
								}),
							},
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'quiet', surface: 'test' });
			release();
			await waitFor('the run to settle', () => kernel.ctx.sessions.active()!.taskGraph?.nodes[0]?.status === 'accepted');
			await quiet(kernel);
			assert.strictEqual(notifications, 0, 'no notification turn starts when the setting is off');
			assert.ok(kernel.ctx.sessions.active()!.inbox?.some((item) => !item.readAt), 'the notice stays unread in the inbox');
		} finally {
			release();
			await kernel.dispose();
		}
	});

	test('Stop on the main turn leaves background work running and pauses notifications', async () => {
		const kernel = await createTestKernel({ config: { orchestrationMode: 'auto' }, notificationDelayMs: NOTIFY_DELAY });
		let releaseChild!: () => void;
		const childGate = new Promise<void>((resolve) => {
			releaseChild = resolve;
		});
		let holding!: () => void;
		const holdingStarted = new Promise<void>((resolve) => {
			holding = resolve;
		});
		let notifications = 0;
		try {
			useFakeModel(kernel, {
				name: 'stop-background',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the coder subagent of Comonad')) {
						await childGate;
						const last = request.messages[request.messages.length - 1];
						if (last?.role !== 'tool') {
							return reply('', [{ id: 'write-stop', name: 'write_file', arguments: JSON.stringify({ path: 'stop.txt', content: 'stop\n' }) }]);
						}
						return reply(JSON.stringify({ status: 'ok', summary: 'wrote stop.txt', evidence: [{ kind: 'file', path: 'stop.txt' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (system.includes('You are the reviewer subagent of Comonad')) {
						return reply(JSON.stringify({ verdict: 'pass', summary: 'exists', evidence: [{ kind: 'note', text: 'checked' }], acceptance: [{ id: 'a1', met: true }] }));
					}
					if (request.messages.some((message) => message.role === 'user' && message.content.includes('[automated runtime event]'))) {
						notifications += 1;
						return reply('notified');
					}
					const prompt = request.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
					if (prompt.includes('hold')) {
						holding();
						await new Promise<void>((_resolve, reject) => {
							if (request.signal.aborted) {
								reject(new Error('stopped'));
								return;
							}
							request.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
						});
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'plan-stop',
								name: 'task_graph',
								arguments: JSON.stringify({
									objective: 'stop background',
									mode: 'auto',
									nodes: [
										{
											id: 'stop',
											title: 'Write stop.txt',
											role: 'coder',
											objective: 'Create stop.txt.',
											writes: ['stop.txt'],
											acceptance: [{ id: 'a1', description: 'exists', check: 'review' }],
										},
									],
								}),
							},
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({ text: 'dispatch', surface: 'test' });
			const controller = new AbortController();
			const held = kernel.ctx.agent.runTurn({ text: 'hold', surface: 'test', signal: controller.signal });
			await holdingStarted;
			releaseChild();
			// The settled notice must not take the chat while the held turn owns it.
			await waitFor('the run to settle', () => kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status === 'accepted');
			await quiet(kernel);
			controller.abort();
			await held;
			// Abort pauses notifications: no wake turn even after several debounce periods.
			await quiet(kernel);
			assert.strictEqual(kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!.status, 'accepted');
			assert.strictEqual(notifications, 0, 'Stop paused the notification turn');
		} finally {
			releaseChild();
			await kernel.dispose();
		}
	});

	test('a finished worker is recorded while its batch peer still runs', async () => {
		const kernel = await createTestKernel();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			useFakeModel(kernel, {
				name: 'settle-early',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the explorer subagent of Comonad')) {
						const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
						if (prompt.includes('# Task beta')) {
							await gate;
						}
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: 'read the facts',
								evidence: [{ kind: 'note', text: 'read' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'alpha',
									title: 'Read alpha',
									role: 'explorer',
									objective: 'Read alpha.',
									acceptance: [{ id: 'a1', description: 'alpha is read', check: 'evidence' }],
								},
								{
									id: 'beta',
									title: 'Read beta',
									role: 'explorer',
									objective: 'Read beta.',
									acceptance: [{ id: 'a1', description: 'beta is read', check: 'evidence' }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['alpha', 'beta'])]);
					}
					if (last === 'delegate') {
						return reply('', [waitCall(['alpha', 'beta'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);

			let intermediate: TaskBoard | undefined;
			let observe!: () => void;
			const seen = new Promise<void>((resolve) => {
				observe = resolve;
			});
			kernel.ctx.on('orchestrator/changed', (_id, board) => {
				if (!board) {
					return;
				}
				const alpha = board.nodes.find((task) => task.id === 'alpha');
				const beta = board.nodes.find((task) => task.id === 'beta');
				if (alpha?.status === 'accepted' && alpha.finishedAt !== undefined && beta?.status === 'running') {
					intermediate = board;
					observe();
				}
			});
			let timer: NodeJS.Timeout | undefined;
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error('alpha was not recorded while beta still ran')), 1_500);
			});
			const turn = kernel.ctx.agent.runTurn({ text: 'read both', surface: 'test' });
			try {
				await Promise.race([seen, timeout]);
			} finally {
				clearTimeout(timer);
				release();
			}
			await turn;
			assert.ok(intermediate, 'the board saw alpha accepted before beta settled');
			const final = kernel.ctx.sessions.active()!.taskGraph!;
			assert.deepStrictEqual(
				final.nodes.map((task) => [task.id, task.status]),
				[
					['alpha', 'accepted'],
					['beta', 'accepted'],
				],
			);
			for (const task of final.nodes) {
				assert.ok(task.subagentSessionId, `${task.id} has a child session`);
			}
		} finally {
			release();
			await kernel.dispose();
		}
	});

	test('recover marks stale in-flight nodes interrupted and a fork drops the graph', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'recover-test');
			const result = reconcileTaskGraph(
				undefined,
				{
					objective: 'recover a stale turn',
					nodes: [
						{
							id: 'code',
							title: 'Code',
							role: 'coder',
							objective: 'do the work',
							acceptance: [{ id: 'a1', description: 'it is correct', check: 'review' }],
						},
					],
				},
				new Map(BUILTIN_ROLES.map((role) => [role.id, role])),
				0,
				1,
			);
			assert.ok(result.ok);
			result.graph.nodes[0]!.status = 'running';
			session.taskGraph = result.graph;
			kernel.ctx.sessions.save(session);

			kernel.ctx.orchestrator.recover(session);
			assert.strictEqual(session.taskGraph!.nodes[0]!.status, 'interrupted');
			assert.strictEqual(session.taskGraph!.nodes[0]!.interrupted?.phase, 'worker');

			const fork = kernel.ctx.sessions.fork(session.id);
			assert.strictEqual(fork.taskGraph, undefined, 'a fork is a new chat and inherits no tasks');
		} finally {
			await kernel.dispose();
		}
	});

	test('recoverAll marks a running durable run interrupted and leaves a recoverable inbox note', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'recover-durable');
			const result = reconcileTaskGraph(
				undefined,
				{
					objective: 'recover a durable run',
					nodes: [
						{
							id: 'code',
							title: 'Code',
							role: 'coder',
							objective: 'do the work',
							writes: ['x.ts'],
							acceptance: [{ id: 'a1', description: 'is correct', check: 'review' }],
						},
					],
				},
				new Map(BUILTIN_ROLES.map((role) => [role.id, role])),
				0,
				1,
			);
			assert.ok(result.ok);
			const node = result.graph.nodes[0]!;
			node.status = 'running';
			node.runId = 'run-recover';
			session.taskGraph = result.graph;
			session.transcript = [{ role: 'user', content: 'do the work', at: 1 }];
			const now = Date.now();
			session.runs = {
				'run-recover': {
					id: 'run-recover',
					rootSessionId: session.id,
					nodeId: 'code',
					kind: 'worker',
					attempt: 1,
					resume: 0,
					status: 'running',
					seq: 1,
					createdAt: now,
					queuedAt: now,
					startedAt: now,
				},
			};
			kernel.ctx.sessions.save(session);
			await kernel.ctx.runs.recoverAll();
			const recovered = kernel.ctx.sessions.require(session.id);
			assert.strictEqual(recovered.taskGraph!.nodes[0]!.status, 'interrupted');
			assert.strictEqual(recovered.taskGraph!.nodes[0]!.interrupted?.phase, 'worker');
			assert.strictEqual(recovered.runs!['run-recover']!.status, 'interrupted');
			assert.ok(recovered.inbox?.some((item) => item.kind === 'interrupted'));
		} finally {
			await kernel.dispose();
		}
	});

	test('Build archives the task graph and starts a fresh one', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'archive-test');
			const result = reconcileTaskGraph(
				undefined,
				{
					objective: 'archive the research',
					nodes: [
						{
							id: 'code',
							title: 'Code',
							role: 'coder',
							objective: 'do the work',
							acceptance: [{ id: 'a1', description: 'it is correct', check: 'review' }],
						},
					],
				},
				new Map(BUILTIN_ROLES.map((role) => [role.id, role])),
				0,
				1,
			);
			assert.ok(result.ok);
			session.taskGraph = result.graph;
			kernel.ctx.sessions.save(session);

			const changes: unknown[] = [];
			kernel.ctx.on('orchestrator/changed', (_id, board) => changes.push(board));
			assert.strictEqual(kernel.ctx.orchestrator.archiveTaskGraph(session), true);
			assert.strictEqual(session.taskGraph, undefined, 'the active graph is cleared');
			assert.strictEqual(session.archivedTaskGraphs?.length, 1, 'the research graph is kept as history');
			assert.ok(changes.includes(undefined), 'the board is cleared');
			const reloaded = kernel.ctx.sessions.get(session.id)!;
			assert.strictEqual(reloaded.archivedTaskGraphs?.length, 1, 'the archive survives a reload');

			const fresh = reconcileTaskGraph(undefined, { objective: 'build it', nodes: result.graph.nodes.map((node) => ({
				id: node.id,
				title: node.title,
				role: node.role,
				objective: node.objective,
				acceptance: node.acceptance,
			})) }, new Map(BUILTIN_ROLES.map((role) => [role.id, role])), 1, 2);
			assert.ok(fresh.ok);
			assert.strictEqual(fresh.graph.version, 1, 'a fresh graph starts at version 1');
			assert.strictEqual(fresh.graph.replans, 0, 'and spends no replans');

			const fork = kernel.ctx.sessions.fork(session.id);
			assert.strictEqual(fork.archivedTaskGraphs, undefined, 'a fork inherits no archive');
		} finally {
			await kernel.dispose();
		}
	});

	test('Plan mode delegates read-only research and stops after the plan is recorded', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan' } });
		try {
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const names = kernel.ctx.tools.visible(session.policy).map((tool) => tool.name);
			assert.ok(names.includes('delegate'), 'read-only delegation stays available');
			assert.ok(names.includes('write_plan'), 'the plan creator stays available');
			assert.ok(names.includes('edit_plan'), 'the plan editor stays available');

			const blocks = await kernel.ctx.agent.promptBlocks(session);
			const orchestrator = blocks.find((block) => block.id === COMONAD_BLOCK.orchestrator);
			assert.ok(orchestrator, 'the Orchestration block is still present');
			assert.ok(orchestrator.text.includes('You are the Orchestrator'), 'the stable protocol is present');

			const runtime = blocks.find((block) => block.id === COMONAD_BLOCK.runtime);
			assert.ok(runtime);
			assert.match(runtime.text, /This is Plan mode: the session is read-only/);
			assert.match(runtime.text, /delegate only read-only research nodes/);
			assert.match(runtime.text, /After write_plan or edit_plan, stop and summarize/);
			assert.ok(!runtime.text.includes('Independent tasks, including independent write tasks'));

			const tools = blocks.find((block) => block.id === COMONAD_BLOCK.tools);
			assert.ok(tools);
			assert.match(tools.text, /The request declares this session's tools/);
			assert.ok(!tools.text.includes('then stop and summarize'), 'plan delivery guidance lives in the runtime block');
		} finally {
			await kernel.dispose();
		}
	});

	test('Read mode keeps delegation and adds the read-only rule', async () => {
		const kernel = await createTestKernel({ config: { mode: 'ro' } });
		try {
			await kernel.ctx.plugin(orchestrateTools);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const blocks = await kernel.ctx.agent.promptBlocks(session);
			const orchestrator = blocks.find((block) => block.id === COMONAD_BLOCK.orchestrator);
			assert.ok(orchestrator);
			const runtime = blocks.find((block) => block.id === COMONAD_BLOCK.runtime);
			assert.ok(runtime);
			assert.match(runtime.text, /This session is read-only: delegate only read-only tasks/);
			assert.ok(!runtime.text.includes('This is Plan mode'));
		} finally {
			await kernel.dispose();
		}
	});

	test('Plan mode without a plan writer asks for the plan in the summary', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan', sandboxMode: 'read-only' } });
		try {
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.plugin(planTools);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const names = kernel.ctx.tools.visible(session.policy).map((tool) => tool.name);
			assert.ok(!names.includes('write_plan'), 'a write-refusing sandbox hides the plan creator');
			assert.ok(!names.includes('edit_plan'), 'a write-refusing sandbox hides the plan editor');
			const blocks = await kernel.ctx.agent.promptBlocks(session);
			const runtime = blocks.find((block) => block.id === COMONAD_BLOCK.runtime);
			assert.ok(runtime);
			assert.match(runtime.text, /put the implementation plan in your final summary/);
			assert.ok(!runtime.text.includes('Record the implementation plan yourself'));
		} finally {
			await kernel.dispose();
		}
	});

	test('Plan mode refuses a write task when the plan is recorded', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'plan-refusal',
				async chat(request) {
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'code',
									title: 'Code',
									role: 'coder',
									objective: 'Write x.txt.',
									writes: ['x.txt'],
									acceptance: [{ id: 'a1', description: 'x.txt exists', check: 'review' }],
								},
							]),
						]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.plugin(planTools);
			await kernel.ctx.agent.runTurn({
				text: 'plan it',
				surface: 'test',
				policy: { workMode: 'plan', approval: 'whitelist_accept', network: false },
			});

			const session = kernel.ctx.sessions.active()!;
			assert.strictEqual(session.taskGraph, undefined, 'the write plan was not recorded');
			const result = session.transcript.find((message) => message.role === 'tool' && message.toolCallId === 'plan-1');
			assert.ok(result, 'the model saw the refusal');
			assert.match(result.content ?? '', /Plan mode delegates only read-only research/);
			assert.match(result.content ?? '', /write_plan or edit_plan/);
		} finally {
			await kernel.dispose();
		}
	});

	test('Plan mode delegates a planner and records its plan', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan' } });
		try {
			const workspace = kernel.host.workspace();
			let plannerOffered: string[] = [];
			useFakeModel(kernel, {
				name: 'plan-orchestrator',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You are the planner subagent of Comonad')) {
						plannerOffered = (request.tools ?? []).map((tool) => tool.name);
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: '1. Read the module. 2. Change the parser.',
								evidence: [{ kind: 'note', text: 'mapped the parser' }],
								acceptance: [{ id: 'a1', met: true }],
							}),
						);
					}
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							graphCall([
								{
									id: 'research',
									title: 'Draft the plan',
									role: 'planner',
									objective: 'Draft an implementation plan for the change.',
									acceptance: [{ id: 'a1', description: 'Ordered steps are returned', check: 'evidence' }],
								},
							]),
						]);
					}
					if (last === 'task_graph') {
						return reply('', [delegateCall(['research'])]);
					}
					if (last === 'delegate') {
						return reply('', [
							{
								id: 'write-plan',
								name: 'write_plan',
								arguments: JSON.stringify({
									name: 'plan.md',
									content: '# Plan\n\n1. Read the module.\n2. Change the parser.\n',
								}),
							},
						]);
					}
					return reply('Plan recorded; ready to build.');
				},
			});
			await kernel.ctx.plugin(fsTools);
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.plugin(planTools);
			await kernel.ctx.agent.runTurn({ text: 'plan it', surface: 'test' });

			const parent = kernel.ctx.sessions.active()!;
			const node = parent.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			assert.ok(node.subagentSessionId, 'the planner has a child session');
			const child = kernel.ctx.sessions.require(node.subagentSessionId!);
			assert.strictEqual(child.subagent, 'planner');
			assert.deepStrictEqual([...(child.policy.capabilities ?? [])].sort(), ['ro', 'ro_plan', 'shell_ro']);
			assert.ok(plannerOffered.includes('list_plans'));
			assert.ok(plannerOffered.includes('read_plan'));
			assert.ok(!plannerOffered.includes('write_plan'), 'a child never creates plan files');
			assert.ok(!plannerOffered.includes('edit_plan'), 'a child never edits plan files');

			const planPath = join(workspace, '.comonad', 'plans', parent.id, 'plan.md');
			assert.ok(existsSync(planPath), 'the root recorded the returned plan');
			assert.match(readFileSync(planPath, 'utf8'), /Change the parser/);
			const result = parent.transcript.find((message) => message.role === 'tool' && message.toolCallId === 'write-plan');
			assert.ok(result);
			assert.match(result.content ?? '', /^wrote plan plan\.md/);
			assert.match(result.content ?? '', /Stop here and summarize it/);
		} finally {
			await kernel.dispose();
		}
	});

	test('Plan mode records a plan and then revises it in place', async () => {
		const kernel = await createTestKernel({ config: { mode: 'plan' } });
		try {
			const workspace = kernel.host.workspace();
			useFakeModel(kernel, {
				name: 'plan-revision',
				async chat(request) {
					const last = rootStep(request);
					if (!last) {
						return reply('', [
							{
								id: 'write-plan',
								name: 'write_plan',
								arguments: JSON.stringify({ name: 'plan.md', content: '# Plan\n\n1. Old\n' }),
							},
						]);
					}
					if (last === 'write_plan') {
						return reply('', [
							{
								id: 'edit-plan',
								name: 'edit_plan',
								arguments: JSON.stringify({
									name: 'plan.md',
									edits: [
										{ old: '1. Old', new: '1. New' },
										{ old: '1. New\n', new: '1. New\n2. Added\n' },
									],
								}),
							},
						]);
					}
					return reply('Plan updated.');
				},
			});
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.plugin(planTools);
			await kernel.ctx.agent.runTurn({ text: 'plan it', surface: 'test' });

			const session = kernel.ctx.sessions.active()!;
			const planPath = join(workspace, '.comonad', 'plans', session.id, 'plan.md');
			assert.ok(existsSync(planPath));
			assert.strictEqual(readFileSync(planPath, 'utf8'), '# Plan\n\n1. New\n2. Added\n');
			const written = session.transcript.find((message) => message.role === 'tool' && message.toolCallId === 'write-plan');
			assert.ok(written);
			assert.match(written.content ?? '', /^wrote plan plan\.md/);
			const revised = session.transcript.find((message) => message.role === 'tool' && message.toolCallId === 'edit-plan');
			assert.ok(revised);
			assert.match(revised.content ?? '', /^edited plan plan\.md/);
			assert.match(revised.content ?? '', /2 edits applied/);
			assert.match(revised.content ?? '', /Stop here and summarize it/);
		} finally {
			await kernel.dispose();
		}
	});

	test('Plan mode refuses to delegate a write task with a plan-first message', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'plan-delegate-refusal');
			const planned = reconcileTaskGraph(
				undefined,
				{
					objective: 'write it',
					nodes: [
						{
							id: 'code',
							title: 'Code',
							role: 'coder',
							objective: 'Write x.txt.',
							writes: ['x.txt'],
							acceptance: [{ id: 'a1', description: 'x.txt exists', check: 'review' }],
						},
					],
				},
				new Map(BUILTIN_ROLES.map((role) => [role.id, role])),
				0,
				1,
			);
			assert.ok(planned.ok);
			session.taskGraph = planned.graph;
			kernel.ctx.sessions.save(session);

			const starts: string[] = [];
			kernel.ctx.on('agent/subagent-start', (_ref, info) => starts.push(info.name));
			useFakeModel(kernel, {
				name: 'delegate-refusal',
				async chat(request) {
					const last = rootStep(request);
					if (!last) {
						return reply('', [delegateCall(['code'])]);
					}
					return reply('done');
				},
			});
			await kernel.ctx.plugin(orchestrateTools);
			await kernel.ctx.agent.runTurn({
				text: 'do it',
				sessionId: session.id,
				surface: 'test',
				policy: { workMode: 'plan', approval: 'whitelist_accept', network: false },
			});

			const result = session.transcript.find((message) => message.role === 'tool' && message.toolCallId === 'delegate');
			assert.ok(result);
			assert.match(result.content ?? '', /Plan mode delegates only read-only research/);
			assert.strictEqual(session.taskGraph!.nodes[0]!.status, 'pending', 'the task did not start');
			assert.deepStrictEqual(starts, [], 'no child session was spawned');
		} finally {
			await kernel.dispose();
		}
	});
});

suite('Resume budget clamp', () => {
	test('a resume segment cannot shrink the previous segment', () => {
		const previous = { turns: 16, tools: 50, tokens: 0, milliseconds: 0 };
		assert.deepStrictEqual(clampResumeBudget(previous, { turns: 12, tools: 30, tokens: 5 }), {
			budget: { turns: 16, tools: 50, tokens: 0 },
			clamped: ['turns', 'tools', 'tokens'],
		});
		assert.deepStrictEqual(clampResumeBudget(previous, { turns: 32, tools: 60 }), {
			budget: { turns: 32, tools: 60 },
			clamped: [],
		});
		assert.deepStrictEqual(clampResumeBudget(undefined, { turns: 1 }), { budget: { turns: 1 }, clamped: [] });
		assert.deepStrictEqual(clampResumeBudget(previous, undefined), { budget: undefined, clamped: [] });
	});
});

suite('Verifier acceptance mapping', () => {
	async function commandTaskKernel(tester: {
		acceptance: unknown[];
		evidence: unknown[];
		verdict?: string;
		call?: ToolCall;
		repair?: { acceptance: unknown[]; evidence: unknown[] };
	}) {
		const kernel = await createTestKernel();
		useFakeModel(kernel, {
			name: `command-orchestrator-${Math.random()}`,
			async chat(request) {
				const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
				if (system.includes('You are the coder subagent of Comonad')) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'tool') {
						return reply(
							JSON.stringify({
								status: 'ok',
								summary: 'wrote made.txt',
								evidence: [{ kind: 'file', path: 'made.txt' }],
								acceptance: [],
							}),
						);
					}
					return reply('', [
						{ id: 'write-made', name: 'write_file', arguments: JSON.stringify({ path: 'made.txt', content: 'made\n' }) },
					]);
				}
				if (system.includes('You are the tester subagent of Comonad')) {
					const last = request.messages[request.messages.length - 1];
					if (last?.role === 'user' && String(last.content).includes('failed the contract') && tester.repair) {
						return reply(
							JSON.stringify({
								verdict: 'pass',
								summary: 'repaired the report',
								evidence: tester.repair.evidence,
								acceptance: tester.repair.acceptance,
							}),
						);
					}
					if (tester.call && last?.role !== 'tool') {
						return reply('', [tester.call]);
					}
					return reply(
						JSON.stringify({
							verdict: tester.verdict ?? 'pass',
							summary: 'ran the command',
							evidence: tester.evidence,
							acceptance: tester.acceptance,
						}),
					);
				}
				const last = rootStep(request);
				if (!last) {
					return reply('', [
						graphCall([
							{
								id: 'code',
								title: 'Write made.txt',
								role: 'coder',
								objective: 'Create made.txt.',
								writes: ['made.txt'],
								acceptance: [{ id: 'check', description: 'true exits 0', check: 'command', command: 'true' }],
							},
						]),
					]);
				}
				if (last === 'task_graph') {
					return reply('', [delegateCall(['code'])]);
				}
				if (last === 'delegate') {
					return reply('', [waitCall(['code'])]);
				}
				return reply('done');
			},
		});
		await kernel.ctx.plugin(fsTools);
		await kernel.ctx.plugin(shellTools);
		await kernel.ctx.plugin(orchestrateTools);
		return kernel;
	}

	test('an equal-length all-different id list maps positionally and accepts', async () => {
		const kernel = await commandTaskKernel({
			acceptance: [{ id: 'a1', met: true, note: 'ran true' }],
			evidence: [{ kind: 'command', command: 'true', exitCode: 0 }],
			call: { id: 'run-check', name: 'run_shell_test', arguments: JSON.stringify({ command: 'true', description: 'run the check' }) },
		});
		try {
			await kernel.ctx.agent.runTurn({ text: 'make made.txt', surface: 'test' });
			const node = kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			assert.strictEqual(node.verification?.checks[0]?.id, 'check');
			assert.match(node.verification?.checks[0]?.note ?? '', /mapped positionally to check/);
			assert.match(node.verification?.summary ?? '', /mapped positionally/);
		} finally {
			await kernel.dispose();
		}
	});

	test('incomplete coverage is a verification_unavailable rejection, not a silent zero-check pass', async () => {
		const kernel = await commandTaskKernel({
			acceptance: [
				{ id: 'a1', met: true },
				{ id: 'a2', met: true },
			],
			evidence: [{ kind: 'command', command: 'true', exitCode: 0 }],
		});
		try {
			await kernel.ctx.agent.runTurn({ text: 'make made.txt', surface: 'test' });
			const node = kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'rejected');
			assert.strictEqual(node.rejection?.code, 'verification_unavailable');
			assert.match(node.rejection?.reason ?? '', /expected acceptance ids check but got a1, a2/);
			assert.match(node.rejection?.reason ?? '', /not judged/);
			assert.strictEqual(node.verificationSessionIds?.length, 1, 'the failed verifier is still linked');
		} finally {
			await kernel.dispose();
		}
	});

	test('a 20-item evidence list is trimmed and still accepts', async () => {
		const evidence = [
			{ kind: 'command', command: 'true', exitCode: 0 },
			...Array.from({ length: 19 }, (_, index) => ({ kind: 'file', path: `src/file-${index}.ts` })),
		];
		const kernel = await commandTaskKernel({
			acceptance: [{ id: 'check', met: true }],
			evidence,
			call: { id: 'run-check', name: 'run_shell_test', arguments: JSON.stringify({ command: 'true', description: 'run the check' }) },
		});
		try {
			await kernel.ctx.agent.runTurn({ text: 'make made.txt', surface: 'test' });
			const node = kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			assert.strictEqual(node.verification?.checks[0]?.evidence?.length, 16);
		} finally {
			await kernel.dispose();
		}
	});

	test('a contract failure is repaired in the same verifier session', async () => {
		const kernel = await commandTaskKernel({
			acceptance: [],
			evidence: [{ kind: 'command', command: 'true', exitCode: 0 }],
			call: { id: 'run-check', name: 'run_shell_test', arguments: JSON.stringify({ command: 'true', description: 'run the check' }) },
			repair: {
				acceptance: [{ id: 'check', met: true }],
				evidence: [{ kind: 'command', command: 'true', exitCode: 0 }],
			},
		});
		try {
			await kernel.ctx.agent.runTurn({ text: 'make made.txt', surface: 'test' });
			const node = kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			assert.strictEqual(node.attempts, 1, 'the repair does not spend an attempt');
			assert.match(node.verification?.summary ?? '', /repaired the report/);
		} finally {
			await kernel.dispose();
		}
	});

	test('a real shell run supplies command evidence even when the report omits it', async () => {
		const kernel = await commandTaskKernel({
			acceptance: [{ id: 'check', met: true }],
			evidence: [],
			call: { id: 'run-check', name: 'run_shell_test', arguments: JSON.stringify({ command: 'true', description: 'run the check' }) },
		});
		try {
			await kernel.ctx.agent.runTurn({ text: 'make made.txt', surface: 'test' });
			const node = kernel.ctx.sessions.active()!.taskGraph!.nodes[0]!;
			assert.strictEqual(node.status, 'accepted');
			const evidence = node.verification?.checks[0]?.evidence ?? [];
			assert.ok(
				evidence.some((item) => item.kind === 'command' && item.command === 'true' && item.exitCode === 0),
				'the transcript command is recorded as evidence',
			);
		} finally {
			await kernel.dispose();
		}
	});
});

suite('Context compaction', () => {
	test('the new prompt reaches disk before the summary request', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			session.contextWindow = 32_768;
			const older: Message[] = [];
			for (let index = 0; index < 30; index += 1) {
				older.push({ role: 'user', content: `older question ${index} ${'x'.repeat(2_000)}`, at: 1_000 + index * 2 });
				older.push({ role: 'assistant', content: `older answer ${index} ${'y'.repeat(2_000)}`, at: 1_001 + index * 2 });
			}
			session.transcript = older;
			kernel.ctx.sessions.save(session);
			let sawPrompt = false;
			let summaryRequest: { reasoningEffort?: string; maxTokens?: number } | undefined;
			useFakeModel(kernel, {
				name: 'compaction-fake',
				async chat(request) {
					const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
					if (system.includes('You summarize agent conversations')) {
						summaryRequest = request;
						const file = join(kernel.host.storage.root, 'sessions', `${session.id}.json`);
						const stored = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { transcript?: Message[] }) : undefined;
						sawPrompt = Boolean(
							stored?.transcript?.some((message) => message.role === 'user' && message.content === 'new prompt'),
						);
						return reply('older turns summarized');
					}
					return reply('answered');
				},
			});
			const result = await kernel.ctx.agent.runTurn({ text: 'new prompt', surface: 'test' });
			assert.strictEqual(result.text, 'answered');
			assert.strictEqual(sawPrompt, true, 'the prompt is on disk before the summarizer starts');
			assert.strictEqual(summaryRequest?.reasoningEffort, 'none');
			assert.strictEqual(summaryRequest?.maxTokens, 3_072);
			assert.ok(
				kernel.ctx.sessions.active()!.transcript.some((message) => message.role === 'user' && message.content === 'new prompt'),
			);
			const usage = kernel.ctx.sessions.active()!.usage;
			assert.strictEqual(usage.requests, 1, 'the answer is the main request');
			assert.strictEqual(usage.summary?.requests, 1, 'the summary is charged separately');
		} finally {
			await kernel.dispose();
		}
	});
});
