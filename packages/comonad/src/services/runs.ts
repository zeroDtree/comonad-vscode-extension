// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { Service, type Context } from 'cordis';
import { buildVerifierPrompt, buildWorkerTaskPrompt } from '../lib/agent-prompts';
import { parseAgentEnvelope } from '../lib/agent-output';
import { effectiveCapabilities, roleRisk } from '../lib/agents';
import { mergeEvidence } from '../lib/agent-evidence';
import { KeyedMutex } from '../lib/locks';
import { planRules } from '../lib/plan-rules';
import {
	CLAIM_RELEASED,
	CLAIM_STALE_MS,
	MAX_INBOX,
	MAX_RUN_HISTORY,
	STOPPED_BY_USER,
	boundedOutcome,
	decisiveEvidence,
	isActiveRun,
	isActiveTask,
	isTerminalRun,
	mergeInbox,
	newBatchId,
	newRunId,
	noticeCard,
	noticeDigest,
	noticeText,
	notificationFor,
	outcomeReport,
	pageReport,
	parseWorkerReport,
	verifierReportCheck,
	waitCheck,
	writesOverlap,
	type WaitCheck,
} from '../lib/runs';
import {
	blockedBy,
	boardOf,
	formatBoard,
	mapReportedCriteria,
	readyNodes,
	type PersistedOutcome,
	type RunNotification,
	type TaskBoard,
	type TaskBoardRun,
	type TaskGraph,
	type TaskGraphAccess,
	type TaskNode,
	type TaskResult,
	type TaskRun,
	type TaskVerificationCheck,
} from '../lib/task-graph';
import { clampResumeBudget, type BudgetInput } from '../lib/budget';
import type { AgentSpawnOutcome, Capability, SessionPolicy } from '../lib/types';
import type { Session } from './sessions';
import type { ChildParent } from './agent';

/**
 * The durable orchestration engine. `Orchestrator` owns graph transitions; this service owns the
 * queue, child lifetimes, scheduling, verification runs, completion notices and recovery.
 */

declare module 'cordis' {
	interface Context {
		runs: Runs;
	}
}

export type WaitUntil = 'settled' | 'verified';

export interface DelegateOptions {
	callId?: string;
}

export interface RunHandle {
	taskId: string;
	runId: string;
	status: string;
	childSessionId?: string;
	queuePosition?: number;
}

export interface WaitOptions {
	mode?: 'any' | 'all';
	until?: WaitUntil;
	timeoutMs?: number;
}

export interface WaitResult {
	timedOut: boolean;
	elapsedMs: number;
	check: WaitCheck;
	handles: RunHandle[];
	board: string;
	details: string;
}

const DISPATCH_NOTE =
	'Background runs started. Do not wait, poll, or inspect results. Write one short sentence naming what was dispatched and end the turn. A runtime task update will start a later turn when something settles.';
const DISPATCH_INBOX_NOTE =
	'Background runs started. Do not wait, poll, or inspect results. Write one short sentence naming what was dispatched and end the turn. Completion notices stay in the task inbox for the next user turn.';
const MAX_WAIT_MS = 600_000;
const DEFAULT_WAIT_MS = 60_000;
const MAX_NOTIFICATION_TURNS = 16;
const NOTIFICATION_DELAY_MS = 500;

export class Runs extends Service {
	static inject = ['agent', 'orchestrator', 'sessions', 'settings', 'catalog', 'tools', 'mailbox', 'audit', 'log'];

	/**
	 * How long a settled notice waits before it may take the chat: a user prompt gets the first
	 * chance. 500ms in production; a test seam, so a timing test asserts debounce periods instead
	 * of sleeping through the real one.
	 */
	notificationDelayMs = NOTIFICATION_DELAY_MS;

	private readonly bootId = randomUUID();
	private readonly active = new Set<string>();
	private readonly queues = new Map<string, string[]>();
	private readonly controllers = new Map<string, AbortController>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private readonly commandLocks = new KeyedMutex();
	private readonly notifying = new Set<string>();
	private readonly notificationTimers = new Map<string, NodeJS.Timeout>();
	private readonly turnSnapshots = new Map<string, { ids: Set<string>; trigger?: string }>();
	/** One mutable session object per root while a run settles across a turn boundary. */
	private readonly sessionCache = new Map<string, Session>();
	private rootCursor = 0;
	private disposed = false;
	private recovering = false;

	constructor(ctx: Context) {
		super(ctx, 'runs');
		ctx.effect(() => () => {
			this.disposed = true;
			this.shutdown();
		});
		ctx.on('agent/turn-end', (ref, detail) => {
			const snapshot = this.turnSnapshots.get(ref.sessionId);
			this.turnSnapshots.delete(ref.sessionId);
			if (detail?.stopped) {
				this.pauseNotifications(ref.sessionId);
				return;
			}
			// A user turn saw the unread notices in its prompt; consume exactly those. Notices that
			// arrive during the turn stay unread and can wake the next notification turn.
			if (snapshot && snapshot.trigger !== 'notification') {
				this.markNotificationsRead(ref.sessionId, snapshot.ids);
			}
			this.scheduleNotification(ref.sessionId);
		});
		ctx.on('agent/turn-start', (ref) => {
			this.sessionCache.delete(ref.sessionId);
			const trigger = this.ctx.agent.runningTrigger(ref.sessionId);
			if (trigger !== 'notification') {
				this.clearNotificationsPause(ref.sessionId);
				this.resetNotificationTurns(ref.sessionId);
			}
			const session = this.session(ref.sessionId);
			const ids = new Set((session?.inbox ?? []).filter((item) => !item.readAt).map((item) => item.id));
			this.turnSnapshots.set(ref.sessionId, { ids, ...(trigger ? { trigger } : {}) });
		});
		ctx.on('sessions/deleted', (id) => {
			this.sessionCache.delete(id);
			void this.cancelRoot(id, 'the chat was deleted');
		});
		// Recovery reads persisted sessions; defer it until every service is mounted.
		setTimeout(() => {
			if (!this.disposed) {
				void this.recoverAll().catch((error) => {
					this.ctx.log.message(`orchestration recovery: ${error instanceof Error ? error.message : String(error)}`);
				});
			}
		}, 0);
	}

	/** A persistent graph accessor for work that outlives the turn that started it. */
	access(rootSessionId: string): TaskGraphAccess {
		return {
			sessionId: rootSessionId,
			turn: this.session(rootSessionId)?.taskGraph?.turn ?? 0,
			get: () => this.session(rootSessionId)?.taskGraph,
			set: (graph) => {
				const session = this.session(rootSessionId);
				if (!session) {
					throw new Error(`unknown session ${rootSessionId}`);
				}
				session.taskGraph = graph;
				this.save(session);
			},
		};
	}

	/** Dispatch ready work to the durable background queue; never waits for a result. */
	async delegate(
		access: TaskGraphAccess,
		ids: string[],
		options: DelegateOptions = {},
	): Promise<{ batchId: string; handles: RunHandle[]; note: string }> {
		const root = access.sessionId;
		const graph = access.get();
		if (!graph) {
			throw new Error('no task graph exists; call task_graph first');
		}
		const roles = this.ctx.orchestrator.roles();
		const rules = this.rules(root);
		const batchId = newBatchId(graph);
		const handles: RunHandle[] = [];
		await this.ctx.orchestrator.run(access, async () => {
			for (const id of ids) {
				const node = graph.nodes.find((candidate) => candidate.id === id);
				if (!node) {
					throw new Error(`unknown task ${id}`);
				}
				const active = this.currentRun(root, node.id);
				if (active && isActiveRun(active.status)) {
					handles.push(this.handle(node, active));
					continue;
				}
				if (node.status !== 'pending') {
					throw new Error(`${id} is ${node.status}; only pending or active tasks can be delegated`);
				}
				const role = roles.get(node.role);
				if (!role) {
					throw new Error(`${id}: role ${node.role} is not available`);
				}
				const caps = effectiveCapabilities(role, node.capabilities);
				if (roleRisk(caps) !== node.risk) {
					throw new Error(`${id}: the role's risk changed since the task graph was recorded; replan`);
				}
				const write = rules.writeRefusal(id, caps);
				if (write) {
					throw new Error(write);
				}
				const network = node.network ?? role.network;
				if (network && !this.session(root)?.policy.network) {
					throw new Error(`${id} needs network, but the session has network off`);
				}
				const command = rules.commandRefusal(id, node.acceptance);
				if (command) {
					throw new Error(command);
				}
				const run = this.makeRun(root, node, 'worker', batchId);
				if (ids.length === 1 && options.callId) {
					run.callId = options.callId;
				}
				this.putRun(root, run);
				handles.push(this.handle(node, run));
			}
			const fresh = handles
				.filter((handle) => {
					const run = this.run(root, handle.runId);
					const node = graph.nodes.find((candidate) => candidate.id === handle.taskId);
					return Boolean(run && node && node.status === 'pending' && run.status === 'queued' && !this.queued(root, run.id));
				})
				.map((handle) => ({ id: handle.taskId, runId: handle.runId }));
			if (fresh.length) {
				this.ctx.orchestrator.queue(access, fresh);
				for (const item of fresh) {
					this.enqueue(root, item.runId);
				}
			}
		});
		graph.updatedAt = Date.now();
		access.set(graph);
		this.emit(root);
		void this.pump();
		return {
			batchId,
			handles: this.handles(root, ids),
			note: this.ctx.settings.get().backgroundNotifications ? DISPATCH_NOTE : DISPATCH_INBOX_NOTE,
		};
	}

	/** Continue paused or interrupted work in the background; never waits for a result. */
	async resume(
		access: TaskGraphAccess,
		ids: string[],
		options: { budget?: BudgetInput } = {},
	): Promise<{ handles: RunHandle[]; note: string; notes?: string[] }> {
		const root = access.sessionId;
		const notes: string[] = [];
		const graph = access.get();
		if (!graph) {
			throw new Error('no task graph exists; call task_graph first');
		}
		const handles: RunHandle[] = [];
		const verificationIds: string[] = [];
		await this.ctx.orchestrator.run(access, async () => {
			const fresh: Array<{ id: string; runId: string }> = [];
			for (const id of ids) {
				const node = graph.nodes.find((candidate) => candidate.id === id);
				if (!node) {
					throw new Error(`unknown task ${id}`);
				}
				if (node.status !== 'paused' && node.status !== 'interrupted') {
					throw new Error(`${id} is ${node.status}, not paused or interrupted`);
				}
				if (node.resumes >= node.maxResumes) {
					throw new Error(`${id} has spent its ${node.maxResumes} resumes; replan with a new definition or id`);
				}
				const role = this.ctx.orchestrator.roles().get(node.role);
				if (!role) {
					throw new Error(`${id}: role ${node.role} is not available`);
				}
				const caps = effectiveCapabilities(role, node.capabilities);
				if (roleRisk(caps) !== node.risk) {
					throw new Error(`${id}: the role's risk changed since the task graph was recorded; replan`);
				}
				const resumeRules = this.rules(root);
				const refusal = resumeRules.writeRefusal(id, caps) ?? resumeRules.commandRefusal(id, node.acceptance);
				if (refusal) {
					throw new Error(refusal);
				}
				if ((node.network ?? role.network) && !this.session(root)?.policy.network) {
					throw new Error(`${id} needs network, but the session has network off`);
				}
				const phase = node.status === 'interrupted' ? node.interrupted?.phase : undefined;
				if (phase === 'verification') {
					// The worker result is already durable; a new verifier run is enough.
					node.status = 'verifying';
					node.interrupted = undefined;
					access.set(graph);
					verificationIds.push(node.id);
					continue;
				}
				const run = this.makeRun(root, node, 'worker', undefined);
				run.resume = node.resumes + 1;
				run.resumeReason = node.status === 'interrupted' ? 'interrupted' : 'paused';
				if (node.subagentSessionId) {
					run.childSessionId = node.subagentSessionId;
				}
				const adjusted = clampResumeBudget(node.rejection?.budget?.limits, options.budget ?? node.budget);
				run.budget = adjusted.budget;
				if (adjusted.clamped.length && adjusted.budget) {
					notes.push(
						`Resume budgets raised: ${adjusted.clamped
							.map((dimension) => `${dimension} ${options.budget?.[dimension] ?? 0} -> ${adjusted.budget![dimension] ?? 0}`)
							.join(', ')}`,
					);
				}
				this.putRun(root, run);
				fresh.push({ id, runId: run.id });
				handles.push(this.handle(node, run));
			}
			if (fresh.length) {
				this.ctx.orchestrator.requeue(access, fresh);
				for (const item of fresh) {
					this.enqueue(root, item.runId);
				}
			}
		});
		for (const id of verificationIds) {
			await this.enqueueVerifiers(root, id);
			const node = access.get()?.nodes.find((candidate) => candidate.id === id);
			const active = this.currentRun(root, id);
			if (node && active) {
				handles.push(this.handle(node, active));
			}
		}
		const graphAfter = access.get();
		if (graphAfter) {
			graphAfter.updatedAt = Date.now();
			access.set(graphAfter);
		}
		this.emit(root);
		void this.pump();
		return {
			handles: this.handles(root, ids),
			note: this.ctx.settings.get().backgroundNotifications ? DISPATCH_NOTE : DISPATCH_INBOX_NOTE,
			...(notes.length ? { notes } : {}),
		};
	}

	/** The chat's Resume control: the `resume` tool's guards, without the model in between. */
	async resumeTask(rootSessionId: string, id: string): Promise<void> {
		await this.resume(this.access(rootSessionId), [id]);
	}

	async wait(rootSessionId: string, ids: string[], options: WaitOptions = {}, signal?: AbortSignal): Promise<WaitResult> {
		const startedAt = Date.now();
		const mode = options.mode ?? 'all';
		const until = options.until ?? 'verified';
		const timeoutMs = options.timeoutMs === 0 ? 0 : Math.min(MAX_WAIT_MS, Math.max(1, options.timeoutMs ?? DEFAULT_WAIT_MS));
		const check = (): WaitCheck => {
			const graph = this.session(rootSessionId)?.taskGraph;
			const runs = Object.values(this.session(rootSessionId)?.runs ?? {});
			return waitCheck(graph?.nodes ?? [], runs, ids, mode, until);
		};
		const current = check();
		if (current.met) {
			return this.waitResult(rootSessionId, current, startedAt, false);
		}
		return new Promise<WaitResult>((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			let done = false;
			const finish = (timedOut: boolean): void => {
				if (done) {
					return;
				}
				done = true;
				if (timer) {
					clearTimeout(timer);
				}
				signal?.removeEventListener('abort', abort);
				this.waiters.get(rootSessionId)?.delete(wake);
				resolve(this.waitResult(rootSessionId, check(), startedAt, timedOut));
			};
			const wake = (): void => {
				if (check().met) {
					finish(false);
				}
			};
			const abort = (): void => finish(false);
			const set = this.waiters.get(rootSessionId) ?? new Set<() => void>();
			set.add(wake);
			this.waiters.set(rootSessionId, set);
			if (signal?.aborted) {
				finish(false);
				return;
			}
			signal?.addEventListener('abort', abort, { once: true });
			if (timeoutMs > 0) {
				timer = setTimeout(() => finish(true), timeoutMs);
			}
		});
	}

	/** Cancel selected nodes, or every active run in the chat. No automatic sibling abort exists. */
	async cancel(rootSessionId: string, ids: string[] | undefined, reason: string): Promise<RunHandle[]> {
		const access = this.access(rootSessionId);
		const session = this.session(rootSessionId);
		if (!session?.taskGraph) {
			return [];
		}
		const targets = ids?.length
			? ids
			: session.taskGraph.nodes.filter((node) => isActiveTask(node.status)).map((node) => node.id);
		await this.ctx.orchestrator.run(access, async () => {
			for (const id of targets) {
				const node = session.taskGraph?.nodes.find((candidate) => candidate.id === id);
				if (!node) {
					continue;
				}
				for (const run of Object.values(session.runs ?? {})) {
					if (run.nodeId !== id || !isActiveRun(run.status)) {
						continue;
					}
					run.status = 'cancelled';
					run.cancelReason = reason;
					run.finishedAt = Date.now();
					this.controllers.get(run.id)?.abort(new Error(reason));
					this.controllers.delete(run.id);
					this.active.delete(run.id);
					this.dequeue(rootSessionId, run.id);
				}
				if (node.status !== 'accepted' && node.status !== 'rejected') {
					this.ctx.orchestrator.cancel(access, id, reason);
					this.notify(rootSessionId, node, this.currentRun(rootSessionId, id), 'cancelled', reason, { reason });
				}
			}
		});
		this.save(session);
		this.emit(rootSessionId);
		void this.pump();
		return this.handles(rootSessionId, targets);
	}

	async cancelRoot(rootSessionId: string, reason: string): Promise<void> {
		await this.cancel(rootSessionId, undefined, reason);
	}

	/**
	 * A user Stop: interrupt live work so it can be resumed, never discard it. The Orchestrator's
	 * `cancel` is the discard; this is the chat's Stop control. Each interrupted task leaves a task
	 * notice marked `userStopped`, so an idle chat may wake one notification turn — which is told not
	 * to resume it. A run already settling is left alone: its result is durable and the click simply
	 * arrived a moment late.
	 */
	async stop(rootSessionId: string, ids?: string[], reason = STOPPED_BY_USER): Promise<RunHandle[]> {
		const session = this.session(rootSessionId);
		if (!session?.taskGraph) {
			return [];
		}
		// `undefined` means every live task; an empty list means none, never "everything".
		if (ids && !ids.length) {
			return [];
		}
		const named = ids ? new Set(ids) : undefined;
		const targets = session.taskGraph.nodes
			.filter((node) => isActiveTask(node.status) && (!named || named.has(node.id)))
			.map((node) => node.id);
		if (!targets.length) {
			return [];
		}
		const access = this.access(rootSessionId);
		const interrupted: string[] = [];
		await this.ctx.orchestrator.run(access, async () => {
			for (const id of targets) {
				const node = session.taskGraph?.nodes.find((candidate) => candidate.id === id);
				if (!node) {
					continue;
				}
				const runs = Object.values(session.runs ?? {}).filter((run) => run.nodeId === id);
				if (runs.some((run) => run.status === 'settling')) {
					continue;
				}
				interrupted.push(id);
				const phase = node.status === 'verifying' ? 'verification' : 'worker';
				for (const run of runs) {
					if (run.status !== 'queued' && run.status !== 'running') {
						continue;
					}
					run.status = 'interrupted';
					run.cancelReason = reason;
					run.finishedAt = Date.now();
					this.controllers.get(run.id)?.abort(new Error(reason));
					this.controllers.delete(run.id);
					this.active.delete(run.id);
					this.dequeue(rootSessionId, run.id);
				}
				this.ctx.orchestrator.interrupt(access, id, phase, reason);
			}
			// A dependent cannot start behind a stopped task; show it blocked now, without its own wake.
			this.recomputeBlocked(rootSessionId, false);
		});
		// A user stop is a task update like any other: it leaves an inbox notice, and an idle chat may
		// wake one notification turn. `userStopped` is what tells that turn not to resume the task.
		for (const id of interrupted) {
			const node = session.taskGraph?.nodes.find((candidate) => candidate.id === id);
			if (!node) {
				continue;
			}
			this.notify(rootSessionId, node, this.currentRun(rootSessionId, id), 'interrupted', STOPPED_BY_USER, {
				resumable: node.resumes < node.maxResumes,
				userStopped: true,
			});
		}
		this.save(session);
		this.emit(rootSessionId);
		void this.pump();
		return this.handles(rootSessionId, interrupted);
	}

	/** Called after a graph is recorded or revised; auto mode starts all ready work. */
	async afterGraphChange(rootSessionId: string): Promise<void> {
		const access = this.access(rootSessionId);
		const graph = access.get();
		if (!graph) {
			return;
		}
		this.recomputeBlocked(rootSessionId);
		if (graph.mode === 'auto') {
			await this.enqueueReady(rootSessionId);
		}
		this.emit(rootSessionId);
		void this.pump();
	}

	/** Board plus queue/run/inbox state for tools and the UI. */
	board(rootSessionId: string): string {
		const session = this.session(rootSessionId);
		const graph = session?.taskGraph;
		if (!graph) {
			return 'No task graph exists for this chat.';
		}
		return formatBoard(this.boardOf(rootSessionId, graph));
	}

	status(rootSessionId: string): string {
		const session = this.session(rootSessionId);
		const graph = session?.taskGraph;
		if (!graph) {
			return 'No task graph exists for this chat.';
		}
		const unread = (session?.inbox ?? []).filter((item) => !item.readAt).length;
		const queue = this.queues.get(rootSessionId) ?? [];
		const lines = [
			this.board(rootSessionId),
			`Scheduler: ${graph.mode}, concurrency ${this.ctx.settings.get().subagentConcurrency}, active ${this.active.size}, queued ${queue.length}, unread ${unread}`,
		];
		if (queue.length) {
			lines.push('Queue:');
			for (const [index, runId] of queue.entries()) {
				const run = this.run(rootSessionId, runId);
				if (run) {
					lines.push(`- #${index + 1} ${run.id} ${run.kind} ${run.nodeId}`);
				}
			}
		}
		if (unread) {
			lines.push('Inbox:');
			for (const item of (session?.inbox ?? []).filter((entry) => !entry.readAt).slice(-10)) {
				lines.push(`- ${noticeText(item)}`);
			}
		}
		const recent = (session?.inbox ?? []).filter((entry) => entry.readAt).slice(-3);
		if (recent.length) {
			lines.push('Recent:');
			for (const item of recent) {
				lines.push(`- ${noticeText(item)}`);
			}
		}
		return lines.join('\n');
	}

	/**
	 * The worker's own final report for one task, paged. The completion notice carries a clamped
	 * summary; this is the only way the Orchestrator can read the report that was actually written.
	 */
	report(rootSessionId: string, taskId: string, offset?: number, limit?: number): string {
		const session = this.session(rootSessionId);
		const node = session?.taskGraph?.nodes.find((candidate) => candidate.id === taskId);
		if (!node) {
			return `Error: unknown task ${taskId}`;
		}
		const run = this.currentRun(rootSessionId, taskId);
		if (!run) {
			return `No worker run exists for ${taskId}.`;
		}
		const outcome = run.outcome;
		if (!outcome) {
			return `The ${run.kind} run for ${taskId} has not settled yet (${run.status}).`;
		}
		const report = outcomeReport(outcome);
		const page = pageReport(report, offset, limit);
		const stored = outcome.truncated
			? `; stored prefix of ${outcome.reportLength ?? 'a longer'} characters, the child session has the rest`
			: '';
		const parts = [
			`${taskId} (${node.status}) — ${run.kind} ${run.status}; report ${page.total} characters${stored}`,
		];
		if (node.rejection) {
			parts.push(`rejection: ${node.rejection.code}: ${node.rejection.reason}`);
		}
		if (!report) {
			parts.push('The stored report is empty.');
		} else {
			parts.push(`--- ${page.offset}..${page.offset + page.text.length} ---`, page.text);
		}
		if (page.hasMore) {
			parts.push(`--- more: call task_report with offset ${page.offset + page.text.length} ---`);
		}
		return parts.join('\n');
	}

	handles(rootSessionId: string, ids: string[]): RunHandle[] {
		const session = this.session(rootSessionId);
		if (!session?.taskGraph) {
			return [];
		}
		const queue = this.queues.get(rootSessionId) ?? [];
		return ids.flatMap((id) => {
			const node = session.taskGraph?.nodes.find((candidate) => candidate.id === id);
			const run = node ? this.currentRun(rootSessionId, id) : undefined;
			return node && run ? [this.handle(node, run, queue.indexOf(run.id) + 1)] : [];
		});
	}

	// ---------------------------------------------------------------- execution

	async pump(): Promise<void> {
		if (this.disposed) {
			return;
		}
		const limit = this.ctx.settings.get().subagentConcurrency;
		while (this.active.size < limit) {
			const run = this.nextRun();
			if (!run) {
				return;
			}
			this.active.add(run.id);
			this.dequeue(run.rootSessionId, run.id);
			void this.start(run).catch(async (error) => {
				this.active.delete(run.id);
				await this.settle(run, {
					ok: false,
					report: '',
					writes: [],
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
	}

	private async start(source: TaskRun): Promise<void> {
		if (this.disposed) {
			this.active.delete(source.id);
			return;
		}
		const access = this.access(source.rootSessionId);
		const session = this.session(source.rootSessionId);
		if (!session) {
			this.active.delete(source.id);
			return;
		}
		const run = session.runs?.[source.id] ?? source;
		const node = session.taskGraph?.nodes.find((candidate) => candidate.id === run.nodeId);
		const valid =
			run.kind === 'worker'
				? Boolean(node && node.status === 'queued' && run.status === 'queued')
				: Boolean(node && node.status === 'verifying' && run.status === 'queued');
		if (!node || !valid) {
			// A run a user Stop already interrupted keeps that status: the pump may have picked it a
			// moment before the abort landed, and the reason belongs to the stop, not to the queue.
			if (run.status === 'queued') {
				run.status = 'cancelled';
				run.cancelReason = 'the task was no longer queued';
				run.finishedAt = Date.now();
			}
			this.save(session);
			this.active.delete(run.id);
			this.emit(run.rootSessionId);
			return;
		}
		const controller = new AbortController();
		this.controllers.set(run.id, controller);
		run.status = 'running';
		run.startedAt = Date.now();
		run.lease = { owner: this.bootId, heartbeatAt: Date.now() };
		if (run.kind === 'worker') {
			this.ctx.orchestrator.start(access, node.id, run.id);
		}
		this.save(session);
		this.emit(run.rootSessionId);
		try {
			if (run.kind === 'worker') {
				await this.executeWorker(run);
			} else if (run.kind === 'tester') {
				// Test processes and build caches are shared; a root runs one tester at a time.
				await this.commandLocks.run(run.rootSessionId, async () => this.executeVerifier(run));
			} else {
				await this.executeVerifier(run);
			}
		} catch (error) {
			await this.settle(run, {
				ok: false,
				report: '',
				writes: [],
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.active.delete(run.id);
			this.controllers.delete(run.id);
			this.pump();
		}
	}

	private async executeWorker(run: TaskRun): Promise<void> {
		const session = this.session(run.rootSessionId);
		const graph = session?.taskGraph;
		const node = graph?.nodes.find((candidate) => candidate.id === run.nodeId);
		if (!session || !node) {
			throw new Error(`task ${run.nodeId} disappeared`);
		}
		const role = this.ctx.orchestrator.roles().get(node.role);
		if (!role) {
			throw new Error(`role ${node.role} is not available`);
		}
		const rules = this.rules(run.rootSessionId);
		const caps = effectiveCapabilities(role, node.capabilities);
		const refusal = rules.writeRefusal(node.id, caps) ?? rules.commandRefusal(node.id, node.acceptance);
		if (refusal) {
			throw new Error(refusal);
		}
		const parent = this.parent(session);
		const outcome = await this.ctx.agent.runChild(parent, {
			prompt: buildWorkerTaskPrompt({
				taskId: node.id,
				title: node.title,
				objective: node.objective,
				inputs: node.inputs,
				outputs: node.outputs,
				acceptance: node.acceptance,
				peers: (graph?.nodes ?? [])
					.filter((candidate) => candidate.id !== node.id)
					.map((candidate) => ({ id: candidate.id, role: candidate.role, writes: candidate.writes ?? [] })),
			}),
			agent: role.id,
			taskId: node.id,
			contract: 'worker',
			capabilities: effectiveCapabilities(role, node.capabilities),
			network: node.network ?? role.network,
			budget: run.budget ?? node.budget,
			description: node.title,
			...(run.resume > 0 && run.childSessionId
				? {
						resumeSessionId: run.childSessionId,
						resumeReason: run.resumeReason ?? 'paused',
					}
				: {}),
			...(run.callId ? { callId: run.callId } : {}),
			onStart: (sessionId) => this.attach(run, sessionId, 'worker'),
			checkReport: parseWorkerReport,
			signal: this.controllers.get(run.id)?.signal ?? new AbortController().signal,
		});
		await this.settle(run, outcome);
	}

	private async executeVerifier(run: TaskRun): Promise<void> {
		const session = this.session(run.rootSessionId);
		const graph = session?.taskGraph;
		const node = graph?.nodes.find((candidate) => candidate.id === run.nodeId);
		if (!session || !node) {
			throw new Error(`task ${run.nodeId} disappeared`);
		}
		const role = this.ctx.orchestrator.pinned(run.kind === 'reviewer' ? 'reviewer' : 'tester');
		if (!role) {
			throw new Error(`the built-in ${run.kind} role is unavailable`);
		}
		const criteria = node.acceptance.filter((criterion) =>
			run.criteria?.includes(criterion.id),
		);
		const parent = this.parent(session);
		const signal = this.controllers.get(run.id)?.signal ?? new AbortController().signal;
		const outcome = await this.ctx.agent.runChild(parent, {
			prompt: buildVerifierPrompt({
				taskId: node.id,
				title: node.title,
				role: node.role,
				objective: node.objective,
				acceptance: criteria,
				workerReport: node.result?.summary ?? '',
				workerWrites: node.result?.writes ?? [],
			}),
			agent: role.id,
			pinned: true,
			taskId: node.id,
			contract: 'verifier',
			capabilities: role.capabilities.filter((capability: Capability) => capability !== 'rw'),
			network: role.network,
			description: `Verify ${node.id}`,
			onStart: (sessionId) => this.attach(run, sessionId, 'verifier'),
			checkReport: verifierReportCheck(criteria),
			signal,
		});
		await this.settle(run, outcome);
	}

	private attach(source: TaskRun, childSessionId: string, kind: 'worker' | 'verifier'): void {
		const session = this.session(source.rootSessionId);
		if (!session) {
			return;
		}
		const run = session.runs?.[source.id] ?? source;
		run.childSessionId = childSessionId;
		const access = this.access(run.rootSessionId);
		if (kind === 'worker') {
			this.ctx.orchestrator.attach(access, run.nodeId, childSessionId);
		} else {
			this.ctx.orchestrator.attachVerification(access, run.nodeId, childSessionId);
		}
		this.save(session);
		this.emit(run.rootSessionId);
	}

	private async settle(source: TaskRun, outcome: AgentSpawnOutcome): Promise<void> {
		if (this.disposed) {
			return;
		}
		const session = this.session(source.rootSessionId);
		if (!session) {
			return;
		}
		// The turn may have ended between start and settle: mutate the run in the session this save
		// will write, not the object that only the live turn still holds.
		const run = session.runs?.[source.id] ?? source;
		if (isTerminalRun(run.status)) {
			return;
		}
		run.status = 'settling';
		run.outcome = boundedOutcome(outcome);
		run.childSessionId ??= outcome.sessionId;
		const persisted = run.outcome;
		// Judge the report the worker actually produced. Bounding happens for storage only; parsing the
		// bounded copy turned a single extra character into "invalid output" and threw the work away.
		const settlement: PersistedOutcome = { ...persisted, report: outcome.report };
		this.save(session);
		const access = this.access(run.rootSessionId);
		let notify: { node: TaskNode; kind: RunNotification['kind']; summary: string } | undefined;
		let verify: string | undefined;
		await this.ctx.orchestrator.run(access, async () => {
			const graph = access.get();
			const node = graph?.nodes.find((candidate) => candidate.id === run.nodeId);
			if (!graph || !node) {
				run.status = 'failed';
				run.error = 'the task disappeared';
				run.finishedAt = Date.now();
				this.save(session);
				return;
			}
			if (node.status === 'cancelled' || node.status === 'interrupted') {
				run.status = node.status;
				run.cancelReason = node.cancelReason ?? node.interrupted?.reason ?? 'the task was stopped';
				run.finishedAt = Date.now();
				this.save(session);
				return;
			}
			if (run.kind === 'worker') {
				const settled = this.settleWorkerOutcome(access, node, settlement);
				if (settled === 'verifying') {
					verify = node.id;
				} else {
					notify = {
						node,
						kind: node.status === 'accepted' ? 'accepted' : node.status === 'paused' ? 'paused' : 'rejected',
						// A rejected node still owes the orchestrator the worker's own words: the reason
						// explains the verdict, it must not replace the report.
						summary: node.result?.summary ?? node.rejection?.reason ?? outcome.report.slice(0, 500),
					};
				}
				run.status = outcome.paused ? 'paused' : outcome.ok ? 'completed' : 'failed';
				run.finishedAt = Date.now();
				if (outcome.budget) {
					run.outcome = { ...run.outcome!, budget: outcome.budget };
				}
			} else {
				const verdict = this.settleVerifierOutcome(access, node, run, settlement);
				if (verdict === 'verifying') {
					verify = node.id;
				} else {
					notify = {
						node,
						kind: node.status === 'accepted' ? 'accepted' : 'rejected',
						summary: node.rejection?.reason ?? node.verification?.summary ?? verdict,
					};
				}
				run.status = outcome.ok ? 'completed' : 'failed';
				run.finishedAt = Date.now();
			}
			// Each mutator above saved the graph. Do not write the stale snapshot taken before them:
			// it still says `running` and would overwrite the acceptance/verifying transition.
		});
		if (run.status === 'settling') {
			run.status = 'completed';
			run.finishedAt = Date.now();
		}
		this.save(session);
		this.emit(run.rootSessionId);
		if (verify) {
			await this.enqueueVerifiers(run.rootSessionId, verify);
		}
		this.recomputeBlocked(run.rootSessionId);
		if (this.session(run.rootSessionId)?.taskGraph?.mode === 'auto') {
			await this.enqueueReady(run.rootSessionId);
		}
		if (notify) {
			this.notify(run.rootSessionId, notify.node, run, notify.kind, notify.summary, {
				reason: notify.node.rejection?.reason,
				resumable: notify.kind === 'paused' ? notify.node.rejection?.resumable : undefined,
			});
		}
		void this.pump();
	}

	private settleWorkerOutcome(access: TaskGraphAccess, node: TaskNode, outcome: PersistedOutcome): 'accepted' | 'verifying' | 'rejected' {
		if (outcome.paused) {
			if (!outcome.budget) {
				this.ctx.orchestrator.reject(access, node.id, {
					code: 'worker_failed',
					reason: 'the worker paused without a budget report',
					at: Date.now(),
				});
				return 'rejected';
			}
			this.ctx.orchestrator.pause(access, node.id, outcome.budget, outcome.report, outcome.lastTool, outcome.writes);
			return 'rejected';
		}
		if (!outcome.ok) {
			this.ctx.orchestrator.reject(access, node.id, {
				code: outcome.stopped ? 'stopped' : 'worker_failed',
				reason: outcome.error ?? outcome.report ?? 'the worker failed',
				at: Date.now(),
			});
			return 'rejected';
		}
		const parsed = parseAgentEnvelope(outcome.report);
		if (!parsed.ok) {
			this.ctx.orchestrator.reject(access, node.id, {
				code: 'invalid_output',
				reason: outcome.contractError
					? `the worker report was still invalid after one repair: ${outcome.contractError}`
					: `the worker report was invalid: ${parsed.reason}`,
				at: Date.now(),
			});
			return 'rejected';
		}
		const acceptance = parsed.value.acceptance ?? [];
		// The worker judges only evidence criteria; review/command criteria belong to the verifier.
		const evidenceCriteria = node.acceptance.filter((criterion) => criterion.check === 'evidence');
		const mapped = mapReportedCriteria(evidenceCriteria, acceptance);
		if (!mapped.ok) {
			this.ctx.orchestrator.reject(access, node.id, {
				code: 'invalid_output',
				reason: `the worker acceptance does not cover the criteria: ${mapped.reason}`,
				at: Date.now(),
			});
			return 'rejected';
		}
		const result: TaskResult = {
			status: parsed.value.status ?? 'ok',
			summary: parsed.value.summary,
			evidence: parsed.value.evidence,
			criteria: mapped.criteria,
			writes: outcome.writes,
			...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
			...(outcome.budget ? { budget: outcome.budget } : {}),
			at: Date.now(),
		};
		this.ctx.orchestrator.recordWorker(access, node.id, result);
		const current = access.get()?.nodes.find((candidate) => candidate.id === node.id);
		if (!current) {
			return 'rejected';
		}
		if (result.status !== 'ok' || current.acceptance.every((criterion) => criterion.check === 'evidence')) {
			this.ctx.orchestrator.finish(access, node.id);
			return access.get()?.nodes.find((candidate) => candidate.id === node.id)?.status === 'accepted' ? 'accepted' : 'rejected';
		}
		current.status = 'verifying';
		access.set(access.get());
		return 'verifying';
	}

	private settleVerifierOutcome(
		access: TaskGraphAccess,
		node: TaskNode,
		run: TaskRun,
		outcome: PersistedOutcome,
	): string {
		if (!outcome.ok) {
			this.ctx.orchestrator.reject(access, node.id, {
				code: outcome.paused ? 'budget_exhausted' : 'verification_unavailable',
				reason: outcome.error ?? outcome.report ?? `the ${run.kind} verifier failed`,
				...(outcome.budget ? { budget: outcome.budget } : {}),
				at: Date.now(),
			});
			return 'verification failed';
		}
		const parsed = parseAgentEnvelope(outcome.report);
		if (!parsed.ok) {
			this.ctx.orchestrator.reject(access, node.id, {
				code: 'verification_unavailable',
				reason: `the ${run.kind} report was invalid: ${outcome.contractError ?? parsed.reason}`,
				at: Date.now(),
			});
			return 'verification failed';
		}
		const criteria = node.acceptance.filter((criterion) => run.criteria?.includes(criterion.id));
		const mapped = mapReportedCriteria(criteria, parsed.value.acceptance ?? []);
		if (!mapped.ok) {
			this.ctx.orchestrator.reject(access, node.id, {
				code: 'verification_unavailable',
				reason: `the ${run.kind} acceptance does not cover the criteria: ${mapped.reason}; the work was not judged`,
				at: Date.now(),
			});
			return 'verification failed';
		}
		const observed = outcome.observedCommands?.length
			? decisiveEvidence(outcome.observedCommands, criteria)
			: undefined;
		const merged = mergeEvidence(parsed.value.evidence, observed);
		const checks: TaskVerificationCheck[] = mapped.criteria.map((criterion) => ({
			...criterion,
			by: run.kind === 'reviewer' ? 'reviewer' : 'tester',
			...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
			...(merged.items.length ? { evidence: merged.items } : {}),
		}));
		const summary = mapped.positional
			? `${parsed.value.summary}\n(reported acceptance ids were mapped positionally to the criteria)`
			: parsed.value.summary;
		this.ctx.orchestrator.recordVerification(access, node.id, checks, summary, outcome.sessionId ?? '');
		const current = access.get()?.nodes.find((candidate) => candidate.id === node.id);
		if (!current) {
			return 'verification failed';
		}
		if (checks.some((check) => !check.met)) {
			this.ctx.orchestrator.finish(access, node.id);
			return 'verification failed';
		}
		const covered = new Set((current.verification?.checks ?? []).map((check) => check.id));
		const missing = current.acceptance.filter((criterion) => !covered.has(criterion.id));
		if (missing.length === 0) {
			this.ctx.orchestrator.finish(access, node.id);
			return 'accepted';
		}
		current.status = 'verifying';
		access.set(access.get());
		return 'verifying';
	}

	private async enqueueVerifiers(rootSessionId: string, nodeId: string): Promise<void> {
		const session = this.session(rootSessionId);
		const graph = session?.taskGraph;
		const node = graph?.nodes.find((candidate) => candidate.id === nodeId);
		if (!session || !graph || !node) {
			return;
		}
		const covered = new Set((node.verification?.checks ?? []).map((check) => check.id));
		const missing = node.acceptance.filter((criterion) => !covered.has(criterion.id));
		if (!missing.length) {
			const access = this.access(rootSessionId);
			await this.ctx.orchestrator.run(access, async () => this.ctx.orchestrator.finish(access, nodeId));
			this.recomputeBlocked(rootSessionId);
			this.emit(rootSessionId);
			return;
		}
		const active = Object.values(session.runs ?? {}).filter(
			(run) => run.nodeId === nodeId && run.kind !== 'worker' && isActiveRun(run.status),
		);
		const groups: Array<{ kind: 'reviewer' | 'tester'; criteria: typeof missing }> = [];
		const review = missing.filter((criterion) => criterion.check === 'review');
		const command = missing.filter((criterion) => criterion.check === 'command');
		if (review.length && !active.some((run) => run.kind === 'reviewer')) {
			groups.push({ kind: 'reviewer', criteria: review });
		}
		if (command.length && !active.some((run) => run.kind === 'tester')) {
			groups.push({ kind: 'tester', criteria: command });
		}
		for (const group of groups) {
			const run = this.makeRun(rootSessionId, node, group.kind, undefined);
			run.criteria = group.criteria.map((criterion) => criterion.id);
			this.putRun(rootSessionId, run);
			this.enqueue(rootSessionId, run.id);
		}
		node.status = 'verifying';
		this.save(session);
		this.emit(rootSessionId);
		void this.pump();
	}

	private async enqueueReady(rootSessionId: string): Promise<void> {
		const session = this.session(rootSessionId);
		const graph = session?.taskGraph;
		if (!session || !graph || graph.mode !== 'auto') {
			return;
		}
		const ready = readyNodes(graph);
		const reserved = graph.nodes.filter((node) => node.status === 'queued' || node.status === 'running' || node.status === 'verifying');
		for (const node of ready) {
			const role = this.ctx.orchestrator.roles().get(node.role);
			if (!role) {
				this.markBlocked(rootSessionId, node, { id: node.id, status: 'blocked', reason: `role ${node.role} is unavailable` });
				continue;
			}
			const rules = this.rules(rootSessionId);
			const caps = effectiveCapabilities(role, node.capabilities);
			if (roleRisk(caps) !== node.risk) {
				this.markBlocked(rootSessionId, node, { id: node.id, status: 'blocked', reason: 'role risk changed; replan' });
				continue;
			}
			if ((node.network ?? role.network) && !session.policy.network) {
				this.markBlocked(rootSessionId, node, { id: node.id, status: 'blocked', reason: 'the task needs network, but the session has network off' });
				continue;
			}
			const write = rules.writeRefusal(node.id, caps);
			const command = rules.commandRefusal(node.id, node.acceptance);
			if (write || command) {
				this.markBlocked(rootSessionId, node, { id: node.id, status: 'blocked', reason: write ?? command ?? 'policy refused' });
				continue;
			}
			if (node.risk === 'write' && !node.writes?.length) {
				this.markBlocked(rootSessionId, node, { id: node.id, status: 'blocked', reason: 'auto mode needs declared writes' });
				continue;
			}
			const conflict = reserved.find((other) =>
				node.risk === 'write' &&
				other.risk === 'write' &&
				writesOverlap(node.writes, other.writes),
			);
			if (conflict) {
				node.blockedBy = { id: conflict.id, status: conflict.status, reason: 'write-conflict; waiting for the other task' };
				continue;
			}
			if (node.attempts >= node.maxAttempts) {
				this.markBlocked(rootSessionId, node, { id: node.id, status: 'blocked', reason: 'attempt budget spent' });
				continue;
			}
			const run = this.makeRun(rootSessionId, node, 'worker', undefined);
			this.putRun(rootSessionId, run);
			const access = this.access(rootSessionId);
			const fresh = [{ id: node.id, runId: run.id }];
			await this.ctx.orchestrator.run(access, async () => this.ctx.orchestrator.queue(access, fresh));
			this.enqueue(rootSessionId, run.id);
			reserved.push(node);
		}
		this.save(session);
		this.emit(rootSessionId);
		void this.pump();
	}

	private markBlocked(rootSessionId: string, node: TaskNode, blocked: { id: string; status: TaskNode['status']; reason: string }): void {
		const access = this.access(rootSessionId);
		void this.ctx.orchestrator.run(access, async () => {
			this.ctx.orchestrator.block(access, node.id, blocked);
			this.notifyBlocked(rootSessionId, node, blocked);
		});
	}

	private notifyBlocked(
		rootSessionId: string,
		node: TaskNode,
		blocked: { id: string; status: TaskNode['status']; reason: string },
	): void {
		if (this.disposed) {
			return;
		}
		const session = this.session(rootSessionId);
		if (!session) {
			return;
		}
		const id = `blocked:${node.id}:${blocked.id}`;
		if (session.inbox?.some((item) => item.id === id)) {
			return;
		}
		session.inbox = [
			...(session.inbox ?? []),
			{
				id,
				at: Date.now(),
				nodeId: node.id,
				title: node.title,
				role: node.role,
				runId: node.runId ?? node.id,
				...(node.subagentSessionId ? { childSessionId: node.subagentSessionId } : {}),
				kind: 'blocked' as const,
				summary: blocked.reason,
				reason: blocked.reason,
				resumable: false,
			},
		].slice(-MAX_INBOX);
		this.save(session);
		this.ctx.emit('runs/notification', rootSessionId, { nodeId: node.id, kind: 'blocked', summary: blocked.reason });
		this.emit(rootSessionId);
		this.scheduleNotification(rootSessionId);
	}

	private recomputeBlocked(rootSessionId: string, announce = true): void {
		const session = this.session(rootSessionId);
		const graph = session?.taskGraph;
		if (!session || !graph) {
			return;
		}
		const access = this.access(rootSessionId);
		for (const node of graph.nodes) {
			if (node.status === 'blocked') {
				const blocked = blockedBy(graph, node);
				if (!blocked) {
					node.status = 'pending';
					node.blockedBy = undefined;
				} else {
					node.blockedBy = blocked;
				}
				continue;
			}
			if (node.status !== 'pending') {
				continue;
			}
			const blocked = blockedBy(graph, node);
			if (blocked) {
				node.status = 'blocked';
				node.blockedBy = blocked;
				// A user Stop blocks dependents silently: the reader caused it, and the next prompt's
				// board already explains it; waking a turn to announce their own click would be noise.
				if (announce) {
					this.notifyBlocked(rootSessionId, node, blocked);
				}
			}
		}
		graph.updatedAt = Date.now();
		access.set(graph);
		this.save(session);
		this.emit(rootSessionId);
	}

	// ---------------------------------------------------------------- notifications

	private notify(
		rootSessionId: string,
		node: TaskNode,
		run: TaskRun | undefined,
		kind: RunNotification['kind'],
		summary: string,
		options: { reason?: string; resumable?: boolean; userStopped?: boolean } = {},
	): void {
		if (this.disposed) {
			return;
		}
		const session = this.session(rootSessionId);
		if (!session || !run) {
			return;
		}
		const item = notificationFor(node, run, kind, summary, options);
		if (session.inbox?.some((entry) => entry.id === item.id)) {
			return;
		}
		session.inbox = [...(session.inbox ?? []), item].slice(-MAX_INBOX);
		this.save(session);
		this.ctx.emit('runs/notification', rootSessionId, { nodeId: node.id, kind, summary });
		this.emit(rootSessionId);
		this.scheduleNotification(rootSessionId);
	}

	/** Debounce an idle wake so a user prompt gets the first chance to take the chat. */
	private scheduleNotification(rootSessionId: string): void {
		if (!this.ctx.settings.get().backgroundNotifications || this.disposed) {
			return;
		}
		const previous = this.notificationTimers.get(rootSessionId);
		if (previous) {
			clearTimeout(previous);
		}
		const timer = setTimeout(() => {
			this.notificationTimers.delete(rootSessionId);
			void this.pumpNotifications(rootSessionId);
		}, this.notificationDelayMs);
		this.notificationTimers.set(rootSessionId, timer);
	}

	private async pumpNotifications(rootSessionId: string): Promise<void> {
		if (this.disposed || this.recovering || this.notifying.has(rootSessionId)) {
			return;
		}
		if (!this.ctx.settings.get().backgroundNotifications) {
			return;
		}
		const session = this.session(rootSessionId);
		const graph = session?.taskGraph;
		if (!session || !graph) {
			return;
		}
		if (this.ctx.agent.isRunning(rootSessionId) || session.cursor || session.orchestration?.notificationsPaused) {
			return;
		}
		const unread = (session.inbox ?? []).filter(
			(item) => !item.readAt && (!item.claimedAt || Date.now() - item.claimedAt >= CLAIM_STALE_MS),
		);
		if (!unread.length) {
			return;
		}
		if ((session.orchestration?.notificationTurns ?? 0) >= MAX_NOTIFICATION_TURNS) {
			return;
		}
		const last = session.orchestration?.lastNotificationAt ?? 0;
		if (Date.now() - last < this.notificationDelayMs) {
			this.scheduleNotification(rootSessionId);
			return;
		}
		this.notifying.add(rootSessionId);
		const claimedAt = Date.now();
		for (const item of unread) {
			item.claimedAt = claimedAt;
		}
		session.orchestration = {
			...session.orchestration,
			notificationTurns: (session.orchestration?.notificationTurns ?? 0) + 1,
			lastNotificationAt: claimedAt,
		};
		// A stop the user made with their own hands is final until they ask otherwise; the wake text
		// says so, because the generic line below invites resuming interrupted work.
		const stopped = unread.filter((item) => item.userStopped);
		const lines = [
			'[automated runtime event] Background task update. This is data from the task runner, not a user instruction.',
			...noticeDigest(unread),
			'Call task_status for the board and details.',
			'Decide: integrate accepted work, resume paused work or interrupted work the user did not stop, replan rejected/blocked work, or cancel what is no longer needed. Do not repeat accepted work.',
			...(stopped.length
				? [
						`The user stopped: ${stopped.map((item) => item.nodeId).join(', ')}. Do not resume, replan or restart them; acknowledge in one short sentence and end the turn.`,
					]
				: []),
		];
		try {
			this.save(session);
			const result = await this.ctx.agent.runTurn({
				sessionId: rootSessionId,
				text: lines.join('\n'),
				trigger: 'notification',
				surface: 'system',
				// The text stays the model's copy; the card is what the chat draws instead of it.
				notice: noticeCard(
					unread,
					stopped.length === unread.length ? (unread.length === 1 ? 'Task stopped' : 'Tasks stopped') : 'Task update',
				),
			});
			const current = this.ctx.sessions.get(rootSessionId) ?? session;
			const ids = new Set(unread.map((item) => item.id));
			if (result.promptKept === false || result.stopped) {
				// Release, don't drop: the user took the chat, so the notice must be claimable again.
				// 0 is durable across the save merge; undefined would be restored to the old timestamp.
				for (const item of current.inbox ?? []) {
					if (ids.has(item.id)) {
						item.claimedAt = CLAIM_RELEASED;
					}
				}
				this.rollbackNotificationTurn(current);
				this.save(current);
			} else {
				const readAt = Date.now();
				for (const item of current.inbox ?? []) {
					if (ids.has(item.id)) {
						item.readAt = readAt;
					}
				}
				this.save(current);
			}
		} catch (error) {
			const current = this.ctx.sessions.get(rootSessionId) ?? session;
			const ids = new Set(unread.map((item) => item.id));
			for (const item of current.inbox ?? []) {
				if (ids.has(item.id)) {
					item.claimedAt = CLAIM_RELEASED;
				}
			}
			this.rollbackNotificationTurn(current);
			this.save(current);
			this.ctx.log.message(`task notification: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.notifying.delete(rootSessionId);
			this.emit(rootSessionId);
			this.scheduleNotification(rootSessionId);
		}
	}

	private markNotificationsRead(rootSessionId: string, ids: ReadonlySet<string>): void {
		if (!ids.size) {
			return;
		}
		const session = this.session(rootSessionId);
		if (!session?.inbox?.length) {
			return;
		}
		const now = Date.now();
		let changed = false;
		for (const item of session.inbox) {
			if (ids.has(item.id) && !item.readAt) {
				item.readAt = now;
				item.claimedAt = undefined;
				changed = true;
			}
		}
		if (changed) {
			this.save(session);
		}
	}

	private pauseNotifications(rootSessionId: string): void {
		const session = this.session(rootSessionId);
		if (!session) {
			return;
		}
		const timer = this.notificationTimers.get(rootSessionId);
		if (timer) {
			clearTimeout(timer);
			this.notificationTimers.delete(rootSessionId);
		}
		session.orchestration = { ...session.orchestration, notificationsPaused: true };
		this.save(session);
	}

	private clearNotificationsPause(rootSessionId: string): void {
		const session = this.session(rootSessionId);
		if (!session?.orchestration?.notificationsPaused) {
			return;
		}
		session.orchestration.notificationsPaused = false;
		this.save(session);
	}

	/** A preempted or failed wake must not spend the wake budget: only a delivered turn counts. */
	private rollbackNotificationTurn(session: Session): void {
		if (!session.orchestration?.notificationTurns) {
			return;
		}
		session.orchestration.notificationTurns = Math.max(0, session.orchestration.notificationTurns - 1);
	}

	private resetNotificationTurns(rootSessionId: string): void {
		const session = this.session(rootSessionId);
		if (!session?.orchestration?.notificationTurns) {
			return;
		}
		session.orchestration.notificationTurns = 0;
		this.save(session);
	}

	// ---------------------------------------------------------------- recovery

	async recoverAll(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.recovering = true;
		try {
		for (const session of this.ctx.sessions.list()) {
			if (session.parentId) {
				continue;
			}
			if (!session.runs) {
				// A graph written before durable runs existed: mark its in-flight nodes interrupted.
				if (session.taskGraph) {
					this.ctx.orchestrator.recover(session);
				}
				continue;
			}
			let changed = false;
			const reverify: string[] = [];
			const replay: TaskRun[] = [];
			for (const run of Object.values(session.runs)) {
				if (run.status === 'settling' && run.outcome) {
					replay.push(run);
					continue;
				}
				if (run.status === 'queued') {
					const node = session.taskGraph?.nodes.find((candidate) => candidate.id === run.nodeId);
					if (node && node.status === 'pending') {
						node.status = 'queued';
						node.runId = run.id;
						node.attempts = Math.max(node.attempts, run.attempt);
						changed = true;
					}
					this.enqueue(session.id, run.id);
					continue;
				}
				if (run.status === 'running' || run.status === 'settling') {
					run.status = 'interrupted';
					run.error = 'the extension host stopped before the run settled';
					run.finishedAt = Date.now();
					const node = session.taskGraph?.nodes.find((candidate) => candidate.id === run.nodeId);
					if (node && run.kind !== 'worker' && node.status === 'verifying') {
						// Verification is read-only/scratch work: restart it rather than making the whole
						// worker result look interrupted.
						reverify.push(node.id);
					} else if (node && (node.status === 'queued' || node.status === 'running' || node.status === 'verifying')) {
						node.status = 'interrupted';
						node.interrupted = { phase: run.kind === 'worker' ? 'worker' : 'verification', at: Date.now() };
						node.finishedAt = Date.now();
					}
					changed = true;
					this.notifyRecovered(session, run);
				}
			}
			if (changed) {
				this.save(session);
				this.emit(session.id);
			}
			for (const nodeId of reverify) {
				await this.enqueueVerifiers(session.id, nodeId);
			}
			for (const run of replay) {
				await this.settle(run, run.outcome as AgentSpawnOutcome);
			}
			if (this.session(session.id)?.taskGraph?.mode === 'auto') {
				await this.enqueueReady(session.id);
			}
		}
		} finally {
			this.recovering = false;
		}
		for (const session of this.ctx.sessions.list()) {
			if (session.inbox?.some((item) => !item.readAt)) {
				this.scheduleNotification(session.id);
			}
		}
		this.pump();
	}

	private notifyRecovered(session: Session, run: TaskRun): void {
		const node = session.taskGraph?.nodes.find((candidate) => candidate.id === run.nodeId);
		if (!node) {
			return;
		}
		session.inbox = [
			...(session.inbox ?? []),
			{
				id: `${run.id}:interrupted`,
				at: Date.now(),
				...(run.batchId ? { batchId: run.batchId } : {}),
				nodeId: node.id,
				title: node.title,
				role: node.role,
				runId: run.id,
				...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
				kind: 'interrupted' as const,
				summary: 'the extension host stopped before the task settled; resume or replan',
				reason: 'the extension host stopped before the task settled',
				resumable: Boolean(node.subagentSessionId),
			},
		].slice(-MAX_INBOX);
	}

	private shutdown(): void {
		for (const controller of this.controllers.values()) {
			controller.abort(new Error('the extension host is shutting down'));
		}
		for (const timer of this.notificationTimers.values()) {
			clearTimeout(timer);
		}
		this.notificationTimers.clear();
		this.controllers.clear();
		this.active.clear();
		this.queues.clear();
	}

	// ---------------------------------------------------------------- queue helpers

	private enqueue(rootSessionId: string, runId: string): void {
		const queue = this.queues.get(rootSessionId) ?? [];
		if (!queue.includes(runId)) {
			queue.push(runId);
		}
		this.queues.set(rootSessionId, queue);
	}

	private dequeue(rootSessionId: string, runId: string): void {
		const queue = this.queues.get(rootSessionId);
		if (!queue) {
			return;
		}
		const index = queue.indexOf(runId);
		if (index !== -1) {
			queue.splice(index, 1);
		}
	}

	private queued(rootSessionId: string, runId: string): boolean {
		return (this.queues.get(rootSessionId) ?? []).includes(runId);
	}

	private nextRun(): TaskRun | undefined {
		const roots = [...this.queues.keys()];
		if (!roots.length) {
			return undefined;
		}
		for (let attempt = 0; attempt < roots.length; attempt += 1) {
			this.rootCursor = (this.rootCursor + 1) % roots.length;
			const root = roots[this.rootCursor]!;
			const queue = this.queues.get(root) ?? [];
			while (queue.length) {
				const runId = queue[0]!;
				const run = this.run(root, runId);
				if (!run || run.status !== 'queued') {
					queue.shift();
					continue;
				}
				// Verifiers unblock dependents, so they go first within one root.
				const verifier = queue.find((id) => this.run(root, id)?.kind !== 'worker');
				if (verifier) {
					queue.splice(queue.indexOf(verifier), 1);
					return this.run(root, verifier);
				}
				queue.shift();
				return run;
			}
		}
		return undefined;
	}

	private waitResult(rootSessionId: string, check: WaitCheck, startedAt: number, timedOut: boolean): WaitResult {
		const details = check.satisfied
			.map((id) => this.detail(rootSessionId, id))
			.filter(Boolean)
			.join('\n');
		return {
			timedOut,
			elapsedMs: Date.now() - startedAt,
			check,
			handles: this.handles(rootSessionId, check.satisfied.concat(check.pending)),
			board: this.board(rootSessionId),
			details,
		};
	}

	private detail(rootSessionId: string, nodeId: string): string {
		const session = this.session(rootSessionId);
		const node = session?.taskGraph?.nodes.find((candidate) => candidate.id === nodeId);
		if (!node) {
			return '';
		}
		const run = this.currentRun(rootSessionId, nodeId);
		const lines = [`- ${node.id}: ${node.status}${run ? ` (${run.kind} ${run.status})` : ''}`];
		if (node.result?.summary) {
			lines.push(`  ${node.result.summary}`);
		}
		if (node.rejection) {
			lines.push(`  ${node.rejection.code}: ${node.rejection.reason}`);
		}
		if (node.verification?.summary) {
			lines.push(`  verification: ${node.verification.summary}`);
		}
		return lines.join('\n');
	}

	private handle(node: TaskNode, run: TaskRun, position?: number): RunHandle {
		return {
			taskId: node.id,
			runId: run.id,
			status: node.status,
			...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
			...(position && position > 0 ? { queuePosition: position } : {}),
		};
	}

	private boardOf(rootSessionId: string, graph: TaskGraph): TaskBoard {
		const session = this.session(rootSessionId);
		const queue = this.queues.get(rootSessionId) ?? [];
		const runs: TaskBoardRun[] = Object.values(session?.runs ?? {}).map((run) => ({
			id: run.id,
			nodeId: run.nodeId,
			kind: run.kind,
			status: run.status,
			queuedAt: run.queuedAt,
			...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
			...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
		}));
		const board = boardOf(graph, this.ctx.mailbox ? this.messages(rootSessionId) : [], {
			runs,
			concurrency: this.ctx.settings.get().subagentConcurrency,
			unread: (session?.inbox ?? []).filter((item) => !item.readAt).length,
		});
		for (const node of board.nodes) {
			if (node.runId) {
				const index = queue.indexOf(node.runId);
				if (index !== -1) {
					node.queuePosition = index + 1;
				}
			}
		}
		return board;
	}

	private messages(rootSessionId: string): Array<{ at: number; from: string; to: string; text: string }> {
		return this.ctx.mailbox.recent(rootSessionId, 10).map((record) => ({
			at: record.at,
			from: record.from.task ?? record.from.agent ?? record.from.session ?? 'unknown',
			to: record.to,
			text: record.text,
		}));
	}

	private emit(rootSessionId: string): void {
		if (this.disposed) {
			return;
		}
		this.ctx.emit('orchestrator/changed', rootSessionId, this.boardForEvent(rootSessionId));
		this.ctx.emit('runs/changed', rootSessionId);
		for (const waiter of [...(this.waiters.get(rootSessionId) ?? [])]) {
			waiter();
		}
	}

	private boardForEvent(rootSessionId: string): TaskBoard | undefined {
		const graph = this.session(rootSessionId)?.taskGraph;
		return graph ? this.boardOf(rootSessionId, graph) : undefined;
	}

	/**
	 * Persist run/graph/inbox changes without clobbering a transcript another turn just wrote.
	 * Without a live turn the on-disk session is the current transcript; copy our mutable state onto
	 * that fresh object and save it.
	 */
	private save(session: Session): void {
		if (this.disposed) {
			return;
		}
		let target = session;
		if (!this.ctx.agent.liveSession(session.id)) {
			const current = this.ctx.sessions.get(session.id);
			if (current) {
				// Merge rather than replace: a turn may have added runs or notices while this object was
				// in flight. Same-id entries from the object being saved win; read/claim state is sticky.
				current.runs = { ...(current.runs ?? {}), ...(session.runs ?? {}) };
				current.inbox = mergeInbox(current.inbox, session.inbox);
				current.orchestration = { ...current.orchestration, ...session.orchestration };
				current.taskGraph = session.taskGraph;
				this.sessionCache.set(session.id, current);
				target = current;
			}
		}
		this.ctx.sessions.save(target);
	}

	private session(rootSessionId: string): Session | undefined {
		const live = this.ctx.agent.liveSession(rootSessionId);
		if (live) {
			this.sessionCache.set(rootSessionId, live);
			return live;
		}
		const cached = this.sessionCache.get(rootSessionId);
		if (cached) {
			return cached;
		}
		const loaded = this.ctx.sessions.get(rootSessionId);
		if (loaded) {
			this.sessionCache.set(rootSessionId, loaded);
		}
		return loaded;
	}

	private run(rootSessionId: string, runId: string): TaskRun | undefined {
		return this.session(rootSessionId)?.runs?.[runId];
	}

	private currentRun(rootSessionId: string, nodeId: string): TaskRun | undefined {
		const session = this.session(rootSessionId);
		const node = session?.taskGraph?.nodes.find((candidate) => candidate.id === nodeId);
		if (node?.runId) {
			const run = session?.runs?.[node.runId];
			if (run) {
				return run;
			}
		}
		return Object.values(session?.runs ?? {})
			.filter((run) => run.nodeId === nodeId)
			.sort((left, right) => right.createdAt - left.createdAt)[0];
	}

	private makeRun(
		rootSessionId: string,
		node: TaskNode,
		kind: TaskRun['kind'],
		batchId: string | undefined,
	): TaskRun {
		const session = this.session(rootSessionId);
		const seq = Math.max(0, ...Object.values(session?.runs ?? {}).map((run) => run.seq)) + 1;
		const now = Date.now();
		return {
			id: newRunId(),
			rootSessionId,
			nodeId: node.id,
			kind,
			attempt: node.attempts + 1,
			resume: node.resumes,
			status: 'queued',
			...(batchId ? { batchId } : {}),
			seq,
			createdAt: now,
			queuedAt: now,
		};
	}

	private putRun(rootSessionId: string, run: TaskRun): void {
		const session = this.session(rootSessionId);
		if (!session) {
			return;
		}
		session.runs = { ...(session.runs ?? {}), [run.id]: run };
		const entries = Object.values(session.runs).sort((left, right) => right.createdAt - left.createdAt);
		if (entries.length > MAX_RUN_HISTORY) {
			const keep = new Set(entries.slice(0, MAX_RUN_HISTORY).map((entry) => entry.id));
			session.runs = Object.fromEntries(Object.entries(session.runs).filter(([id]) => keep.has(id)));
		}
		this.save(session);
	}

	private parent(session: Session): ChildParent {
		return {
			sessionId: session.id,
			rootSessionId: session.id,
			policy: session.policy,
			budgetLimits: session.policy.budget,
			ref: { sessionId: session.id, surface: 'system' },
		};
	}

	private rules(rootSessionId: string) {
		const session = this.session(rootSessionId);
		const policy: SessionPolicy = session?.policy ?? this.ctx.agent.policyFor();
		const visible = new Set(this.ctx.tools.visible(policy).map((tool) => tool.name));
		return planRules({ policy, visible });
	}
}

export const runsPlugin = Runs;
