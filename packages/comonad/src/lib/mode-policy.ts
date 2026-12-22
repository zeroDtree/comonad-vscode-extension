// SPDX-License-Identifier: AGPL-3.0-only
import { sandboxAllowsWrites } from './sandbox';
import type { GenerationTrigger } from './generations';
import type { PlanRules } from './plan-rules';
import type { SessionPolicy } from './types';

/**
 * The stable half of the Work mode prompt: every mode's policy, never the current one. It lives in
 * the system prefix so switching mode does not rewrite a single byte of it.
 *
 * The current mode and its concrete restrictions travel in the runtime message; see
 * `modeRuntimeGuidance`.
 */
export const MODE_POLICY_BODY = `CHAT:
- Conversation only. No tool may be called.

READ:
- Read files, search the workspace, inspect diagnostics and run read-only shell.
- No file modification and no write-capable shell.

EDIT:
- All READ capabilities.
- Create and modify workspace files.
- Run tests in the writable scratch shell.
- No unrestricted shell.

EXECUTE:
- All EDIT capabilities.
- Run unrestricted shell commands and manage background shell processes inside the sandbox.

PLAN:
- Read and inspect, and read or write plan files.
- Do not modify project files and do not run a write-capable shell.
- The recorded plan is the deliverable; implementation belongs to a later Edit/Execute turn.

A declared tool is not permission to run it. If the current mode does not authorize a tool,
the call is refused and audited; do not retry it under a different interpretation.`;

/** The actionable refusal a task graph gives when a capability is missing. */
function limitSentence(rules: PlanRules): string {
	const limits = [
		...(rules.canDelegateWrites ? [] : ['a task that needs rw']),
		...(rules.canCommandCriteria ? [] : ['a task with a command criterion']),
	];
	return limits.length > 0
		? `task_graph, delegate and resume refuse ${limits.join(' or ')}; never plan one.`
		: '';
}

/** The Plan deliverable paragraph, shared by the runtime prompt and its tests. */
function planDeliverable(rules: PlanRules): string {
	if (rules.deliverable === 'plan-file') {
		if (rules.canCreatePlan && rules.canEditPlan) {
			return 'Record the implementation plan yourself with write_plan, or revise a recorded plan with edit_plan; the recorded plan is the deliverable. After write_plan or edit_plan, stop and summarize the research and the plan for the user. Do not start implementation or delegate anything after writing the plan: the user starts it from the plan card, which switches modes and sends a new turn.';
		}
		if (rules.canCreatePlan) {
			return 'Record the implementation plan yourself with write_plan; the recorded plan is the deliverable. After write_plan, stop and summarize the research and the plan for the user. Do not start implementation or delegate anything after writing the plan: the user starts it from the plan card, which switches modes and sends a new turn.';
		}
		if (rules.canEditPlan) {
			return 'Revise the recorded plan yourself with edit_plan; the plan file is the deliverable. edit_plan edits only an existing plan, so if this chat has no plan file, put the implementation plan in your summary instead. After edit_plan, stop and summarize the research and the plan for the user. Do not start implementation or delegate anything after editing the plan: the user starts it from the plan card, which switches modes and sends a new turn.';
		}
	}
	return 'This session cannot write plan files: put the implementation plan in your final summary and stop. Do not start implementation or delegate anything; the user can switch to a write-capable mode to implement.';
}

/** The Plan-mode block: read-only research, plan-file delivery and delegation limits. */
function planRuntimeGuidance(rules: PlanRules): string {
	const readers = rules.canReadPlans
		? ' list_plans and read_plan show the plans recorded for this chat.'
		: '';
	return [
		'This is Plan mode: the session is read-only. Answer directly when a few read-only calls are enough; otherwise delegate only read-only research nodes (roles without rw) with evidence or review acceptance criteria. For a standalone verification node, prefer evidence criteria: a tester/reviewer node with command or review criteria is verified again.',
		limitSentence(rules),
		planDeliverable(rules),
		`Do not implement or delegate write work in this turn.${readers}`,
	].filter(Boolean).join('\n\n');
}

/**
 * The per-turn half of the Work mode prompt. It is safe to change every turn: the runtime block
 * travels as a model-only message after the cached system prefix and history.
 */
export function modeRuntimeGuidance(
	policy: SessionPolicy,
	rules: PlanRules,
	trigger?: GenerationTrigger,
): string {
	const lines: string[] = [];
	if (trigger === 'impersonate') {
		lines.push('This is an impersonation: no tool may be called; write the next user message.');
	} else if (trigger === 'quiet') {
		lines.push('This is a quiet turn: only read-only tools may run; ask_user, message, memory, todo_write, delegate and resume are unavailable; do not write files or run a write/test shell.');
	} else {
		switch (policy.workMode) {
			case 'chat':
				lines.push('This is Chat mode: tools are declared only to keep the request prefix stable; no tool may be called.');
				break;
			case 'plan':
				lines.push(planRuntimeGuidance(rules));
				break;
			case 'ro':
				lines.push('This session is read-only: delegate only read-only tasks; tell the user to switch to Edit or Execute for writes.');
				break;
			case 'sw':
				lines.push(sandboxAllowsWrites(policy.sandboxMode)
					? 'This session can edit files and run tests in the scratch shell; unrestricted shell is not available.'
					: 'This session cannot write files: the current sandbox refuses every write; change the sandbox to edit files.');
				break;
			case 'aw':
				lines.push(sandboxAllowsWrites(policy.sandboxMode)
					? 'This session can edit files and run unrestricted shell commands within the sandbox.'
					: 'This session cannot write files: the current sandbox refuses every write; change the sandbox to edit files.');
				break;
		}
		if (policy.workMode !== 'plan' && policy.workMode !== 'chat') {
			const limits = limitSentence(rules);
			if (limits) {
				lines.push(limits);
			}
			if (!rules.canWrite && rules.capabilities.has('rw') && sandboxAllowsWrites(policy.sandboxMode)) {
				lines.push('The tracked write tools are switched off in Prompts; enable write_file, edit_text or edit_ranges to run write tasks.');
			}
		}
	}
	lines.push('This runtime state applies to the current turn only; it supersedes any earlier runtime state.');
	return lines.filter(Boolean).join('\n\n');
}
