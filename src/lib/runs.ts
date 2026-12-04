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
	type TaskNode,
	type TaskRun,
	type TaskRunStatus,
	type TaskStatus,
} from './task-graph';
import type { AgentSpawnOutcome } from './types';

/** Pure helpers shared by the Runs service and its tests. Nothing here touches a session or a model. */

export const MAX_RUN_HISTORY = 256;
export const MAX_INBOX = 200;
export const MAX_REPORT = 20_000;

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
	options: { reason?: string; resumable?: boolean } = {},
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
	};
}

export function budgetSummary(budget: BudgetReport | undefined): string {
	if (!budget) {
		return '';
	}
	const limit = (value: number): string => (value > 0 ? String(value) : '∞');
	const usage = budget.usage;
	return `${usage.turns}/${limit(budget.limits.turns)} turns, ${usage.tools}/${limit(budget.limits.tools)} tools, ${usage.tokens}/${limit(budget.limits.tokens)} tokens, ${usage.milliseconds}/${limit(budget.limits.milliseconds)} ms`;
}
