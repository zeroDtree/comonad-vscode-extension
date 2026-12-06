// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { commandMatches } from './agent-evidence';
import { parseAgentEnvelope } from './agent-output';
import type { BudgetReport } from './budget';
import {
	RUN_TERMINAL,
	mapReportedCriteria,
	type AcceptanceCriterion,
	type AgentEvidence,
	type PersistedOutcome,
	type RunNotification,
	type TaskGraph,
	type TaskNode,
	type TaskRun,
	type TaskRunStatus,
	type TaskStatus,
} from './task-graph';
import type { AgentSpawnOutcome, PromptNotice } from './types';

/** Pure helpers shared by the Runs service and its tests. Nothing here touches a session or a model. */

export const MAX_RUN_HISTORY = 256;
export const MAX_INBOX = 200;
export const MAX_REPORT = 20_000;
/** Bound on the wake-up text: a hundred notices must not become one giant prompt message. */
export const MAX_NOTICE_TEXT = 8_000;
/** A claim older than this is treated as abandoned (host crash, preempted turn). */
export const CLAIM_STALE_MS = 10 * 60_000;
/** `claimedAt = 0` releases a claim durably; `undefined` cannot, because the save merge keeps the stored one. */
export const CLAIM_RELEASED = 0;

export function newRunId(): string {
	return `run-${randomUUID()}`;
}

export function newBatchId(graph: { batchSeq: number }): string {
	graph.batchSeq += 1;
	return `batch-${graph.batchSeq}`;
}

export function isTerminalTask(status: TaskStatus): boolean {
	return (
		status === 'accepted' ||
		status === 'rejected' ||
		status === 'paused' ||
		status === 'blocked' ||
		status === 'cancelled' ||
		status === 'interrupted'
	);
}

export function isTerminalRun(status: TaskRunStatus): boolean {
	return RUN_TERMINAL.includes(status);
}

export function isActiveRun(status: TaskRunStatus): boolean {
	return status === 'queued' || status === 'running' || status === 'settling';
}

/** A task with work in flight: what a user Stop may interrupt and what `cancel all` targets. */
export function isActiveTask(status: TaskStatus): boolean {
	return status === 'queued' || status === 'running' || status === 'verifying';
}

/** Work a chat must not have in flight before its transcript is cut: an active node or run. */
export function hasActiveWork(session: { taskGraph?: TaskGraph; runs?: Record<string, TaskRun> }): boolean {
	return Boolean(
		session.taskGraph?.nodes.some((node) => isActiveTask(node.status)) ||
			Object.values(session.runs ?? {}).some((run) => isActiveRun(run.status)),
	);
}

/** The reason a user Stop writes on the node and its run; the board and the prompt both read it. */
export const STOPPED_BY_USER = 'stopped by the user';

/** `until:settled` is satisfied by a terminal worker run; `verified` by a terminal node. */
export function settled(node: TaskNode | undefined, runs: readonly TaskRun[], until: 'settled' | 'verified'): boolean {
	if (!node) {
		return true;
	}
	if (until === 'verified') {
		return isTerminalTask(node.status);
	}
	if (isTerminalTask(node.status)) {
		return true;
	}
	const workers = runs
		.filter((run) => run.nodeId === node.id && run.kind === 'worker')
		.sort((left, right) => left.createdAt - right.createdAt);
	const worker = node.runId ? runs.find((run) => run.id === node.runId) : workers[workers.length - 1];
	return Boolean(worker && isTerminalRun(worker.status));
}

export interface WaitCheck {
	met: boolean;
	satisfied: string[];
	pending: string[];
}

export function waitCheck(
	nodes: readonly TaskNode[],
	runs: readonly TaskRun[],
	ids: readonly string[],
	mode: 'any' | 'all',
	until: 'settled' | 'verified',
): WaitCheck {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const satisfied: string[] = [];
	const pending: string[] = [];
	for (const id of ids) {
		const node = byId.get(id);
		if (settled(node, runs, until)) {
			satisfied.push(id);
		} else {
			pending.push(id);
		}
	}
	const met = mode === 'any' ? satisfied.length > 0 : pending.length === 0;
	return { met, satisfied, pending };
}

/** A path overlap is conservative: wildcard prefixes and parent folders count. */
export function writesOverlap(left: readonly string[] = [], right: readonly string[] = []): boolean {
	return left.some((a) => right.some((b) => overlap(a, b)));
}

function overlap(left: string, right: string): boolean {
	const a = prefix(left);
	const b = prefix(right);
	if (!a || !b) {
		return true;
	}
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function prefix(value: string): string {
	return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/[*?[\]{}]/g, '').replace(/\/+$/, '');
}

/** The pure half of a worker report check: a usable envelope, criterion coverage at finish. */
export function parseWorkerReport(report: string): string | null {
	const parsed = parseAgentEnvelope(report);
	return parsed.ok ? null : parsed.reason;
}

export function verifierReportCheck(
	criteria: readonly AcceptanceCriterion[],
): (report: string) => string | null {
	return (report: string): string | null => {
		const parsed = parseAgentEnvelope(report);
		if (!parsed.ok) {
			return parsed.reason;
		}
		const match = mapReportedCriteria(criteria, parsed.value.acceptance ?? []);
		return match.ok ? null : `the acceptance does not cover the criteria: ${match.reason}`;
	};
}

/** Keep a persisted outcome small enough for a session document. */
export function boundedOutcome(outcome: AgentSpawnOutcome): PersistedOutcome {
	const evidence: AgentEvidence[] | undefined = outcome.observedCommands?.slice(0, 64);
	return {
		ok: outcome.ok,
		report: outcome.report.slice(0, MAX_REPORT),
		reportLength: outcome.report.length,
		...(outcome.report.length > MAX_REPORT ? { truncated: true } : {}),
		writes: [...new Set(outcome.writes)].slice(0, 256),
		...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
		...(outcome.stopped ? { stopped: true } : {}),
		...(outcome.error ? { error: outcome.error.slice(0, 2000) } : {}),
		...(outcome.paused ? { paused: true } : {}),
		...(outcome.budget ? { budget: outcome.budget } : {}),
		...(outcome.lastTool ? { lastTool: outcome.lastTool } : {}),
		...(outcome.contractError ? { contractError: outcome.contractError.slice(0, 2000) } : {}),
		...(evidence?.length ? { observedCommands: evidence } : {}),
	};
}

export function outcomeReport(outcome: PersistedOutcome | undefined): string {
	return outcome?.report ?? '';
}

export const DEFAULT_REPORT_LIMIT = 4_000;

/** Slice a stored report for one tool call, so the model pages through it instead of a silent clamp. */
export function pageReport(
	report: string,
	offset = 0,
	limit = DEFAULT_REPORT_LIMIT,
): { text: string; offset: number; total: number; hasMore: boolean } {
	const total = report.length;
	const start = Number.isFinite(offset) ? Math.max(0, Math.min(Math.trunc(offset), total)) : 0;
	const size = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), MAX_REPORT)) : DEFAULT_REPORT_LIMIT;
	const end = Math.min(total, start + size);
	return { text: report.slice(start, end), offset: start, total, hasMore: end < total };
}

/** Observed commands whose exact criterion command matches, first; the cap is the evidence budget. */
export function decisiveEvidence(
	observed: readonly AgentEvidence[] | undefined,
	criteria: readonly AcceptanceCriterion[],
): AgentEvidence[] {
	const decisive = (item: AgentEvidence): boolean =>
		item.kind === 'command' && criteria.some((criterion) => criterion.command && commandMatches(item.command, criterion.command));
	const all = [...(observed ?? [])];
	return [...all.filter(decisive), ...all.filter((item) => !decisive(item))];
}

export function notificationFor(
	node: TaskNode,
	run: TaskRun,
	kind: RunNotification['kind'],
	summary: string,
	options: { reason?: string; resumable?: boolean; userStopped?: boolean } = {},
): RunNotification {
	return {
		id: `${run.id}:${kind}`,
		at: Date.now(),
		...(run.batchId ? { batchId: run.batchId } : {}),
		nodeId: node.id,
		title: node.title,
		role: node.role,
		runId: run.id,
		...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
		kind,
		summary: summary.slice(0, 2000),
		...(options.reason ? { reason: options.reason.slice(0, 2000) } : {}),
		...(options.resumable !== undefined ? { resumable: options.resumable } : {}),
		...(options.userStopped ? { userStopped: true } : {}),
	};
}

/** One wording for a notification line, shared by the wake text, task_status and the prompt state. */
export function noticeText(item: RunNotification): string {
	const detail = item.summary || item.reason || '';
	const extra = item.summary && item.reason && item.reason !== item.summary ? ` [${item.reason}]` : '';
	return `${item.nodeId} (${item.role}): ${item.title} — ${item.kind}${detail ? `: ${detail}${extra}` : ''}${
		item.resumable ? '; resumable' : ''
	}`;
}

/** The wake-up body, bounded as a whole so a hundred notices cannot become one giant message. */
export function noticeDigest(items: readonly RunNotification[], budget = MAX_NOTICE_TEXT): string[] {
	const lines: string[] = [];
	let used = 0;
	for (const [index, item] of items.entries()) {
		const line = `- ${noticeText(item)}`;
		if (used + line.length > budget) {
			lines.push(`- (+${items.length - index} more; call task_status)`);
			break;
		}
		lines.push(line);
		used += line.length;
	}
	return lines;
}

/** How many items a notice card carries before it folds the rest into `more`. */
export const NOTICE_CARD_ITEMS = 20;

/**
 * The same facts as `noticeDigest`, structured for the card the chat draws. The digest stays the
 * model's copy: this is only what the reader sees, so a long inbox folds instead of flooding the
 * transcript with a screen of text nobody reads.
 */
export function noticeCard(items: readonly RunNotification[], title = 'Task update'): PromptNotice {
	const counts: Record<string, number> = {};
	for (const item of items) {
		counts[item.kind] = (counts[item.kind] ?? 0) + 1;
	}
	const kept = items.slice(0, NOTICE_CARD_ITEMS);
	return {
		title,
		counts,
		items: kept.map((item) => {
			const detail = item.summary || item.reason || '';
			return {
				id: item.nodeId,
				role: item.role,
				title: item.title,
				kind: item.kind,
				...(detail ? { detail } : {}),
				...(item.resumable ? { resumable: true } : {}),
			};
		}),
		...(items.length > kept.length ? { more: items.length - kept.length } : {}),
	};
}

/**
 * Merge an in-flight inbox into the stored one. Read/claim state is sticky on purpose, but a
 * released claim (`claimedAt = 0`) must win, or a preempted notification turn can never be retried.
 */
export function mergeInbox(
	current: readonly RunNotification[] | undefined,
	incoming: readonly RunNotification[] | undefined,
): RunNotification[] {
	const inbox = new Map((current ?? []).map((item) => [item.id, item]));
	for (const item of incoming ?? []) {
		const before = inbox.get(item.id);
		inbox.set(item.id, {
			...before,
			...item,
			...(before?.readAt || item.readAt ? { readAt: item.readAt ?? before?.readAt } : {}),
			...(item.claimedAt === CLAIM_RELEASED
				? { claimedAt: CLAIM_RELEASED }
				: before?.claimedAt || item.claimedAt
					? { claimedAt: item.claimedAt ?? before?.claimedAt }
					: {}),
		});
	}
	return [...inbox.values()].slice(-MAX_INBOX);
}

export function budgetSummary(budget: BudgetReport | undefined): string {
	if (!budget) {
		return '';
	}
	const limit = (value: number): string => (value > 0 ? String(value) : '∞');
	const usage = budget.usage;
	return `${usage.turns}/${limit(budget.limits.turns)} turns, ${usage.tools}/${limit(budget.limits.tools)} tools, ${usage.tokens}/${limit(budget.limits.tokens)} tokens, ${usage.milliseconds}/${limit(budget.limits.milliseconds)} ms`;
}
