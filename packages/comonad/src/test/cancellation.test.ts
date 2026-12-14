// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortable } from '../lib/cancel';
import { runGraph, type CompiledGraph } from '../lib/graph';
import { runProcess } from '../lib/sandbox';
import { objectSchema, type Message, type ToolCall, type ToolContext } from '../lib/types';
import { sanitizeTodos, todosFromTranscript } from '../lib/util';
import { shellTools } from '../tools/shell';
import { todoTools } from '../tools/todo';
import { createTestKernel, useFakeModel, waitFor } from './harness';

/** Fails a promise that outlives its budget instead of letting the suite hang. */
function within<T>(promise: Promise<T>, ms = 4_000): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms)),
	]);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function context(kernel: Awaited<ReturnType<typeof createTestKernel>>, signal: AbortSignal): ToolContext {
	return {
		sessionId: 'cancel',
		batch: 0,
		workspace: kernel.host.workspace(),
		policy: kernel.ctx.agent.policyFor(),
		signal,
		log: () => undefined,
		ask: async () => [],
		todos: () => [],
		tasks: kernel.ctx.tasks,
	};
}

suite('Cancellation', () => {
	test('an abort between graph nodes ends the turn before routing', async () => {
		const controller = new AbortController();
		let exits = 0;
		const graph: CompiledGraph<Record<string, never>> = {
			id: 'cancel',
			start: 'first',
			maxSteps: 4,
			nodes: new Map([
				[
					'first',
					{
						run: async (state) => {
							controller.abort();
							return state;
						},
						exit: async () => {
							exits += 1;
							return 'end';
						},
					},
				],
			]),
		};
		const outcome = await runGraph(graph, {}, { signal: controller.signal });
		assert.strictEqual(outcome.status, 'aborted');
		assert.strictEqual(exits, 0, 'the routing step did not run after the stop');
	});

	test('abortable settles at once and observes the work’s later failure', async () => {
		const controller = new AbortController();
		let failed = false;
		const work = new Promise<string>((_resolve, reject) =>
			setTimeout(() => {
				failed = true;
				reject(new Error('late'));
			}, 50),
		);
		const raced = abortable(controller.signal, work);
		controller.abort();
		await assert.rejects(raced);
		await waitFor('the late rejection to be handled', () => failed);
		assert.ok(true, 'the late rejection was handled');
	});

	test('already-aborted input starts no work and reports stopped', async () => {
		const kernel = await createTestKernel();
		try {
			let chats = 0;
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					chats += 1;
					return { message: { role: 'assistant', content: 'reply' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const controller = new AbortController();
			controller.abort();
			const result = await kernel.ctx.agent.runTurn({ text: 'go', surface: 'test', signal: controller.signal });
			assert.strictEqual(result.stopped, true);
			assert.strictEqual(chats, 0, 'the model was never asked');
		} finally {
			await kernel.dispose();
		}
	});

	test('stop during prompt building cancels the turn before the model', async () => {
		const kernel = await createTestKernel();
		try {
			let chats = 0;
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					chats += 1;
					return { message: { role: 'assistant', content: 'reply' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			let entered!: () => void;
			const building = new Promise<void>((resolvePromise) => {
				entered = resolvePromise;
			});
			const turn = kernel.ctx.agent.runTurn({
				text: 'go',
				surface: 'test',
				resolveAttachments: async () => {
					entered();
					await new Promise(() => undefined);
					return undefined;
				},
			});
			await building;
			assert.strictEqual(kernel.ctx.agent.stop(), true, 'the turn is owned before prompt building finishes');
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			assert.strictEqual(chats, 0, 'the model was never asked');
			// The panel drew the prompt as soon as Send was pressed; a stop must not make it vanish
			// from the chat on the next reload.
			assert.deepStrictEqual(
				kernel.ctx.sessions.active()?.transcript.map((message) => message.content),
				['go'],
				'the prompt that was shown is kept',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('stopping a swipe leaves the exchange it replaced in place', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'swipe-stop');
			session.transcript = [
				{ role: 'user', content: 'hello', at: 1 },
				{ role: 'assistant', content: 'hi', at: 2, swipes: ['hi'], swipeId: 0 },
			];
			kernel.ctx.sessions.save(session);
			const turn = kernel.ctx.agent.runTurn({
				text: '',
				trigger: 'swipe',
				sessionId: 'swipe-stop',
				surface: 'test',
			});
			assert.strictEqual(kernel.ctx.agent.stop(), true, 'the turn is owned as soon as runTurn starts');
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const after = kernel.ctx.sessions.require('swipe-stop').transcript;
			assert.deepStrictEqual(
				after.map((message) => message.content),
				['hello', 'hi'],
				'the prompt and the reply are both back',
			);
			assert.deepStrictEqual(after[1]?.swipes, ['hi'], 'and so are the variants');
		} finally {
			await kernel.dispose();
		}
	});

	test('stopping a swipe puts its fold markers back too', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'swipe-notes');
			session.transcript = [
				{ role: 'user', content: 'hello', at: 1 },
				{ role: 'assistant', content: 'hi', at: 2, swipes: ['hi'], swipeId: 0 },
			];
			session.notes = [{ anchor: 2, at: 3, version: 1, folded: 1, covers: 1, before: 100, after: 50, window: 1_000, summary: 'S' }];
			kernel.ctx.sessions.save(session);
			const turn = kernel.ctx.agent.runTurn({
				text: '',
				trigger: 'swipe',
				sessionId: 'swipe-notes',
				surface: 'test',
			});
			assert.strictEqual(kernel.ctx.agent.stop(), true, 'the turn is owned as soon as runTurn starts');
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const after = kernel.ctx.sessions.require('swipe-notes');
			assert.deepStrictEqual(after.transcript.map((message) => message.content), ['hello', 'hi'], 'the exchange is back');
			assert.deepStrictEqual(after.notes?.map((note) => note.anchor), [2], 'and so is the marker recorded inside it');
		} finally {
			await kernel.dispose();
		}
	});

	test('turn-start names the prompt that opened the turn', async () => {
		const kernel = await createTestKernel();
		try {
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					return { message: { role: 'assistant', content: 'reply' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const seen: string[] = [];
			kernel.ctx.on('agent/turn-start', (_ref, text) => {
				seen.push(text);
			});
			await kernel.ctx.agent.runTurn({ text: 'the prompt', surface: 'test' });
			assert.deepStrictEqual(seen, ['the prompt'], 'a subscriber gets the prompt, not the previous reply');
		} finally {
			await kernel.dispose();
		}
	});

	test('a failing approval surface is reported, not read as a denial', async () => {
		const kernel = await createTestKernel();
		try {
			kernel.ctx.on('approval/request', async () => {
				throw new Error('broken surface');
			});
			await assert.rejects(
				kernel.ctx.approval.request({
					calls: [],
					reason: 'probe',
					sessionId: 's',
					signal: new AbortController().signal,
				}),
				/broken surface/,
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('the approval response policy never denies without reaching a surface', async () => {
		const kernel = await createTestKernel();
		try {
			let seen = 0;
			kernel.ctx.on('approval/request', () => {
				seen += 1;
				return 'allow';
			});
			const answer = await kernel.ctx.approval.request({
				calls: [],
				reason: 'probe',
				sessionId: 's',
				signal: new AbortController().signal,
				response: 'never',
			});
			assert.strictEqual(answer, 'deny');
			assert.strictEqual(seen, 0, 'no surface was asked');
		} finally {
			await kernel.dispose();
		}
	});

	test('stop during a tool writes a stopped result and ends the turn', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			let entered!: () => void;
			const running = new Promise<void>((resolvePromise) => {
				entered = resolvePromise;
			});
			kernel.ctx.tools.register({
				name: 'hang',
				description: 'wait until stopped',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}, []),
				execute: async (_args, ctx) => {
					entered();
					await new Promise((_resolve, reject) => {
						ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
					});
					return 'never';
				},
			});
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					const call = { id: 'c1', name: 'hang', arguments: '{}' };
					return {
						message: { role: 'assistant', content: '', toolCalls: [call] },
						toolCalls: [call],
						usage: { input: 1, output: 1 },
					};
				},
			});
			const turn = kernel.ctx.agent.runTurn({ text: 'go', surface: 'test' });
			await running;
			assert.strictEqual(kernel.ctx.agent.stop(), true);
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const session = kernel.ctx.sessions.active();
			assert.ok(session);
			const tool = session.transcript.find((message): message is Message => message.role === 'tool');
			assert.strictEqual(tool?.content, 'Stopped by the user.');
			assert.strictEqual(session.cursor, null);
		} finally {
			await kernel.dispose();
		}
	});

	test('stop during an approval resolves deny and clears the suspension', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'manual' } });
		try {
			kernel.ctx.tools.register({
				name: 'probe',
				description: 'needs approval',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}, []),
				execute: async () => 'ran',
			});
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					const call = { id: 'c1', name: 'probe', arguments: '{}' };
					return {
						message: { role: 'assistant', content: '', toolCalls: [call] },
						toolCalls: [call],
						usage: { input: 1, output: 1 },
					};
				},
			});
			// A surface that never answers: only the turn's signal can settle this request.
			kernel.ctx.on('approval/request', () => new Promise(() => undefined));
			const turn = kernel.ctx.agent.runTurn({ text: 'go', surface: 'test' });
			await waitFor('the turn to suspend on the approval', () => Boolean(kernel.ctx.sessions.active()?.cursor));
			assert.strictEqual(kernel.ctx.agent.stop(), true);
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const session = kernel.ctx.sessions.active();
			assert.strictEqual(session?.cursor, null);
			const tool = session?.transcript.find((message): message is Message => message.role === 'tool');
			assert.strictEqual(tool?.content, 'Stopped by the user.', 'the pending call still has a result');
		} finally {
			await kernel.dispose();
		}
	});

	test('a reused synthetic call id still gets a result when the turn is stopped', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'manual' } });
		try {
			kernel.ctx.tools.register({
				name: 'probe',
				description: 'needs approval',
				capability: 'ro',
				needsNetwork: false,
				needsWorkspace: false,
				parameters: objectSchema({}, []),
				execute: async () => 'ran',
			});
			useFakeModel(kernel, {
				name: 'cancel-test',
				async chat() {
					const call = { id: 'call_0', name: 'probe', arguments: '{}' };
					return {
						message: { role: 'assistant', content: '', toolCalls: [call] },
						toolCalls: [call],
						usage: { input: 1, output: 1 },
					};
				},
			});
			// An endpoint that omits ids gives every response its own call_0. An older turn already
			// answered one, and that result must not be mistaken for this turn's pending call.
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'reused-id');
			session.transcript = [
				{ role: 'user', content: 'one', at: 1 },
				{ role: 'assistant', content: '', at: 2, toolCalls: [{ id: 'call_0', name: 'probe', arguments: '{}' }] },
				{ role: 'tool', toolCallId: 'call_0', content: 'old result', at: 3 },
				{ role: 'assistant', content: 'done', at: 4 },
			];
			kernel.ctx.sessions.save(session);
			kernel.ctx.on('approval/request', () => new Promise(() => undefined));
			const turn = kernel.ctx.agent.runTurn({ text: 'two', sessionId: 'reused-id', surface: 'test' });
			await waitFor('the resumed turn to suspend', () => Boolean(kernel.ctx.sessions.require('reused-id').cursor));
			assert.strictEqual(kernel.ctx.agent.stop(), true);
			const result = await within(turn);
			assert.strictEqual(result.stopped, true);
			const transcript = kernel.ctx.sessions.require('reused-id').transcript;
			assert.strictEqual(transcript[transcript.length - 1]?.role, 'tool', 'the answer ends with a tool result');
			assert.strictEqual(transcript[transcript.length - 1]?.content, 'Stopped by the user.');
			assert.strictEqual(
				transcript.filter((message) => message.role === 'tool' && message.toolCallId === 'call_0').length,
				2,
				'both the old and the pending call were answered',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('an already-aborted approval never reaches a surface', async () => {
		const kernel = await createTestKernel();
		try {
			let asked = 0;
			kernel.ctx.on('approval/request', () => {
				asked += 1;
				return 'allow';
			});
			const controller = new AbortController();
			controller.abort();
			const answer = await kernel.ctx.approval.request({
				calls: [],
				reason: 'none',
				sessionId: 's',
				signal: controller.signal,
			});
			assert.strictEqual(answer, 'deny');
			assert.strictEqual(asked, 0);
		} finally {
			await kernel.dispose();
		}
	});

	test('run_shell stops a command when the turn signal aborts', async function (this: { skip(): void }) {
		if (process.env.COMONAD_BROKER_SOCKET) {
			// A nested test shell cannot grant full access; the abort path is covered on the host.
			this.skip();
			return;
		}
		// This checks the abort path, not the sandbox; full access keeps it runnable without bwrap.
		const kernel = await createTestKernel({ config: { sandboxMode: 'danger-full-access', network: true } });
		try {
			await kernel.ctx.plugin(shellTools);
			const spec = kernel.ctx.tools.get('run_shell');
			assert.ok(spec);
			const controller = new AbortController();
			const started = Date.now();
			const base = context(kernel, controller.signal);
			// Pass the full-access policy on the call itself as well: this test needs a runnable
			// command on a CI host with no bwrap, and it is about the abort, not the sandbox.
			const running = spec.execute(
				{ command: 'sleep 30' },
				{ ...base, policy: { ...base.policy, sandboxMode: 'danger-full-access', network: true } },
			);
			setTimeout(() => controller.abort(), 100);
			const result = await within(running, 3_000);
			assert.match(String(result), /exit_code:/);
			assert.ok(Date.now() - started < 3_000, 'the command did not run to its own timeout');
		} finally {
			await kernel.dispose();
		}
	});

	test('runProcess aborts the whole process group, including a background child', async () => {
		if (process.platform === 'win32') {
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'comonad-cancel-'));
		const pidFile = join(dir, 'child.pid');
		const controller = new AbortController();
		try {
			const running = runProcess(
				['/bin/sh', '-c', `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`],
				dir,
				60_000,
				process.env,
				controller.signal,
			);
			await waitFor('the child pid file', () => existsSync(pidFile));
			const child = Number(readFileSync(pidFile, 'utf8').trim());
			assert.ok(alive(child), 'the background child is running');
			controller.abort();
			const result = await within(running, 3_000);
			assert.strictEqual(result.aborted, true);
			await waitFor('the child to exit', () => !alive(child));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the webview turns Stop into a stopping state and withdraws approvals and questions', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.js'), 'utf8');
		assert.match(guest, /function requestStop/);
		assert.match(guest, /Stopping…/);
		assert.match(guest, /A turn is still running in this chat/);
		assert.match(guest, /case 'approval-withdraw'/);
		assert.match(guest, /function withdrawApprovals/);
		assert.match(guest, /function question\(/);
		assert.match(guest, /function settleQuestion/);
		assert.match(guest, /function withdrawQuestions/);
		assert.match(guest, /case 'question'/);
		assert.match(guest, /case 'question-withdraw'/);
		assert.match(guest, /type: 'answer'/);
		const css = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.css'), 'utf8');
		assert.match(css, /#stop:disabled/);
		assert.match(css, /\.question-card/);
		assert.match(css, /\.q-option/);
		assert.match(css, /\.q-input/);
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /question\/request/);
		assert.match(panel, /case 'answer':/);
		assert.match(panel, /postPendingQuestions/);
	});

	test('the question card accepts a typed answer beside its options', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		assert.match(guest, /q-manual/);
		assert.match(guest, /function submitQuestion/);
		assert.match(guest, /type: 'answer', id: card\.dataset\.id, answers, \.\.\.\(manual \? \{ manual \} : \{\}\)/);
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(css, /\.q-manual/);
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /sanitizeQuestionAnswers\(message\.answers, pending\.options, pending\.multi, message\.manual\)/);
	});

	test('a state snapshot cannot outlive the turn it describes', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /const state = \(\): Record<string, unknown> => \{/);
		const start = panel.indexOf('const state = ');
		const end = panel.indexOf('/** run_shell_readonly', start);
		assert.ok(start >= 0 && end > start, 'state() sits before the shell helpers');
		const body = panel.slice(start, end);
		assert.ok(!/\bawait\b/.test(body), 'the snapshot has no suspension point');
		assert.ok(!body.includes('availableModels'), 'the model list is not part of the snapshot');
		const refresh = panel.slice(panel.indexOf('const refreshState ='), panel.indexOf('// Pending checkpoint changes'));
		assert.match(refresh, /post\(state\(\)\)/, 'the snapshot is posted, not awaited');
		assert.ok(!panel.includes('await state()'), 'no sender waits before posting a snapshot');
	});

	test('a finished model step repaints the context card without rebuilding the snapshot', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		assert.ok(!guest.includes('function renderStatus'), 'the footer status line is gone');
		assert.ok(!guest.includes("$('status')"), 'nothing writes a status element');
		const notice = guest.slice(guest.indexOf('function renderChatNotice'), guest.indexOf('function renderContextRing'));
		assert.match(notice, /state\.suspended/);
		assert.match(notice, /localHost/);
		assert.match(notice, /chat-notice/);
		const render = guest.indexOf('function renderState()');
		const renderBody = guest.slice(render, guest.indexOf('/** The pending or reviewed changes'));
		assert.match(renderBody, /renderChatNotice\(\)/);
		assert.match(renderBody, /renderContextRing\(\)/);
		const handler = guest.slice(guest.indexOf("case 'status':"), guest.indexOf("case 'models':"));
		assert.match(handler, /message\.sessionId === state\.sessionId/);
		assert.match(handler, /state\.card = message\.card/);
		assert.match(handler, /renderContextRing\(\)/);
		assert.ok(!handler.includes('state.detail'), 'a status message no longer paints a separate line');
		assert.ok(!handler.includes('renderState()'), 'a status message never rebuilds the snapshot');

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const listener = panel.slice(panel.indexOf("ctx.on('agent/usage'"), panel.indexOf("ctx.on('agent/subagent-start'"));
		assert.match(listener, /type: 'status'/);
		assert.match(listener, /sessionId: ref\.sessionId/);
		assert.match(listener, /card: contextCardOf\(/, 'the status message carries the context card');
		assert.match(listener, /estimates\.delete\(ref\.sessionId\)/, 'a measurement retires the estimate');
		assert.ok(!listener.includes('refreshState'), 'the update is not a full refresh');
		assert.ok(!listener.includes('sessions.active'), 'the update does not read the chat back from disk');
		const estimateListener = panel.slice(panel.indexOf("ctx.on('agent/estimate'"), panel.indexOf("ctx.on('agent/usage'"));
		assert.match(estimateListener, /type: 'status'/);
		assert.match(estimateListener, /sessionId: ref\.sessionId/);
		assert.match(estimateListener, /estimated\.context/);
		assert.match(estimateListener, /card: contextCardOf\(/);
		assert.ok(!estimateListener.includes('refreshState'), 'the estimate is a status update, not a snapshot');
		assert.ok(!estimateListener.includes('sessions.active'), 'the estimate does not read the chat back from disk');
		const snapshot = panel.slice(panel.indexOf('const state = '), panel.indexOf('suspended: Boolean'));
		assert.match(snapshot, /card: cardOf\(session, priced\)/, 'a snapshot carries the context card');
		assert.ok(!snapshot.includes('detail: sessionDetail'), 'the snapshot has no separate status line');
	});

	test('the context ring opens a card built from the chat snapshot', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		const ring = panel.indexOf('id="context-ring"');
		assert.ok(ring > panel.indexOf('<div id="sendbar">'), 'the ring lives in the send bar');
		assert.ok(ring < panel.indexOf('data-control="generate"'), 'the ring sits before Generate');
		assert.match(panel, /id="context-card" class="context-card" role="dialog" aria-labelledby="context-card-title" hidden/);
		assert.match(guest, /function renderContextRing\(\)/);
		assert.match(guest, /function renderContextCard\(\)/);
		assert.match(guest, /function openContextCard\(\)/);
		assert.match(guest, /function closeContextCard\(focusRing = false\)/);
		const card = guest.slice(guest.indexOf('function renderContextCard'), guest.indexOf('function openContextCard'));
		assert.ok(!card.includes('innerHTML'), 'the card is built with DOM APIs only');
		assert.match(card, /replaceChildren\(/, 'the card replaces its contents rather than assigning HTML');
		const keydown = guest.slice(guest.indexOf("document.addEventListener('keydown'"), guest.indexOf("document.addEventListener('keydown'") + 4_000);
		assert.ok(keydown.indexOf('contextCardOpen') < keydown.indexOf('closeToolMenus'), 'Escape closes the card before the menus and Stop');
		const mousedown = guest.slice(guest.indexOf("document.addEventListener('mousedown'"), guest.indexOf("window.addEventListener('blur'"));
		assert.match(mousedown, /#context-ring/);
		assert.match(mousedown, /#context-card/);
		assert.match(css, /#controls \.context-ring/);
		assert.match(css, /\.context-card \{/);
		assert.match(css, /prefers-reduced-motion[\s\S]*?\.context-ring-value/);
	});

	test('Inspect exposes scratch usage and the composer has no status line', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const settingsPanel = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const settings = readFileSync(join(root, 'resources', 'settings.js'), 'utf8');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		assert.match(settingsPanel, /data-inspect="scratch"/);
		assert.match(settingsPanel, /data-inspect-pane="scratch"/);
		assert.match(settings, /function renderScratchUsage\(\)/);
		assert.match(settings, /case 'scratchUsage':/);
		assert.match(settings, /scratch-usage-total/);
		assert.ok(!panel.includes('id="status"'), 'the old status line is gone');
		assert.match(panel, /id="chat-notice"/, 'actionable notices keep a home');
		assert.ok(!guest.includes('function renderStatus'), 'the guest no longer paints a status line');
	});

	test('the model list is fetched off the state path and posted on its own', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /const refreshModels = \(refreshLocal = false\): void => \{/);
		assert.match(panel, /modelsInFlight/);
		assert.match(panel, /modelsDirty/);
		assert.match(panel, /type: 'models', models: lastModels/);
		const refresh = panel.slice(panel.indexOf('const refresh = '), panel.indexOf('const resyncClient'));
		assert.match(refresh, /refreshModels\(\)/, 'a refresh also refreshes the list');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		assert.match(guest, /case 'models':/);
		assert.match(guest, /modelState\.models = Array\.isArray\(message\.models\)/);
		assert.match(guest, /function planModelChoices\(\) \{\s*return modelState\.models;/);
		assert.ok(!/modelState\.models\s*=\s*state\.models/.test(guest), 'a state message cannot clear a newer list');
	});

	test('folding a prompt keeps the reader in place', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		const start = guest.indexOf('function togglePrompt');
		const toggle = guest.slice(start, guest.indexOf('/** The status word', start));
		assert.match(toggle, /closest\('\.msg-actions'\)/, 'the action row is the anchor');
		assert.match(toggle, /getBoundingClientRect\(\)\.top/, 'the anchor is measured before and after the fold');
		assert.match(toggle, /scrollTop \+= delta/, 'the offset is compensated');
		assert.match(toggle, /if \(pinned\)/, 'a reader at the end is handled separately');
		assert.match(toggle, /scroll\(true\)/, 'and stays at the end');
	});

	test('the chat model menu only offers models that can run', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const settings = readFileSync(join(root, 'src', 'ui', 'settings-panel.ts'), 'utf8');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		assert.match(panel, /usableOnly: true/, 'the chat asks for the usable half');
		assert.match(panel, /lastSetup = \[\]/, 'and sends no per-vendor setup rows');
		assert.doesNotMatch(settings, /usableOnly/, 'Settings keeps the full list for repairing keys');
		assert.match(guest, /⚙ Configure a provider…/, 'the menu keeps one setup entry');
	});

	test('a chat panel resyncs from the session when it is shown again', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const opened = panel.slice(panel.indexOf('const openPanel ='), panel.indexOf('// The chat view lives'));
		assert.match(opened, /onDidChangeViewState/);
		assert.match(opened, /created\.visible === shown/, 'an active change in a visible tab does not replay');
		assert.match(opened, /resyncClient\(created\.webview\)/);
		const view = panel.slice(panel.indexOf('onDidChangeVisibility'), panel.indexOf('attach(webviewView.webview)'));
		assert.match(view, /resyncClient\(webviewView\.webview\)/, 'one resync path for view and panel');
	});

	test('a stop the host could not perform clears the guest turn instead of wedging it', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		const ack = guest.slice(guest.indexOf("case 'stop-ack':"), guest.indexOf("case 'turn-end':"));
		assert.match(ack, /message\.running/);
		assert.match(ack, /runningSession = null/);
		assert.match(ack, /setRunning\(false\)/);
		assert.match(ack, /requestResync\(true\)/);
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /type: 'stop-ack', ok, running: sessionRunning\(active\?\.id\)/);
		assert.match(panel, /run\.stopped = true/, 'a second Stop cannot un-stop a stopped turn');
	});

	test('a waiting question survives a closed panel and notifies once', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /if \(request\.signal\.aborted\) \{\s*return \[\];/);
		assert.ok(!/!clients\.size \|\| request\.signal\.aborted/.test(panel), 'a closed panel does not answer');
		assert.match(panel, /if \(!clients\.size\) \{\s*notifyQuestion\(pending\);/);
		assert.match(panel, /notifyQuestion\(question\)/, 'detach notifies instead of resolving');
		assert.ok(!/question\.resolve\(\[\]\)/.test(panel), 'a pending question is not discarded');
		assert.ok(!/questions\.clear\(\)/.test(panel), 'the pending map survives a detach');
		assert.match(panel, /approval\.resolve\('deny'\)/, 'approvals still fail closed');
		assert.match(panel, /pending\.notified/);
		assert.match(panel, /questionNotification/);
		assert.match(panel, /showInformationMessage\([\s\S]*?'Open Chat'/);
		assert.match(panel, /sessions\.setActive\(pending\.sessionId\)/);
		assert.match(panel, /executeCommand\('comonad\.openChat'\)/);
	});

	test('the source keeps running state per chat instead of panel-global', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /const runs = new Map<string, PanelRun>\(\)/);
		assert.match(panel, /const sessionRunning = \(sessionId: string \| undefined\)/);
		assert.match(panel, /runs\.has\(sessionId\) \|\| ctx\.agent\.isRunning\(sessionId\)/);
		assert.doesNotMatch(panel, /let running = false/);
		assert.doesNotMatch(panel, /runningSessionId = session\.id/);

		const send = panel.slice(panel.indexOf('const send = async'), panel.indexOf('const generate = async'));
		assert.match(send, /if \(active && sessionRunning\(active\.id\)\)/, 'send checks only the active chat');
		assert.match(send, /runs\.set\(session\.id, run\)/, 'send registers its own run');
		const stop = panel.slice(panel.indexOf("case 'stop':"), panel.indexOf("case 'stopTasks':"));
		assert.match(stop, /const target =[\s\S]*?message\.sessionId/, 'Stop follows the card that sent it');
		assert.match(stop, /const run = target \? runs\.get\(target\)/, 'Stop aborts the matching run');
		assert.doesNotMatch(stop, /runningSessionId/, 'Stop has no panel-global target');
		assert.match(panel, /running: activeRunning/, 'state projects the active session');
		assert.match(panel, /running: session !== undefined && sessionRunning\(session\.id\)/, 'publishTurns projects its own session');
	});

	test('a first turn names the chat it runs in before the panel draws it', () => {
		const panel = readFileSync(join(__dirname, '..', '..', 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const start = panel.indexOf('const send = async');
		const end = panel.indexOf('const generate = async');
		assert.ok(start >= 0 && end > start, 'send() sits before generate()');
		const body = panel.slice(start, end);
		const ensure = body.indexOf('ensureActive(ctx.agent.policyFor())');
		const assign = body.indexOf('runs.set(session.id, run)');
		const draw = body.indexOf("type: 'turn-start'");
		assert.ok(ensure >= 0, 'send resolves the chat a first prompt runs in');
		assert.ok(assign > ensure && draw > assign, 'the drawn turn carries that chat id');
		assert.match(body, /sessionId: session\.id/, 'the turn runs in the chat it announced');
	});

	test('the webview re-links tool cards after a redraw and reuses a re-attached call', () => {
		const guest = readFileSync(join(__dirname, '..', '..', 'resources', 'chat.js'), 'utf8');
		assert.match(guest, /function mapToolCards\(turn\)/);
		const resume = guest.slice(guest.indexOf('function resumeLive(turn)'), guest.indexOf('subagent overlay'));
		assert.match(resume, /mapToolCards\(turn\)/, 'a resumed turn maps its cards');
		const end = guest.slice(guest.indexOf('function endTurn(message)'), guest.indexOf('approvals */'));
		assert.match(end, /mapToolCards\(turn\)/, 'a settled redraw maps its cards');
		const start = guest.slice(guest.indexOf('function toolStart(message)'), guest.indexOf('function toolResult(message)'));
		assert.match(start, /step\.id === message\.id/);
		assert.match(start, /step\.result === undefined/);
		assert.match(start, /toolCards\.set\(message\.id, known\)/, 'a re-attached call keeps its card');
	});

	test('a pre-announced draft is the chat the turn writes to', async () => {
		const kernel = await createTestKernel();
		try {
			assert.strictEqual(kernel.ctx.sessions.active(), undefined, 'the workspace starts with no chat');
			assert.strictEqual(kernel.ctx.sessions.list().length, 0);
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			assert.strictEqual(kernel.ctx.sessions.active()?.id, session.id, 'the draft is the active chat');
			assert.strictEqual(kernel.ctx.sessions.list().length, 0, 'an unused draft is not history');
			useFakeModel(kernel, {
				name: 'draft-test',
				async chat() {
					return { message: { role: 'assistant', content: 'ok' }, toolCalls: [], usage: { input: 1, output: 1 } };
				},
			});
			const announced: string[] = [];
			kernel.ctx.on('agent/turn-start', (ref) => announced.push(ref.sessionId));
			const result = await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'panel' });
			assert.deepStrictEqual(announced, [session.id], 'the turn runs in the chat the panel was told about');
			assert.strictEqual(result.sessionId, session.id);
			assert.deepStrictEqual(kernel.ctx.sessions.list().map((item) => item.id), [session.id], 'the used draft is now history');
		} finally {
			await kernel.dispose();
		}
	});
});

suite('Turn settlement', () => {
	const todoCall = (id: string, items: Array<{ text: string; status: string }>): ToolCall => ({
		id,
		name: 'todo_write',
		arguments: JSON.stringify({ items }),
	});

	const todoMessage = (calls: ToolCall[]): Message => ({ role: 'assistant', content: '', toolCalls: calls });
	const toolResult = (id: string, content: string): Message => ({ role: 'tool', toolCallId: id, content });

	const reply = (content: string): { message: Message; toolCalls: ToolCall[]; usage: { input: number; output: number } } => ({
		message: { role: 'assistant', content },
		toolCalls: [],
		usage: { input: 1, output: 1 },
	});

	test('a turn that finishes with an item in progress asks the model to close the list', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			const requests: Message[][] = [];
			useFakeModel(kernel, {
				name: 'todo-reminder',
				async chat(request) {
					requests.push(request.messages);
					if (requests.length === 1) {
						return {
							...reply(''),
							toolCalls: [todoCall('w1', [{ text: 'review the diff', status: 'in_progress' }, { text: 'summarize', status: 'pending' }])],
						};
					}
					if (requests.length === 2) {
						return reply('Summary.');
					}
					if (requests.length === 3) {
						return {
							...reply(''),
							toolCalls: [todoCall('w2', [{ text: 'review the diff', status: 'completed' }, { text: 'summarize', status: 'pending' }])],
						};
					}
					return reply('Done.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const result = await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.strictEqual(result.stopped, undefined);
			assert.strictEqual(requests.length, 4, 'a reminder round and the tool round it asks for');
			assert.ok(
				requests[2].some((message) => /\(hook\).*todo list still has/i.test(message.content)),
				'the reminder names the unfinished list',
			);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id).map((item) => item.status), ['completed', 'pending']);
		} finally {
			await kernel.dispose();
		}
	});

	test('the reminder is one round, not a loop, and never rewrites the list itself', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			let requests = 0;
			useFakeModel(kernel, {
				name: 'todo-reminder-ignored',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { ...reply(''), toolCalls: [todoCall('w1', [{ text: 'review the diff', status: 'in_progress' }])] };
					}
					return reply('Summary.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			const result = await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.strictEqual(result.stopped, undefined);
			assert.strictEqual(requests, 3, 'one reminder, then the turn settles even if the model ignores it');
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id).map((item) => item.status), ['in_progress'], 'the host does not rewrite statuses');
		} finally {
			await kernel.dispose();
		}
	});

	test('a list with nothing in progress costs no extra round', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			let requests = 0;
			useFakeModel(kernel, {
				name: 'todo-reminder-quiet',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { ...reply(''), toolCalls: [todoCall('w1', [{ text: 'review the diff', status: 'completed' }])] };
					}
					return reply('Summary.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.strictEqual(requests, 2);
		} finally {
			await kernel.dispose();
		}
	});

	test('todo_write rejects more than one in-progress item without changing the list', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		try {
			await kernel.ctx.plugin(todoTools);
			const requests: Message[][] = [];
			let calls = 0;
			useFakeModel(kernel, {
				name: 'todo-at-most-one',
				async chat(request) {
					requests.push(request.messages);
					calls += 1;
					if (calls === 1) {
						return {
							...reply(''),
							toolCalls: [
								todoCall('w1', [
									{ text: 'first', status: 'in_progress' },
									{ text: 'second', status: 'in_progress' },
								]),
							],
						};
					}
					return reply('Done.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			assert.ok(
				requests[1].some((message) => /at most one in_progress/i.test(message.content)),
				'the model is told how to repair the call',
			);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [], 'the invalid list is not installed');
		} finally {
			await kernel.dispose();
		}
	});

	test('the list is recovered from the last successful todo_write', () => {
		assert.strictEqual(todosFromTranscript([]), undefined, 'a chat that never had a list has none to recover');
		const transcript: Message[] = [
			{ role: 'user', content: 'go' },
			todoMessage([todoCall('a', [{ text: 'old', status: 'pending' }])]),
			toolResult('a', '[ ] old'),
			todoMessage([todoCall('b', [{ text: 'new', status: 'in_progress' }])]),
			toolResult('b', '[>] new'),
		];
		assert.deepStrictEqual(todosFromTranscript(transcript), [{ text: 'new', status: 'in_progress' }]);
		// Only a call that really ran proves anything: a denied, stopped or dangling one is skipped,
		// and the earlier successful call is the list the chat still has.
		for (const result of ['Error: denied by the approval surface', 'Stopped by the user.', undefined]) {
			const tail = [...transcript.slice(0, 3), todoMessage([todoCall('c', [{ text: 'lost', status: 'completed' }])])];
			if (result !== undefined) {
				tail.push(toolResult('c', result));
			}
			assert.deepStrictEqual(todosFromTranscript(tail), [{ text: 'old', status: 'pending' }], `skips ${result ?? 'a call with no result'}`);
		}
	});

	test('a new-list marker recovers only todo writes after the cut', () => {
		const transcript: Message[] = [
			todoMessage([todoCall('a', [{ text: 'old', status: 'pending' }])]),
			toolResult('a', '[ ] old'),
			{ role: 'user', content: 'new task' },
			todoMessage([todoCall('b', [{ text: 'new', status: 'in_progress' }])]),
			toolResult('b', '[>] new'),
		];
		assert.deepStrictEqual(todosFromTranscript(transcript, 3), [{ text: 'new', status: 'in_progress' }]);
		assert.strictEqual(todosFromTranscript(transcript, transcript.length), undefined);
		assert.strictEqual(todosFromTranscript(transcript, transcript.length + 1), undefined);
	});

	test('a transcript cut invalidates the cached todo list', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			session.transcript = [
				{ role: 'user', content: 'go' },
				todoMessage([todoCall('a', [{ text: 'old', status: 'pending' }])]),
				toolResult('a', '[ ] old'),
			];
			kernel.ctx.sessions.save(session);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [{ text: 'old', status: 'pending' }]);

			kernel.ctx.sessions.truncate(session.id, 1);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [], 'the cut cannot leave the old cache behind');
		} finally {
			await kernel.dispose();
		}
	});

	test('New list survives recovery and a later todo_write defines the fresh list', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			session.transcript = [
				{ role: 'user', content: 'old task' },
				todoMessage([todoCall('a', [{ text: 'old', status: 'completed' }])]),
				toolResult('a', '[x] old'),
			];
			kernel.ctx.sessions.save(session);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [{ text: 'old', status: 'completed' }]);

			assert.strictEqual(kernel.ctx.agent.clearTodos(session.id), true);
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), []);
			const cleared = kernel.ctx.sessions.get(session.id)!;
			assert.strictEqual(cleared.todoResetAt, cleared.transcript.length);

			cleared.transcript.push(
				todoMessage([todoCall('b', [{ text: 'fresh', status: 'in_progress' }])]),
				toolResult('b', '[>] fresh'),
			);
			kernel.ctx.sessions.save(cleared);
			kernel.ctx.agent.invalidateTodos(session.id);
			assert.deepStrictEqual(
				kernel.ctx.agent.todos(session.id),
				[{ text: 'fresh', status: 'in_progress' }],
				'recovery starts at the New list marker, so the old list stays gone',
			);
		} finally {
			await kernel.dispose();
		}
	});

	test('reused synthetic call ids are matched inside their own round', () => {
		const transcript: Message[] = [
			todoMessage([todoCall('call_0', [{ text: 'earlier', status: 'pending' }])]),
			toolResult('call_0', '[ ] earlier'),
			{ role: 'user', content: 'again' },
			todoMessage([todoCall('call_0', [{ text: 'later', status: 'completed' }])]),
			toolResult('call_0', 'Error: denied by the approval surface'),
		];
		assert.deepStrictEqual(
			todosFromTranscript(transcript),
			[{ text: 'earlier', status: 'pending' }],
			'the denied call does not borrow the earlier round’s success',
		);
		transcript[4] = toolResult('call_0', '[x] later');
		assert.deepStrictEqual(
			todosFromTranscript(transcript),
			[{ text: 'later', status: 'completed' }],
			'the later round still replaces the list when its own call succeeds',
		);
	});

	test('an empty items array is a cleared list, not a missing one', () => {
		const transcript: Message[] = [
			todoMessage([todoCall('a', [{ text: 'done', status: 'completed' }])]),
			toolResult('a', '[x] done'),
			todoMessage([todoCall('b', [])]),
			toolResult('b', '(todo list cleared)'),
		];
		assert.deepStrictEqual(todosFromTranscript(transcript), []);
	});

	test('a hand-edited list is sanitized before it reaches the footer', () => {
		assert.strictEqual(sanitizeTodos('nope'), undefined);
		assert.deepStrictEqual(sanitizeTodos([]), []);
		assert.strictEqual(sanitizeTodos([{ text: '', status: 'pending' }]), undefined, 'an unusable list cannot clear a live one');
		assert.deepStrictEqual(
			sanitizeTodos([
				{ text: '  one\n two  ', status: 'completed' },
				{ text: '', status: 'pending' },
				{ text: 'two', status: 'not-a-status' },
				{ text: 3, status: 'pending' },
			]),
			[
				{ text: 'one two', status: 'completed' },
				{ text: 'two', status: 'pending' },
			],
		);
		const long = sanitizeTodos([{ text: 'x'.repeat(500), status: 'pending' }]);
		assert.strictEqual(long?.[0]?.text.length, 201, '200 characters plus the ellipsis');
		const many = sanitizeTodos(Array.from({ length: 60 }, (_, index) => ({ text: `t${index}`, status: 'pending' })));
		assert.strictEqual(many?.length, 50, 'the persisted list is bounded');
	});

	test('a fresh agent reads the list back from the session transcript', async () => {
		const kernel = await createTestKernel();
		try {
			const session = kernel.ctx.sessions.create(kernel.ctx.agent.policyFor(), 'reload-todos');
			session.transcript.push(
				{ role: 'user', content: 'go', at: 1 },
				todoMessage([todoCall('a', [{ text: 'kept', status: 'pending' }])]),
				toolResult('a', '[ ] kept'),
				todoMessage([todoCall('b', [{ text: 'denied', status: 'completed' }])]),
				toolResult('b', 'Error: denied by the approval surface'),
			);
			kernel.ctx.sessions.save(session);
			// Nothing wrote this process's map: this is the first read after a window reload.
			assert.deepStrictEqual(kernel.ctx.agent.todos(session.id), [{ text: 'kept', status: 'pending' }]);
		} finally {
			await kernel.dispose();
		}
	});

	test('a real turn leaves a transcript a reloaded host can rebuild the list from', async () => {
		const kernel = await createTestKernel({ config: { mode: 'aw', approval: 'universal_accept' } });
		let reloaded: Awaited<ReturnType<typeof createTestKernel>> | undefined;
		try {
			await kernel.ctx.plugin(todoTools);
			let requests = 0;
			useFakeModel(kernel, {
				name: 'todo-persist',
				async chat() {
					requests += 1;
					if (requests === 1) {
						return { ...reply(''), toolCalls: [todoCall('w1', [{ text: 'ship the fix', status: 'completed' }])] };
					}
					return reply('Done.');
				},
			});
			const session = kernel.ctx.sessions.ensureActive(kernel.ctx.agent.policyFor());
			await kernel.ctx.agent.runTurn({ text: 'go', sessionId: session.id, surface: 'test' });
			const file = JSON.parse(readFileSync(join(kernel.host.storage.sessions, `${session.id}.json`), 'utf8')) as {
				todos?: unknown;
			};
			assert.strictEqual(file.todos, undefined, 'the list is not a second source of truth on disk');

			// A second kernel is the window reload: same session file, empty Agent memo.
			reloaded = await createTestKernel();
			assert.deepStrictEqual(reloaded.ctx.sessions.list(), [], 'the reloaded host starts with no chat of its own');
			copyFileSync(
				join(kernel.host.storage.sessions, `${session.id}.json`),
				join(reloaded.host.storage.sessions, `${session.id}.json`),
			);
			assert.deepStrictEqual(reloaded.ctx.agent.todos(session.id), [{ text: 'ship the fix', status: 'completed' }]);
		} finally {
			await reloaded?.dispose();
			await kernel.dispose();
		}
	});
});

suite('Idle chat panel', () => {
	test('a replay re-attaches only when the host says the chat is running', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		const render = guest.slice(guest.indexOf('function renderTurns('), guest.indexOf('/** Registers a drawn turn'));
		assert.match(render, /function renderTurns\(list, sessionId, summary, page, runningHere\)/);
		assert.match(render, /if \(runningHere && lastTurn && lastTurn\.live\) \{\s*resumeLive\(lastTurn\);/);
		assert.ok(!/\brunningSession\b/.test(render), 'the guest cannot re-arm a drawn turn from stale memory');
		const turns = guest.slice(guest.indexOf("case 'turns':"), guest.indexOf("case 'summary':"));
		assert.match(turns, /message\.running === true/);
		const state = guest.slice(guest.indexOf('function renderState()'), guest.indexOf('/** The pending or reviewed changes'));
		assert.match(state, /renderTurns\(turns, state && state\.sessionId, summaryInfo, pageInfo, false\)/);
		assert.match(state, /runningSession = state\.running \? state\.runningSessionId \|\| runningSession : null;/);
		const end = guest.slice(guest.indexOf("case 'turn-end':"), guest.indexOf("case 'addReference':"));
		assert.match(end, /!live\.turn\.sessionId/);

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const published = panel.slice(panel.indexOf('const publishTurns ='), panel.indexOf('/** A subagent'));
		assert.match(published, /running: session !== undefined && sessionRunning\(session\.id\)/);
		const history = panel.slice(panel.indexOf('const history = '), panel.indexOf('/** The turn that just finished'));
		assert.match(history, /sessionId: session\.id/);
	});

	test('a mid-turn summary cannot fold the live turn', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		// A live turn has no transcript boundary; inventing one let updateSummaryDetails treat it
		// as covered and hide it (with its approval/question cards) under "Show original messages".
		const begin = guest.slice(guest.indexOf('function beginTurn('), guest.indexOf('function paint('));
		assert.doesNotMatch(begin, /at: 0\b/, 'a live turn has no transcript boundary to be covered');

		const details = guest.slice(guest.indexOf('function updateSummaryDetails('), guest.indexOf('function renderLoadOlder('));
		assert.match(details, /if \(summary && Number\.isFinite\(turn\.at\) && turn\.at <= covers\)\s*\{/);

		// The boundary the host reports at turn-end is what lets a later summary fold a settled turn.
		const end = guest.slice(guest.indexOf('function endTurn('), guest.indexOf('approvals */'));
		assert.match(end, /if \(Number\.isFinite\(message\.at\)\) \{\s*turn\.at = message\.at;/);

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const settled = panel.slice(panel.indexOf('const settledTurn ='), panel.indexOf('/** The transcript each panel'));
		assert.match(settled, /at\?: number/);
		assert.match(settled, /at: last\.at/, 'turn-end carries the settled transcript boundary');
	});

	test('streaming events stay in the chat that owns the turn', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');

		// A new chat must not receive the tool output of a turn still running in another chat.
		const token = panel.slice(panel.indexOf("ctx.on('agent/token'"), panel.indexOf("ctx.on('agent/reasoning'"));
		assert.match(token, /postForSession\(ref\.sessionId, \{ type: 'text'/);
		const reasoning = panel.slice(panel.indexOf("ctx.on('agent/reasoning'"), panel.indexOf("// A new turn may rewrite"));
		assert.match(reasoning, /postForSession\(ref\.sessionId, \{ type: 'reasoning'/);
		const toolStart = panel.slice(panel.indexOf("ctx.on('agent/tool-start'"), panel.indexOf("ctx.on('agent/tool-result'"));
		assert.match(toolStart, /postForSession\(ref\.sessionId, \{[\s\S]*?type: 'tool-start'/);
		const toolResult = panel.slice(panel.indexOf("ctx.on('agent/tool-result'"), panel.indexOf("ctx.on('agent/attachments'"));
		assert.match(toolResult, /postForSession\(ref\.sessionId, \{[\s\S]*?type: 'tool-result'/);
		assert.match(toolResult, /activeSession\(ref\.sessionId\)/);
		const attachments = panel.slice(panel.indexOf("ctx.on('agent/attachments'"), panel.indexOf("ctx.on('agent/notice'"));
		assert.match(attachments, /postForSession\(ref\.sessionId, \{[\s\S]*?type: 'attachments'/);
		const notice = panel.slice(panel.indexOf("ctx.on('agent/notice'"), panel.indexOf("ctx.on('agent/estimate'"));
		assert.match(notice, /postForSession\(ref\.sessionId, \{ type: 'notice'/);
		const subagent = panel.slice(panel.indexOf("ctx.on('agent/subagent-start'"), panel.indexOf('// A turn this surface'));
		assert.match(subagent, /postForSession\(ref\.sessionId, \{ type: 'subagent-start'/);
		assert.match(panel, /type: 'summary', sessionId: session\.id/);

		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		assert.match(guest, /function foreignSession\(message\)/);
		assert.match(guest, /message\.sessionId !== state\.sessionId/);
		const result = guest.slice(guest.indexOf('function toolResult(message)'), guest.indexOf('function endTurn(message)'));
		assert.match(result, /if \(foreignSession\(message\)\) \{\s*return;/);
		assert.ok(
			result.indexOf('foreignSession(message)') < result.indexOf('addNotice(message.output'),
			'a foreign tool result never becomes a notice in the new chat',
		);
		assert.match(guest, /case 'turn-start':[\s\S]*?if \(foreignSession\(message\)\)/);
		assert.match(guest, /case 'turn-end':[\s\S]*?if \(foreignSession\(message\)\)/);
		assert.match(guest, /case 'turns':[\s\S]*?if \(foreignSession\(message\)\)/);
	});

	test('the todo footer offers a new list and does not hide items after six', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(guest, /todos-new/);
		assert.match(guest, /type: 'resetTodos'/);
		assert.doesNotMatch(guest, /list\s*\.slice\(0,\s*6\)/, 'expanded todos are not capped at six');
		assert.match(css, /#todos-list\s*\{[\s\S]*?max-height/);
		assert.match(panel, /id="todos-new"/);
		assert.match(panel, /case 'resetTodos'/);
	});

	test('a quiet reply is a card that outlives the redraws', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		// The reply is nowhere in the transcript, so it must be remembered per chat and drawn again
		// after every repaint of #messages — the redraw is what used to erase it.
		assert.ok(guest.includes('const quietReplies = new Map()'), 'each chat keeps its quiet history');
		assert.match(guest, /function renderQuietReplies\(sessionId\)/);
		const render = guest.slice(guest.indexOf('function renderTurns('), guest.indexOf('/** Registers a drawn turn'));
		assert.match(render, /renderQuietReplies\(sessionId\)/, 'a transcript redraw draws the quiet history again');
		assert.match(guest, /case 'quiet-reply':/);
		// The quiet turn's bubble was never a turn of the chat: it is dropped, and no resync follows.
		const end = guest.slice(guest.indexOf("case 'turn-end':"), guest.indexOf("case 'addReference':"));
		assert.match(end, /message\.quiet === true/);
		assert.match(end, /dropQuietTurn\(\)/);
		const drop = guest.slice(guest.indexOf('function dropQuietTurn('), guest.indexOf('function endTurn('));
		assert.doesNotMatch(drop, /requestResync/);
		assert.match(drop, /turns = turns\.filter\(/, 'the quiet bubble leaves no seat in the guest transcript');

		// The bubble showed the process behind the answer — its thoughts and the tools it ran — but the
		// transcript never holds either. They are harvested before it goes, and the card draws them.
		assert.ok(guest.includes('const pendingQuiet = new Map()'), 'the steps of the dropped bubble wait for their reply');
		assert.match(guest, /function keptQuietSteps\(/, 'a quiet turn keeps its thoughts and the calls it made');
		assert.match(drop, /pendingQuiet\.set\(/, 'the bubble is harvested before it is dropped');
		const card = guest.slice(guest.indexOf('function quietCard('), guest.indexOf('function renderQuietReplies('));
		assert.match(card, /stepEl\(step, false\)/, 'the card draws its steps with the turn renderer');
		assert.match(card, /paintTimer\(step, false, now\)/, 'and settles their timers, since a card is a snapshot');
		const quiet = guest.slice(guest.indexOf("case 'quiet-reply':"), guest.indexOf("case 'addReference':"));
		assert.match(quiet, /pendingQuiet\.get\(id\)/, 'the reply is drawn with the steps that produced it');

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		const deliver = panel.slice(panel.indexOf('const deliver ='), panel.indexOf('const refreshState ='));
		assert.match(deliver, /trigger === 'quiet'[\s\S]*?type: 'quiet-reply'/);
		const rewrote = panel.slice(panel.indexOf('const rewrote ='), panel.indexOf('const deliver ='));
		assert.match(rewrote, /!== 'quiet'/, 'a quiet turn writes nothing, so it repaints nothing');
		const history = panel.slice(panel.indexOf('const history = '), panel.indexOf('const settledTurn ='));
		assert.match(history, /run\.trigger !== 'quiet'/, 'a redraw cannot re-arm a transcript turn for quiet');
		assert.ok(
			(panel.match(/quiet: true/g) || []).length >= 2,
			'both runners tell the guest the turn-end belongs to a quiet turn',
		);

		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.ok(css.includes('.msg.quiet-reply'), 'the card has a style of its own');
		assert.ok(css.includes('.msg.quiet-reply .quiet-steps'), 'and its steps are spaced like a turn');
	});

	test('quiet replies are stored as a history on the session and rehydrated after a reload', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		// The host's session holds the authoritative history; `turns` hands it back to a reloaded guest.
		const turns = guest.slice(guest.indexOf("case 'turns':"), guest.indexOf("case 'summary':"));
		assert.match(turns, /message\.quietReplies/, 'the transcript payload carries the persisted history');
		assert.match(turns, /quietReplies\.set\(id, Array\.isArray\(message\.quietReplies\)/, 'a reload draws it, empty history included');
		const quiet = guest.slice(guest.indexOf("case 'quiet-reply':"), guest.indexOf("case 'quiet-dismissed':"));
		assert.match(quiet, /Array\.isArray\(message\.steps\)/, 'the host trace wins over the live harvest');
		assert.match(quiet, /pendingQuiet\.get\(id\)/, 'and the bubble harvest stays as the fallback');
		assert.match(quiet, /entry\.id !== replyId/, 'a card already carried by `turns` is replaced, not duplicated');
		assert.match(quiet, /anchor: Number\(message\.anchor\)/, 'the live reply brings its place into the history');
		assert.match(quiet, /renderQuietReplies\(id\)/, 'the whole history is redrawn');
		assert.match(guest, /type: 'quiet-dismiss', sessionId: id, id: entry\.id/, 'Dismiss asks the host to forget one stored card');
		const dismissed = guest.slice(guest.indexOf("case 'quiet-dismissed':"), guest.indexOf("case 'compaction':"));
		assert.match(dismissed, /message\.id/, 'the broadcast names the card it removed');
		assert.match(dismissed, /renderQuietReplies\(id\)/);

		// The card is drawn where the quiet turn happened: before the first turn past its anchor, or
		// inside the folded originals when a summary covers that boundary.
		const place = guest.slice(guest.indexOf('function placeQuietCard('), guest.indexOf('function renderQuietReplies('));
		assert.match(place, /child\._turn && child\._turn\.at\) > anchor/, 'the first turn past the anchor is the boundary');
		assert.match(place, /holder\.insertBefore\(el, next \|\| null\)/, 'the card is inserted there, not appended to #messages');
		assert.match(place, /\.summary-originals/, 'a covered card goes into the folded originals');
		assert.match(place, /anchor > 0 && anchor <= covers/, 'with the same coverage test the turns use');
		const draw = guest.slice(guest.indexOf('function renderQuietReplies('), guest.indexOf('/* ------------------------------------------------------------------ turns */'));
		assert.match(draw, /placeQuietCard\(el, entry\)/, 'every redraw puts each card back at its boundary');
		assert.match(draw, /classList\.add\('no-anim'\)/, 'a rebuild is not an arrival');
		const fold = guest.slice(guest.indexOf('function updateSummaryDetails('), guest.indexOf('function renderLoadOlder('));
		assert.match(fold, /renderQuietReplies\(state && state\.sessionId\)/, 'a fold takes the covered cards with its turns');
		const summary = guest.slice(guest.indexOf('function updateSummary('), guest.indexOf('function prependTurns('));
		assert.match(summary, /renderQuietReplies\(state && state\.sessionId\)/, 'dropping a summary draws back the cards it took');
		const prepend = guest.slice(guest.indexOf('function prependTurns('), guest.indexOf('function renderTurns('));
		assert.match(prepend, /renderQuietReplies\(state && state\.sessionId\)/, 'a loaded page re-places the cards it moved');

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /quietTrace: QuietTrace \| null/);
		assert.match(panel, /const quietTraceFor = /);
		assert.match(panel, /const finishQuietTrace = /);
		assert.match(panel, /quietReplies: quietRepliesPayload\(session\)/, 'publishTurns rehydrates the history');
		assert.match(panel, /addQuietReply\(turnSession/, 'the send runner appends its reply');
		assert.match(panel, /addQuietReply\(session\.id/, 'the generate runner appends its reply');
		assert.match(panel, /steps: quietSteps\?\.map/, 'the live reply carries the host trace too');
		assert.match(panel, /case 'quiet-dismiss':/, 'a dismiss deletes one stored card');
		assert.match(panel, /dismissQuietReply\(id, replyId\)/);
		assert.match(panel, /type: 'quiet-dismissed', sessionId: id, id: replyId/, 'the broadcast names the card');
		assert.match(panel, /anchor: reply\.anchor/, 'publishTurns hands the place back with the history');
		assert.match(panel, /id: stored\.id, anchor: stored\.anchor/, 'a live reply carries the stored anchor too');

		const sessions = readFileSync(join(root, 'src', 'services', 'sessions.ts'), 'utf8');
		assert.match(sessions, /quietReplies\?: QuietReply\[\]/);
		assert.match(sessions, /addQuietReply\(id: string/);
		assert.match(sessions, /dismissQuietReply\(id: string, replyId: string\)/);
		assert.match(sessions, /sanitizeQuietReply\(/);
		assert.match(sessions, /sanitizeQuietReplies\(/);
		assert.match(sessions, /sanitizeQuietImages\(/);
		assert.match(sessions, /quietReplies: sanitizeQuietReplies/, 'a stored history is sanitised on load');
		assert.match(sessions, /quietReply: _legacyQuiet/, 'the single-card build is migrated');
		assert.match(sessions, /quietReplies: undefined/, 'a fork starts without the source history');
		const attachments = sessions.slice(sessions.indexOf('attachmentIds(): Set<string>'), sessions.indexOf('private sweepAttachments'));
		assert.match(attachments, /session\.quietReplies/, 'quiet images are kept alive for the sweep');
		assert.match(sessions, /anchor: number/, 'the card names its place in the chat');
		assert.match(sessions, /sanitizeQuietReply\(reply, session\.transcript\.length, randomUUID\(\)\)/, 'the service writes the anchor itself');
		assert.match(sessions, /sanitizeQuietReplies\(session\.quietReplies, transcript\.length, _legacyQuiet\)/, 'a stored anchor is read against the transcript it names');
		assert.match(sessions, /Math\.min\(raw\.anchor, transcriptLength\)/, 'a position past the transcript is clamped to its end');
		assert.match(sessions, /return replies\.length \? replies : undefined;/, 'every stored card survives a reload');
		assert.match(sessions, /session\.quietReplies = \[\.\.\.\(session\.quietReplies \?\? \[\]\), clean\];/, 'a new card is appended, never trimmed');
		assert.doesNotMatch(sessions, /MAX_QUIET_REPLIES/, 'the history is not capped: a card is never dropped for being old');
	});

	test('the todo head folds the chips without losing its own state', () => {
		const root = join(__dirname, '..', '..');
		const guest = readFileSync(join(root, 'resources', 'chat.js'), 'utf8');
		const render = guest.slice(guest.indexOf('function renderTodos()'), guest.indexOf('/* ------------------------------------------------------------------ inbound messages */'));
		assert.match(render, /todosTitle\.textContent = 'Todos ' \+ done \+ '\/' \+ list\.length/);
		assert.match(render, /todosList\.hidden = !todosOpen/, 'the chips fold under the head');
		assert.match(render, /todosToggle\.setAttribute\('aria-expanded', String\(todosOpen\)\)/);
		assert.match(render, /oneLine\(todo\.text, 120\)/, 'a long todo cannot stretch the footer');
		assert.doesNotMatch(render, /todosEl\.innerHTML|node\.innerHTML/, 'the toggle node survives a repaint');
		assert.match(guest, /todosToggle\.addEventListener\('click', \(\) => \{\s*todosOpen = !todosOpen;/);
		assert.match(guest, /localStorage\.setItem\(TODOS_FOLDED_KEY/);

		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		assert.match(panel, /<button id="todos-toggle" type="button" aria-expanded="true"/);
		assert.match(panel, /<button id="todos-new"/);
		assert.match(panel, /<div id="todos-list"><\/div>/);

		const css = readFileSync(join(root, 'resources', 'chat.css'), 'utf8');
		assert.match(css, /#todos-list \{[\s\S]*?display: flex;/);
		assert.match(css, /#todos-list \{[\s\S]*?max-height/);
	});

	test('a wake turn repaints the chat it wrote, without waiting for a reload', () => {
		const root = join(__dirname, '..', '..');
		const panel = readFileSync(join(root, 'src', 'ui', 'chat-panel.ts'), 'utf8');
		// A wake turn runs with `surface: 'system'`: the guest never sees its events, and the transcript
		// only grew — which the repaint heuristic reads as "this guest watched it". It can also end
		// while the user's next prompt is preempting it, after `send()` has already set `running`, so a
		// `running` check at turn-end would silence the only path that draws its card and steps.
		const handler = panel.slice(
			panel.indexOf("ctx.on('agent/turn-end'"),
			panel.indexOf('// The task board belongs to the root chat'),
		);
		assert.ok(handler.length > 0, 'the panel listens for the end of a turn it did not start');
		assert.match(handler, /repaintsAfterForeignTurn\(\{/, 'the decision is the surface and the chat, never the runner');
		assert.match(handler, /ownSurface: SURFACE/, 'its own turn was streamed: no replay');
		assert.match(handler, /resyncEveryone\(\)/, 'the settle of a foreign turn hands the chat back');
		assert.doesNotMatch(handler, /running && runningSessionId/, 'a preempting user turn must not swallow the wake turn');
		assert.match(panel, /const resyncEveryone = \(\): void => \{\s*published\.clear\(\);\s*refresh\(\);/, 'every guest takes the chat again');
		// The preemption window: `send()` marks its turn running before `runTurn` preempts the wake turn,
		// so a `running` guard at turn-end sees the panel's own turn and skips the replay.
		assert.ok(
			panel.indexOf('runs.set(session.id, run)') < panel.indexOf('ctx.agent.runTurn'),
			'the run is registered before runTurn preempts a notification turn',
		);
		assert.ok(
			panel.indexOf('run.pendingPrompt = {') < panel.indexOf('ctx.agent.runTurn'),
			'the pending prompt rides the repaint as the live turn',
		);
	});
});
