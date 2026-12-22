// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'cordis';
import { planRules } from '../lib/plan-rules';
import { WRITE_TASK_CRITERION_RULE, type TaskGraphInput } from '../lib/task-graph';
import { objectSchema, type ToolContext } from '../lib/types';
import type { WaitUntil } from '../services/runs';

/** The Orchestrator's task tools. Execution lives in `Runs`; these are thin adapters. */

const FAILED = (error: unknown): string => `Error: ${error instanceof Error ? error.message : String(error)}`;

const budgetSchema = {
	type: 'object',
	properties: {
		turns: { type: 'integer', minimum: 0, description: 'Model round trips. 0 = no limit.' },
		tools: { type: 'integer', minimum: 0, description: 'Tool calls. 0 = no limit.' },
		tokens: { type: 'integer', minimum: 0, description: 'Input + output tokens. 0 = no limit.' },
		milliseconds: { type: 'integer', minimum: 0, description: 'Wall-clock milliseconds. 0 = no limit.' },
	},
	additionalProperties: false,
	description: 'Per-task native budget; each dimension can only tighten the role/global default.',
};

const acceptanceSchema = {
	type: 'object',
	properties: {
		id: { type: 'string', description: 'Slug, unique within the node.' },
		description: { type: 'string', description: 'What must be true; testable by a reviewer.' },
		check: { type: 'string', enum: ['evidence', 'review', 'command'] },
		command: { type: 'string', description: 'Required for a command criterion; the tester runs it exactly.' },
		files: { type: 'array', items: { type: 'string' }, description: 'Context for the verifier.' },
	},
	required: ['id', 'description', 'check'],
	additionalProperties: false,
};

const nodeSchema = {
	type: 'object',
	properties: {
		id: { type: 'string', description: 'Slug, unique in the task graph.' },
		title: { type: 'string' },
		role: { type: 'string', description: 'A built-in or project role id.' },
		objective: { type: 'string' },
		inputs: { type: 'string', description: 'What the worker receives.' },
		outputs: { type: 'string', description: 'The expected deliverable.' },
		writes: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths this task may modify.' },
		capabilities: { type: 'array', items: { type: 'string' } },
		network: { type: 'boolean' },
		dependsOn: { type: 'array', items: { type: 'string' } },
		acceptance: { type: 'array', minItems: 1, maxItems: 8, items: acceptanceSchema },
		maxAttempts: { type: 'integer', minimum: 1, maximum: 3 },
		budget: budgetSchema,
		maxResumes: { type: 'integer', minimum: 0, maximum: 10 },
	},
	required: ['id', 'title', 'role', 'objective', 'acceptance'],
	additionalProperties: false,
};

function rulesOf(ctx: Context, toolCtx: ToolContext) {
	return planRules({
		policy: toolCtx.policy,
		visible: new Set(ctx.tools.visible(toolCtx.policy).map((tool) => tool.name)),
	});
}

orchestrateTools.inject = ['tools', 'orchestrator', 'runs'];

function handlesText(handles: Array<{ taskId: string; runId: string; status: string; queuePosition?: number; childSessionId?: string }>): string {
	if (!handles.length) {
		return '';
	}
	return [
		'Handles:',
		...handles.map(
			(handle) =>
				`- ${handle.taskId}: ${handle.status}, run ${handle.runId}${handle.queuePosition ? `, queue #${handle.queuePosition}` : ''}${
					handle.childSessionId ? `, child ${handle.childSessionId}` : ''
				}`,
		),
	].join('\n');
}

function warningsText(warnings: readonly string[]): string {
	return warnings.length ? `\n\nWarnings:\n${[...new Set(warnings)].map((warning) => `- ${warning}`).join('\n')}` : '';
}

export function orchestrateTools(ctx: Context): void {
	ctx.tools.register({
		name: 'task_graph',
		description:
			`Record or revise the Orchestrator task graph. Send the complete desired node set on every revision; in-flight nodes are frozen individually. ${WRITE_TASK_CRITERION_RULE}. mode "auto" lets the runtime start ready nodes itself; "model" waits for delegate. Dependencies must be acyclic. The runtime derives a fixed independent reviewer/tester for review/command criteria.`,
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		serial: true,
		parameters: objectSchema(
			{
				objective: { type: 'string', description: 'The user goal this task graph serves.' },
				nodes: { type: 'array', minItems: 1, maxItems: 32, items: nodeSchema },
				mode: { type: 'string', enum: ['model', 'auto'], description: 'Who starts ready nodes. Default from settings.' },
			},
			['objective', 'nodes'],
		),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: the task graph is only available to the Orchestrator';
			}
			const input = args as TaskGraphInput;
			const rules = rulesOf(ctx, toolCtx);
			try {
				const result = await ctx.orchestrator.run(access, async () =>
					ctx.orchestrator.recordTaskGraph(access, input, rules),
				);
				await ctx.runs.afterGraphChange(access.sessionId);
				return `${ctx.runs.status(access.sessionId)}${warningsText(result.warnings)}`;
			} catch (error) {
				return FAILED(error);
			}
		},
	});

	ctx.tools.register({
		name: 'delegate',
		description:
			'Dispatch 1..8 ready tasks to the durable background queue. Returns immediately; never waits. Failures never abort siblings. After a successful dispatch, write one short sentence naming what was dispatched and end the turn: do not call task_wait or poll task_status. A runtime task update starts a later turn when a task finishes or pauses.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: true,
		serial: true,
		parameters: objectSchema(
			{
				tasks: {
					type: 'array',
					minItems: 1,
					maxItems: 8,
					items: { type: 'string' },
					description: 'Ready task ids from the current graph.',
				},
			},
			['tasks'],
		),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: delegation is only available to the Orchestrator';
			}
			const input = args as { tasks?: unknown };
			const tasks = Array.isArray(input.tasks)
				? input.tasks.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
				: [];
			if (!tasks.length) {
				return 'Error: tasks must name at least one task id';
			}
			try {
				const result = await ctx.runs.delegate(access, tasks, {
					...(toolCtx.callId ? { callId: toolCtx.callId } : {}),
				});
				return [
					`Batch ${result.batchId}: dispatched ${result.handles.length} task(s)`,
					handlesText(result.handles),
					'',
					result.note,
				]
					.filter(Boolean)
					.join('\n');
			} catch (error) {
				return FAILED(error);
			}
		},
	});

	ctx.tools.register({
		name: 'task_wait',
		description:
			'Explicit foreground wait for selected tasks. Use only when the user asked to wait for them or the current answer cannot be produced without their result; never use it just to check progress. until "settled" waits for the worker run; "verified" waits for the final accepted/rejected/paused/blocked state. On timeout it returns the current snapshot instead of failing.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		serial: true,
		parameters: objectSchema(
			{
				tasks: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string' } },
				mode: { type: 'string', enum: ['any', 'all'], description: 'Default all.' },
				until: { type: 'string', enum: ['settled', 'verified'], description: 'Default verified.' },
				timeoutMs: {
					type: 'integer',
					minimum: 0,
					maximum: 600000,
					description: 'Default 60000; 0 waits until the turn stops.',
				},
			},
			['tasks'],
		),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: task waiting is only available to the Orchestrator';
			}
			const input = args as {
				tasks?: unknown;
				mode?: 'any' | 'all';
				until?: WaitUntil;
				timeoutMs?: number;
			};
			const tasks = Array.isArray(input.tasks)
				? input.tasks.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
				: [];
			if (!tasks.length) {
				return 'Error: tasks must name at least one task id';
			}
			try {
				const result = await ctx.runs.wait(
					access.sessionId,
					tasks,
					{
						...(input.mode ? { mode: input.mode } : {}),
						...(input.until ? { until: input.until } : {}),
						...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
					},
					toolCtx.signal,
				);
				return [
					result.timedOut ? `Timed out after ${result.elapsedMs} ms.` : `Waited ${result.elapsedMs} ms.`,
					`Satisfied: ${result.check.satisfied.join(', ') || 'none'}; pending: ${result.check.pending.join(', ') || 'none'}`,
					handlesText(result.handles),
					'',
					result.board,
					result.details ? `\n${result.details}` : '',
				]
					.filter(Boolean)
					.join('\n');
			} catch (error) {
				return FAILED(error);
			}
		},
	});

	ctx.tools.register({
		name: 'task_cancel',
		description:
			'Cancel selected active runs, or all active runs in this chat. Nothing is cancelled automatically when a sibling fails; this tool is how the Orchestrator decides. Queued, running and verifying runs stop; independent siblings keep running.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		serial: true,
		parameters: objectSchema({
			tasks: { type: 'array', items: { type: 'string' }, description: 'Task ids; omit when all is true.' },
			all: { type: 'boolean', description: 'Cancel every active run in this chat.' },
			reason: { type: 'string', description: 'Why the work is stopped; shown in the board and audit.' },
		}),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: cancellation is only available to the Orchestrator';
			}
			const input = args as { tasks?: unknown; all?: boolean; reason?: string };
			const tasks = Array.isArray(input.tasks)
				? input.tasks.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
				: [];
			if (!tasks.length && input.all !== true) {
				return 'Error: name tasks or set all: true';
			}
			try {
				const handles = await ctx.runs.cancel(
					access.sessionId,
					input.all === true ? undefined : tasks,
					input.reason?.trim() || 'cancelled by the Orchestrator',
				);
				return [handlesText(handles), '', ctx.runs.board(access.sessionId)].filter(Boolean).join('\n');
			} catch (error) {
				return FAILED(error);
			}
		},
	});

	ctx.tools.register({
		name: 'task_status',
		description:
			'Read the task board, scheduler mode, concurrency, active/queued runs, queue positions, unread completion notices, rejection reasons, child/verifier sessions and recent coordination messages.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema({
			tasks: { type: 'array', items: { type: 'string' }, description: 'Only show these task ids; omit for the whole graph.' },
		}),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: task status is only available to the Orchestrator';
			}
			if (!access.get()) {
				return 'No task graph exists for this chat.';
			}
			const wanted = (args as { tasks?: unknown }).tasks;
			const ids = Array.isArray(wanted) ? wanted.filter((id): id is string => typeof id === 'string') : [];
			const status = ctx.runs.status(access.sessionId);
			if (!ids.length) {
				return status;
			}
			const details = ids
				.map((id) => ctx.runs.handles(access.sessionId, [id])[0])
				.filter(Boolean)
				.map((handle) => `- ${handle!.taskId}: ${handle!.status}, run ${handle!.runId}`);
			return `${status}\n\n${details.join('\n')}`;
		},
	});

	ctx.tools.register({
		name: 'task_report',
		description:
			"Read the worker's own final report for a task, paged. A completion notice carries only a clamped summary (2,000 characters); this returns the stored report (up to 20,000 characters) from the newest run, states when it is a stored prefix of a longer report, and pages with offset/limit. Use it before judging or summarising work whose notice was cut short.",
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema(
			{
				task: { type: 'string', description: 'Task id from the board.' },
				offset: { type: 'number', description: 'Character offset to start at (default 0).' },
				limit: { type: 'number', description: 'Characters to return (default 4000, max 20000).' },
			},
			['task'],
		),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: task reports are only available to the Orchestrator';
			}
			const input = args as { task?: unknown; offset?: unknown; limit?: unknown };
			const task = typeof input.task === 'string' ? input.task.trim() : '';
			if (!task) {
				return 'Error: task must name one task id';
			}
			const offset = typeof input.offset === 'number' && Number.isFinite(input.offset) ? input.offset : 0;
			const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? input.limit : undefined;
			return ctx.runs.report(access.sessionId, task, offset, limit);
		},
	});

	ctx.tools.register({
		name: 'resume',
		description:
			'Resume 1..8 paused or interrupted tasks in the background. A paused worker continues its child transcript; an interrupted verification restarts only the verifier. Returns immediately; end the turn after a one-line dispatch summary and wait for a runtime task update. If the user explicitly asked to wait, call task_wait afterwards.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: true,
		serial: true,
		parameters: objectSchema(
			{
				tasks: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' } },
				budget: budgetSchema,
			},
			['tasks'],
		),
		async execute(args, toolCtx) {
			const access = toolCtx.taskGraph;
			if (!access) {
				return 'Error: resuming is only available to the Orchestrator';
			}
			const input = args as { tasks?: unknown; budget?: unknown };
			const tasks = Array.isArray(input.tasks)
				? input.tasks.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
				: [];
			if (!tasks.length) {
				return 'Error: tasks must name at least one paused or interrupted task id';
			}
			try {
				const result = await ctx.runs.resume(access, tasks, {
					...(input.budget ? { budget: input.budget as never } : {}),
				});
				return [
					handlesText(result.handles),
					...(result.notes ?? []),
					'',
					result.note,
				]
					.filter(Boolean)
					.join('\n');
			} catch (error) {
				return FAILED(error);
			}
		},
	});
}
