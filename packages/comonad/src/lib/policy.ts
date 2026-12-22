// SPDX-License-Identifier: AGPL-3.0-only
import { deletionTargetsAreOwned, type DeletionOwnership } from './deletions';
import { sandboxAllowsWrites, type SandboxKind, type SandboxMode } from './sandbox';
import { RM_PATTERN } from './shell';
import type { Approval, ApprovalResponse, Capability, DangerPolicy, SessionPolicy, ToolCall, ToolSpec, WorkMode } from './types';

/**
 * Modes, capability gating, user rules, the tool approval policy, the dangerous-command policy and
 * the approval response policy. Pure module.
 *
 * One call walks the layers in this order and leaves at the first one that stops it:
 * capability → network → user rules → tool approval policy. A confirmation then enters the approval
 * response policy (the `Approval` service); a run enters the sandbox (the executor). The rules and
 * the tool approval policy are the two layers a user configures here; sandbox mode is enforced by
 * `lib/sandbox`.
 */

export const MODE_CAPS: Record<WorkMode, ReadonlySet<Capability>> = {
	chat: new Set(),
	ro: new Set(['ro', 'shell_ro']),
	sw: new Set(['ro', 'rw', 'shell_ro', 'shell_test']),
	aw: new Set(['ro', 'rw', 'shell_ro', 'shell_test', 'shell_rw']),
	plan: new Set(['ro', 'shell_ro', 'ro_plan', 'rw_plan']),
};

export const MODE_LABELS: Record<WorkMode, string> = {
	chat: 'Chat — no tools; plain conversation',
	ro: 'Read — read files, read-only shell',
	sw: 'Edit — change files; tests run in a scratch shell',
	aw: 'Execute — change files; any shell command',
	plan: 'Plan — research, then write a plan; everything else read-only',
};

/** Every capability that runs a command. Kept in one place so the gate, rules and the parser agree. */
export function isShellCapability(capability: Capability | undefined): boolean {
	return capability === 'shell_ro' || capability === 'shell_test' || capability === 'shell_rw';
}

/** Whether the capability writes project files, which a sandbox that refuses writes cannot honor. */
export function writesWorkspace(capability: Capability): boolean {
	return capability === 'rw' || capability === 'rw_plan';
}

export const APPROVAL_LABELS: Record<Approval, string> = {
	manual: 'Manual — ask for every call no rule matched',
	whitelist_accept: 'Whitelist — run whitelisted capabilities, ask for the rest',
	blacklist_reject: 'Blacklist — reject blacklisted capabilities, ask for dangerous commands',
	universal_accept: 'Accept all — run everything, ask for dangerous commands',
	universal_reject: 'Reject all — reject every call no rule matched',
};

/** What happens to the danger confirmation the tool approval policy raises. */
export const DANGER_LABELS: Record<DangerPolicy, string> = {
	ask: 'Ask — confirm every dangerous command',
	allow: 'Allow — run dangerous commands without asking',
	llm_review: 'LLM review — a separate model decides; ask me when it declines',
};

export const DANGER_POLICIES: readonly DangerPolicy[] = ['ask', 'allow', 'llm_review'];

export const APPROVAL_RESPONSE_LABELS: Record<ApprovalResponse, string> = {
	ask: 'Ask — send each request to a surface; no surface means deny',
	never: 'Never — deny every approval request without asking',
};

export const SANDBOX_LABELS: Record<SandboxMode, string> = {
	'workspace-read': 'Workspace read — read the workspace and system runtime, write nothing',
	'read-only': 'Read only — read anywhere, write nothing',
	'workspace-write': 'Workspace write — write inside the workspace, read anywhere',
	'danger-full-access': 'No sandbox — read and write anywhere (careful)',
};

/** The short display name of a sandbox mode: the label before the em dash. */
export function sandboxName(mode: SandboxMode): string {
	const [name] = SANDBOX_LABELS[mode].split(' — ');
	return name;
}

/** A mode from a setting or a patch: a value outside the map falls back to the caller's default,
 *  rather than reaching a gate that indexes the map and crashes. Own keys only: `in` would also
 *  accept `toString` and friends off the prototype. */
export function asWorkMode(value: unknown, fallback: WorkMode = 'sw'): WorkMode {
	return typeof value === 'string' && Object.hasOwn(MODE_CAPS, value) ? (value as WorkMode) : fallback;
}

/** A mode stored on disk. An absent key takes the caller's default; a value the build does not know
 *  reads as `ro`, never as a mode that can write. `asWorkMode` keeps the caller's fallback because a
 *  patch that carries a bad mode must leave the current mode alone. */
export function asStoredWorkMode(value: unknown, fallback: WorkMode = 'sw'): WorkMode {
	return value === undefined || value === null ? fallback : asWorkMode(value, 'ro');
}

export function asApproval(value: unknown, fallback: Approval = 'manual'): Approval {
	return typeof value === 'string' && Object.hasOwn(APPROVAL_LABELS, value) ? (value as Approval) : fallback;
}

export function asApprovalResponse(value: unknown, fallback: ApprovalResponse = 'ask'): ApprovalResponse {
	return typeof value === 'string' && Object.hasOwn(APPROVAL_RESPONSE_LABELS, value) ? (value as ApprovalResponse) : fallback;
}

/** A dangerous-command policy from a setting, a session or a patch: unknown values fall back. */
export function asDangerPolicy(value: unknown, fallback: DangerPolicy = 'ask'): DangerPolicy {
	return typeof value === 'string' && (DANGER_POLICIES as readonly string[]).includes(value) ? (value as DangerPolicy) : fallback;
}

export const PRESET_LABELS: Record<string, string> = {
	ask: 'Ask — edit files with approval, sandboxed shell',
	auto: 'Auto — apply edits automatically, no network',
	readonly: 'Read only — inspect without changes',
	full: 'Unrestricted — no file sandbox, network on (careful)',
};

export interface PresetPolicy {
	workMode: WorkMode;
	approval: Approval;
	approvalResponse: ApprovalResponse;
	network: boolean;
	sandboxMode: SandboxMode;
}

export function presetPolicy(preset: string): PresetPolicy {
	switch (preset) {
		case 'auto':
			return { workMode: 'aw', approval: 'universal_accept', approvalResponse: 'ask', network: false, sandboxMode: 'workspace-write' };
		case 'readonly':
			return { workMode: 'ro', approval: 'whitelist_accept', approvalResponse: 'ask', network: false, sandboxMode: 'read-only' };
		case 'full':
			return { workMode: 'aw', approval: 'universal_accept', approvalResponse: 'ask', network: true, sandboxMode: 'danger-full-access' };
		default:
			return { workMode: 'sw', approval: 'manual', approvalResponse: 'ask', network: false, sandboxMode: 'workspace-write' };
	}
}

/** The canonical order of every capability. */
export const CAPABILITY_ORDER: readonly Capability[] = ['ro', 'ro_plan', 'rw', 'rw_plan', 'shell_ro', 'shell_test', 'shell_rw'];

/** Every capability, in canonical order. */
export const ALL_CAPABILITIES: readonly Capability[] = CAPABILITY_ORDER;

/** Capabilities present in every list, in the canonical mode order. */
export function intersectCapabilities(...lists: readonly (readonly Capability[])[]): Capability[] {
	const sets = lists.map((list) => new Set(list));
	return CAPABILITY_ORDER.filter((capability) => sets.every((set) => set.has(capability)));
}

/** A capability list from a session or a delegation: known values only, de-duplicated. */
export function asCapabilities(value: unknown): Capability[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const seen = new Set<Capability>();
	for (const item of value) {
		if (typeof item === 'string' && (ALL_CAPABILITIES as readonly string[]).includes(item)) {
			seen.add(item as Capability);
		}
	}
	return [...seen];
}

/**
 * The effective capabilities of a policy: the explicit set narrowed by the mode. The mode is a
 * ceiling, so an explicit set can only remove capabilities; it can never add one the mode omits.
 * Absent an explicit set, the mode's own set is the effective set.
 */
export function capabilitiesOf(policy: Pick<SessionPolicy, 'workMode' | 'capabilities'>): ReadonlySet<Capability> {
	const ceiling = MODE_CAPS[policy.workMode];
	return policy.capabilities === undefined
		? new Set(ceiling)
		: new Set(intersectCapabilities([...ceiling], policy.capabilities));
}

export function capabilityAllowed(capability: Capability, policy: Pick<SessionPolicy, 'workMode' | 'capabilities'>): boolean {
	return capabilitiesOf(policy).has(capability);
}

/**
 * The whitelist's built-in contents: read-only calls, including the plan reader (`ro_plan`), plus
 * the plan writer (`rw_plan`, which only `plan` mode grants anyway). A user `allow` rule is a separate
 * layer and runs its call directly.
 */
const DEFAULT_WHITELIST: ReadonlySet<Capability> = new Set(['ro', 'shell_ro', 'ro_plan', 'rw_plan']);

/**
 * The blacklist's built-in contents: everything that can write. A user `deny` rule is a separate
 * layer and rejects its call in every policy.
 */
const DEFAULT_BLACKLIST: ReadonlySet<Capability> = new Set(['rw', 'shell_test', 'shell_rw', 'rw_plan']);

export function whitelistedByDefault(capability: Capability): boolean {
	return DEFAULT_WHITELIST.has(capability);
}

export function blacklistedByDefault(capability: Capability): boolean {
	return DEFAULT_BLACKLIST.has(capability);
}

export interface PolicyRule {
	tool: string;
	pattern?: string;
}

export interface RuleSet {
	allow: PolicyRule[];
	ask: PolicyRule[];
	deny: PolicyRule[];
}

export function parseRule(text: string): PolicyRule | null {
	const match = text.trim().match(/^([A-Za-z_][\w.-]*)\s*(?:\(([\s\S]*)\))?$/);
	if (!match) {
		return null;
	}
	const pattern = match[2]?.trim();
	return pattern ? { tool: match[1]!, pattern } : { tool: match[1]! };
}

export function parseRules(config: { allow?: readonly string[]; ask?: readonly string[]; deny?: readonly string[] } | undefined): RuleSet {
	const parse = (list: readonly string[] | undefined) => (list ?? []).map(parseRule).filter((rule): rule is PolicyRule => rule !== null);
	return { allow: parse(config?.allow), ask: parse(config?.ask), deny: parse(config?.deny) };
}

/** A rule set read from a session snapshot: parsed objects, sanitized against `parseRule`'s grammar. */
export function asRuleSet(value: unknown): RuleSet | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const source = value as Record<string, unknown>;
	const list = (raw: unknown): PolicyRule[] => {
		if (!Array.isArray(raw)) {
			return [];
		}
		const rules: PolicyRule[] = [];
		for (const item of raw) {
			if (typeof item === 'string') {
				const rule = parseRule(item);
				if (rule) {
					rules.push(rule);
				}
				continue;
			}
			if (!item || typeof item !== 'object' || Array.isArray(item)) {
				continue;
			}
			const rule = item as Record<string, unknown>;
			const tool = rule.tool;
			const pattern = rule.pattern;
			if (
				typeof tool === 'string' &&
				/^[A-Za-z_][\w.-]*$/.test(tool) &&
				(pattern === undefined || typeof pattern === 'string') &&
				(pattern === undefined || pattern.trim() !== '')
			) {
				rules.push(pattern === undefined ? { tool } : { tool, pattern: pattern.trim() });
			}
		}
		return rules;
	};
	return { allow: list(source.allow), ask: list(source.ask), deny: list(source.deny) };
}

function normalizeTarget(value: string): string {
	return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function callTarget(call: ToolCall, tool: ToolSpec | undefined): string {
	let args: Record<string, unknown>;
	try {
		args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
	} catch {
		return call.arguments;
	}
	const string = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : undefined);
	if (isShellCapability(tool?.capability)) {
		return string('command') ?? '';
	}
	return string('url') ?? string('path') ?? string('file_path') ?? string('file') ?? call.arguments;
}

export function ruleMatches(rule: PolicyRule, call: ToolCall, tool: ToolSpec | undefined): boolean {
	if (rule.tool.toLowerCase() !== call.name.toLowerCase()) {
		return false;
	}
	if (!rule.pattern) {
		return true;
	}
	const target = normalizeTarget(callTarget(call, tool));
	const pattern = rule.pattern.trim();
	const domain = pattern.match(/^domain:(.+)$/i);
	if (domain) {
		try {
			const host = new URL(target).hostname;
			const wanted = domain[1]!.trim().toLowerCase();
			return host.toLowerCase() === wanted || host.toLowerCase().endsWith(`.${wanted}`);
		} catch {
			return false;
		}
	}
	const expression = globToRegExp(pattern);
	if (expression.test(target)) {
		return true;
	}
	if (pattern.endsWith(':*')) {
		const prefix = pattern.slice(0, -2);
		return target === prefix || target.startsWith(`${prefix}:`) || target.startsWith(`${prefix} `);
	}
	if (!pattern.includes('*') && !pattern.includes('?')) {
		return target === pattern || target.startsWith(`${pattern} `) || target.startsWith(`${pattern}/`);
	}
	return false;
}

export function globToRegExp(pattern: string): RegExp {
	const normalized = normalizeTarget(pattern);
	let out = '';
	for (let index = 0; index < normalized.length; index += 1) {
		const char = normalized[index]!;
		if (char === '*') {
			if (normalized[index + 1] === '*') {
				if (normalized[index + 2] === '/') {
					out += '(?:.*/)?';
					index += 2;
				} else {
					out += '.*';
					index += 1;
				}
			} else {
				out += '[^/]*';
			}
			continue;
		}
		out += char === '?' ? '[^/]' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
	}
	return new RegExp(`^${out}$`);
}

/**
 * What the gate is told about the host and the session: the OS sandbox the host can apply, and —
 * when known — the files and directories this session created plus symlink-aware containment for
 * deletions. All of it is read afresh every turn.
 */
export interface GateEnvironment {
	sandbox: SandboxKind;
	/** Workspace-relative files this session created; absent disables the rm exemption. */
	created?: ReadonlySet<string>;
	/** Workspace-relative directories this session created; their subtrees are the session's too. */
	createdDirs?: ReadonlySet<string>;
	/** Symlink-aware containment for a deletion target; production always supplies one. */
	deletionStaysInside?: (absoluteTarget: string) => boolean;
	/** True for a path under a tree only this session can write (its scratch roots). */
	deletionScratch?: (absoluteTarget: string) => boolean;
}

/** Which layer decided. The sandbox is the executor's layer and is not a gate decision. */
export type PolicyStage = 'capability' | 'network' | 'rules' | 'approval';

/**
 * Every layer a decision trace can name. The first seven are the runtime policy pipeline, with
 * `danger-review` between the approval policy and the response; `hook` and `plugin` are the
 * execution gates that can still stop an allowed call before its body runs, and `authorization` is
 * the executor refusing a call the gate never allowed.
 */
export type PolicyLayer = PolicyStage | 'response' | 'sandbox' | 'hook' | 'plugin' | 'authorization' | 'danger-review';

export type PolicyDecision = 'allow' | 'ask' | 'deny' | 'no_match';

/** One layer's decision, as the gate or an execution gate reached it. */
export interface PolicyStep {
	layer: PolicyLayer;
	decision: PolicyDecision;
	matchedRule: string;
	reason: string;
}

export interface GateResult {
	decision: 'allow' | 'confirm' | 'reject';
	reason: string;
	stage: PolicyStage;
	/** A confirmation a subagent's delegated approval must not answer. */
	escalated?: boolean;
	/** The tool approval policy's danger check raised this decision. */
	dangerous?: boolean;
	/** Every layer actually reached, in order, ending with the layer that decided. */
	steps: PolicyStep[];
}

/** The batch view: one result per call, plus the aggregate decision the graph routes on. */
export interface GateBatchResult extends GateResult {
	calls: GateResult[];
}

const EMPTY_PATHS: ReadonlySet<string> = new Set();

/**
 * One call through the pipeline. The order is the contract:
 *
 * 1. capability — the tool exists and the work mode grants it; a capability the sandbox cannot
 *    enforce is not granted either;
 * 2. network — a network tool needs the network access policy on;
 * 3. user rules — deny rejects, ask confirms, allow runs, checked in that order;
 * 4. tool approval policy — only for a call no rule matched; a dangerous command it raises goes
 *    through `dangerousCommands` (ask, allow, or the independent reviewer in the graph).
 *
 * A confirmation is answered by the approval response policy; an allow runs under the sandbox mode.
 */
export function gateCall(
	call: ToolCall,
	tool: ToolSpec | undefined,
	policy: SessionPolicy,
	rules: RuleSet,
	env: GateEnvironment,
): GateResult {
	const steps: PolicyStep[] = [];
	const pass = (layer: PolicyLayer, matchedRule: string, reason: string): void => {
		steps.push({ layer, decision: 'allow', matchedRule, reason });
	};
	const noMatch = (layer: PolicyLayer, reason: string): void => {
		steps.push({ layer, decision: 'no_match', matchedRule: '', reason });
	};
	const decide = (
		decision: 'allow' | 'confirm' | 'reject',
		stage: PolicyStage,
		layer: PolicyLayer,
		fact: PolicyDecision,
		matchedRule: string,
		reason: string,
		escalated = false,
	): GateResult => {
		steps.push({ layer, decision: fact, matchedRule, reason });
		return escalated ? { decision, reason, stage, steps, escalated: true } : { decision, reason, stage, steps };
	};

	// 1. Capability.
	if (!tool) {
		return decide('reject', 'capability', 'capability', 'deny', 'unknown', `unknown tool: ${call.name}`);
	}
	if (!capabilityAllowed(tool.capability, policy)) {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			tool.capability,
			`tool ${call.name} (${tool.capability}) is not allowed in ${
				policy.tools ? 'the delegated capability set' : `mode ${policy.workMode}`
			}`,
		);
	}
	if (policy.tools && !policy.tools.includes(tool.name)) {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			'delegation',
			`tool ${call.name} is not delegated to this agent`,
		);
	}
	if (tool.needsWorkspace && !policy.workingDirectory.trim()) {
		return decide('reject', 'capability', 'capability', 'deny', 'working-directory', `tool ${call.name} needs a working directory`);
	}
	// A shell capability is only honest when the sandbox can enforce it. Without an OS sandbox the
	// only mode that can run a command is the explicit No sandbox mode; every other mode refuses.
	if (isShellCapability(tool.capability) && env.sandbox === 'none' && policy.sandboxMode !== 'danger-full-access') {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			`sandbox:${policy.sandboxMode}`,
			`${call.name} needs an OS sandbox; only the ${sandboxName('danger-full-access')} mode can run commands on this host`,
		);
	}
	// A read-only shell promises an OS-enforced read-only view. The No sandbox mode may run a
	// writable shell unconfined, but it cannot make that promise.
	if (tool.capability === 'shell_ro' && env.sandbox === 'none') {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			'sandbox:none',
			`${call.name} needs an OS sandbox to keep the shell read-only; none is available`,
		);
	}
	// The test shell's whole contract is a workspace that stays read-only while its scratch tree is
	// writable. A sandbox mode that refuses every write cannot keep it.
	if (tool.capability === 'shell_test' && env.sandbox === 'none') {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			'sandbox:none',
			`${call.name} needs an OS sandbox to keep the workspace read-only; none is available`,
		);
	}
	if (tool.capability === 'shell_test' && !sandboxAllowsWrites(policy.sandboxMode)) {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			`sandbox:${policy.sandboxMode}`,
			`${call.name} needs a writable scratch tree; the ${sandboxName(policy.sandboxMode)} sandbox refuses every write`,
		);
	}
	// With no OS sandbox, the network access policy would be unenforceable for an unconfined shell.
	if (isShellCapability(tool.capability) && env.sandbox === 'none' && !policy.network) {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			'sandbox:none',
			`${call.name} needs an OS sandbox to enforce the network access policy; turn network on or install a sandbox`,
		);
	}
	if (writesWorkspace(tool.capability) && !sandboxAllowsWrites(policy.sandboxMode)) {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			tool.capability,
			`${call.name} writes files; the ${sandboxName(policy.sandboxMode)} sandbox refuses every write`,
		);
	}
	// A tool that runs outside the OS sandbox cannot satisfy any mode but the explicit No sandbox
	// one; no rule or policy can make it sandboxed after the fact.
	if ((tool.unsandboxed === true || tool.name.endsWith('_unsandboxed')) && policy.sandboxMode !== 'danger-full-access') {
		return decide(
			'reject',
			'capability',
			'capability',
			'deny',
			'unsandboxed',
			`${call.name} runs outside the OS sandbox; only the ${sandboxName('danger-full-access')} mode can run it`,
		);
	}
	pass('capability', tool.capability, `mode ${policy.workMode} grants ${tool.capability}`);

	// 2. Network.
	if (tool.needsNetwork) {
		if (!policy.network) {
			return decide('reject', 'network', 'network', 'deny', 'off', `tool ${call.name} requires network, which is off`);
		}
		pass('network', 'on', 'the network access policy is on');
	} else {
		noMatch('network', 'the tool does not use the network');
	}

	// 3. User rules, in the order the document defines: deny, then ask, then allow.
	const denied = rules.deny.find((rule) => ruleMatches(rule, call, tool));
	if (denied) {
		return decide('reject', 'rules', 'rules', 'deny', ruleText(denied), `deny rule ${ruleText(denied)} blocks ${call.name}`);
	}
	const asked = rules.ask.find((rule) => ruleMatches(rule, call, tool));
	if (asked) {
		return decide('confirm', 'rules', 'rules', 'ask', ruleText(asked), `ask rule matches ${call.name}`, true);
	}
	const allowed = rules.allow.find((rule) => ruleMatches(rule, call, tool));
	if (allowed) {
		return decide('allow', 'rules', 'rules', 'allow', ruleText(allowed), `allow rule ${ruleText(allowed)}`);
	}
	noMatch('rules', 'no user rule matched');

	// 4. Tool approval policy: reached only when all three rule lists were silent.
	const dangerWhy = inspectDanger(
		call,
		tool,
		env.created
			? {
					workspace: policy.workingDirectory,
					files: env.created,
					dirs: env.createdDirs ?? EMPTY_PATHS,
					inside: env.deletionStaysInside,
					scratch: env.deletionScratch,
				}
			: undefined,
	);
	const dangerRun = (matchedRule: string): GateResult => ({
		...decide(
			'allow',
			'approval',
			'approval',
			'allow',
			matchedRule,
			`dangerous command auto-approved by the policy (${call.name}): ${dangerWhy}`,
		),
		dangerous: true,
	});
	const dangerAsk = (matchedRule: string): GateResult => ({
		...decide(
			'confirm',
			'approval',
			'approval',
			'ask',
			matchedRule,
			`dangerous command requires explicit confirmation (${call.name}): ${dangerWhy}`,
			true,
		),
		dangerous: true,
	});
	switch (policy.approval) {
		case 'manual':
			return decide('confirm', 'approval', 'approval', 'ask', 'manual', 'manual approval');
		case 'whitelist_accept':
			if (whitelistedByDefault(tool.capability)) {
				return decide('allow', 'approval', 'approval', 'allow', `whitelist:${tool.capability}`, `whitelist runs ${tool.capability} calls`);
			}
			return decide('confirm', 'approval', 'approval', 'ask', 'whitelist:other', `whitelist policy asks for ${call.name}`);
		case 'blacklist_reject':
			if (blacklistedByDefault(tool.capability)) {
				return decide(
					'reject',
					'approval',
					'approval',
					'deny',
					`blacklist:${tool.capability}`,
					`blacklist policy rejects ${tool.capability} calls`,
				);
			}
			if (dangerWhy) {
				return policy.dangerousCommands === 'allow'
					? dangerRun('blacklist:dangerous-allowed')
					: dangerAsk('blacklist:dangerous');
			}
			return decide('allow', 'approval', 'approval', 'allow', 'blacklist:other', `blacklist policy runs ${call.name}`);
		case 'universal_accept':
			if (dangerWhy) {
				return policy.dangerousCommands === 'allow'
					? dangerRun('universal_accept:dangerous-allowed')
					: dangerAsk('universal_accept:dangerous');
			}
			return decide('allow', 'approval', 'approval', 'allow', 'universal_accept', 'approval policy accepts every call');
		case 'universal_reject':
			return decide(
				'reject',
				'approval',
				'approval',
				'deny',
				'universal_reject',
				'approval policy rejects every call no rule matched',
			);
	}
}

/** The canonical text of a user rule, shared by matching, `matched_rule` and the policy snapshot. */
export function ruleText(rule: PolicyRule): string {
	return rule.pattern ? `${rule.tool}(${rule.pattern})` : rule.tool;
}

/**
 * The batch view of `gateCall`: a rejection anywhere rejects the batch, otherwise a confirmation
 * anywhere confirms it. Every call is evaluated so every call owns a complete trace; the aggregate
 * keeps the deciding call's reason and steps, and carries escalation so a delegated approval cannot
 * answer it.
 */
export function gateCalls(
	calls: readonly ToolCall[],
	lookup: (name: string) => ToolSpec | undefined,
	policy: SessionPolicy,
	rules: RuleSet,
	env: GateEnvironment,
): GateBatchResult {
	const results = calls.map((call) => gateCall(call, lookup(call.name), policy, rules, env));
	const reject = results.find((gate) => gate.decision === 'reject');
	if (reject) {
		return { ...reject, calls: results };
	}
	const dangerous = results.some((gate) => gate.dangerous === true);
	const confirm = results.find((gate) => gate.decision === 'confirm');
	if (confirm) {
		const escalated = results.some((gate) => gate.escalated === true);
		return {
			...confirm,
			...(escalated ? { escalated: true } : {}),
			...(dangerous ? { dangerous: true } : {}),
			calls: results,
		};
	}
	return {
		decision: 'allow',
		reason: 'allowed by policy',
		stage: 'approval',
		steps: results[0]?.steps ?? [],
		...(dangerous ? { dangerous: true } : {}),
		calls: results,
	};
}

/** The closed vocabulary the gate maps onto graph targets. */
export type PolicyOutcome = 'allow' | 'confirm' | 'reject';

/** One layer's record inside a policy result: the same fact a decision trace stores. */
export type PolicyTrace = PolicyStep;

/** One call as the policy saw it: its decision and every layer that led there. */
export interface PolicyCallResult {
	callId: string;
	decision: PolicyOutcome;
	/** The tool approval policy's danger check raised this call's decision. */
	dangerous?: boolean;
	traces: PolicyTrace[];
}

/** The batch decision the gate routes on, plus each call's own decision and trace. */
export interface PolicyResult {
	outcome: PolicyOutcome;
	reason: string;
	calls: PolicyCallResult[];
	/** A confirmation a delegated agent's approval response must answer, never the user. */
	escalated?: boolean;
}

/**
 * Whether the whole confirmation set is the danger confirmation: every confirming call was raised
 * by the danger check. A user's `ask` rule in the same batch makes the set ineligible, so the
 * independent reviewer can never answer a rule the user wrote.
 */
export function dangerReviewable(result: Pick<PolicyResult, 'calls'>): boolean {
	const confirming = result.calls.filter((call) => call.decision === 'confirm');
	return confirming.length > 0 && confirming.every((call) => call.dangerous === true);
}

/** Everything the policy needs; it knows nothing about graphs, nodes or routes. */
export interface PolicyInput {
	calls: readonly ToolCall[];
	lookup: (name: string) => ToolSpec | undefined;
	policy: SessionPolicy;
	rules: RuleSet;
	env: GateEnvironment;
	/** Whether this turn offers tools at all (the core layout's Tools block or a preset's row). */
	toolsEnabled: boolean;
	/** Whether a tool is switched on in Prompts. */
	toolEnabled: (name: string) => boolean;
	/** The tool names this turn actually offered the model; a call outside it is rejected even
	 * when the policy would allow it. Absent means the turn did not restrict what it offered. */
	offered?: ReadonlySet<string>;
	/** The tool names this turn may execute. This is narrower than the declaration set: Chat and
	 * impersonation pass an empty set, quiet passes its read-only names. Absent means the policy
	 * decides. */
	allowed?: ReadonlySet<string>;
	/** A delegated agent's extra restriction; present only for a subagent. */
	delegated?: (tool: ToolSpec) => boolean;
}

/**
 * The whole tool policy for one batch: turn-level switches, the delegated agent's allowlist, then
 * the per-call pipeline in `gateCalls`. The graph's gate calls this once and maps `outcome` onto a
 * target; nothing here mutates state or knows which node comes next.
 */
export function evaluatePolicy(input: PolicyInput): PolicyResult {
	const rejectAll = (reason: string, matchedRule: string): PolicyResult => ({
		outcome: 'reject',
		reason,
		calls: input.calls.map((call) => ({
			callId: call.id,
			decision: 'reject',
			traces: [{ layer: 'capability', decision: 'deny', matchedRule, reason }],
		})),
	});
	if (!input.toolsEnabled) {
		return rejectAll('the Tools entry is off', 'tools-switch');
	}
	const disabled = input.calls.find((call) => !input.toolEnabled(call.name));
	if (disabled) {
		return rejectAll(`tool ${disabled.name} is switched off in Prompts`, 'tool-switch');
	}
	const notAllowed = input.allowed
		? input.calls.find((call) => !input.allowed!.has(call.name))
		: undefined;
	if (notAllowed) {
		return rejectAll(`tool ${notAllowed.name} is not allowed in this turn`, 'turn');
	}
	const unoffered = input.offered ? input.calls.find((call) => !input.offered!.has(call.name)) : undefined;
	if (unoffered) {
		return rejectAll(`tool ${unoffered.name} was not offered to this turn`, 'offered');
	}
	const delegated = input.delegated;
	if (delegated) {
		const unavailable = input.calls.find((call) => {
			const tool = input.lookup(call.name);
			return !tool || !delegated(tool);
		});
		if (unavailable) {
			return rejectAll(`tool ${unavailable.name} is not available to this subagent`, 'subagent');
		}
	}
	// A malformed call is model output, not a fact: it never runs and never reaches the executor.
	// The turn-level switches above are checked first so a quiet turn's un-offered call is
	// explained as "not offered" and a switched-off tool as "switched off", not as bad JSON.
	const malformed = input.calls.find((call) => call.invalid);
	if (malformed) {
		return rejectAll(`tool call ${malformed.name || malformed.id} was malformed: ${malformed.invalid}`, 'invalid-call');
	}
	const batch = gateCalls(input.calls, input.lookup, input.policy, input.rules, input.env);
	const calls = input.calls.map((call, index): PolicyCallResult => ({
		callId: call.id,
		decision: batch.calls[index]?.decision ?? batch.decision,
		...(batch.calls[index]?.dangerous ? { dangerous: true } : {}),
		traces: batch.calls[index]?.steps ?? batch.steps,
	}));
	if (delegated && batch.decision === 'confirm') {
		// A delegated agent has a fixed `never` approval response: any confirmation is denied
		// without asking, even when the child's own approval policy asked for one.
		const reason = `${batch.reason}; the subagent approval response policy denies without asking`;
		return {
			outcome: 'reject',
			reason,
			calls: calls.map((call): PolicyCallResult => ({
				...call,
				decision: 'reject',
				traces: [
					...call.traces,
					{ layer: 'response', decision: 'deny', matchedRule: input.policy.approvalResponse, reason },
				],
			})),
			...(batch.escalated ? { escalated: true } : {}),
		};
	}
	return {
		outcome: batch.decision,
		reason: batch.reason,
		calls,
		...(batch.escalated ? { escalated: true } : {}),
	};
}

/**
 * Mermaid source for the tool-call pipeline, generated from the tables above so the diagram shown
 * in the settings panel's Flow tab cannot drift from `gateCall`.
 *
 * The frames are the layers the user configures: the capability check, the user's rules, the tool
 * approval policy, the dangerous-command policy and the approval response policy. The sandbox is
 * the executor's last step.
 * Every branch ends in its own `Rejected` / `Asks you` / `Runs` node directly below it; only edges
 * whose two ends are both inside a frame are written inside that frame, because mermaid pulls both
 * ends of an inner edge into the subgraph.
 */
export function gateFlow(): string {
	return [
		'flowchart TD',
		// `call` and `end` are mermaid keywords, so the entry node is `entry`. Hexagons keep a long
		// label from making the chart taller than the pane the way diamonds do.
		'  entry(["a tool call"])',
		'',
		'  subgraph cap["capability"]',
		'    direction TB',
		'    mode{{"work mode grants it?"}}',
		'    net{{"network allowed?"}}',
		'    feasible{{"sandbox can enforce it?"}}',
		'    mode -- yes --> net',
		'    net -- yes --> feasible',
		'  end',
		'',
		'  entry --> mode',
		'  mode -- no --> capReject(["Rejected"])',
		'  net -- no --> netReject(["Rejected"])',
		'  feasible -- no --> feasibleReject(["Rejected"])',
		'  feasible -- yes --> deny',
		'',
		'  subgraph rules["user rules"]',
		'    direction TB',
		'    deny{{"deny rule?"}}',
		'    askRule{{"ask rule?"}}',
		'    allow{{"allow rule?"}}',
		'    deny -- no --> askRule',
		'    askRule -- no --> allow',
		'  end',
		'',
		'  deny -- yes --> denyReject(["Rejected"])',
		'  askRule -- yes --> askRuleAsk(["Asks you"])',
		'  allow -- yes --> allowRun(["Runs"])',
		'  allow -- no --> which',
		'',
		'  subgraph policy["tool approval policy"]',
		'    direction TB',
		'    which{{"no rule matched — which policy?"}}',
		'    manual["manual"]',
		'    whitelist["whitelist_accept"]',
		'    blacklist["blacklist_reject"]',
		'    accept["universal_accept"]',
		'    rejectAll["universal_reject"]',
		'    which --> manual',
		'    which --> whitelist',
		'    which --> blacklist',
		'    which --> accept',
		'    which --> rejectAll',
		'    whitelist --> whitelistQ{{"whitelisted capability?"}}',
		'    blacklist --> blacklistQ{{"blacklisted capability?"}}',
		'    blacklistQ -- no --> blacklistDanger{{"dangerous command?"}}',
		'    accept --> acceptDanger{{"dangerous command?"}}',
		'  end',
		'',
		'  manual --> manualAsk(["Asks you"])',
		'  whitelistQ -- yes --> whitelistRun(["Runs"])',
		'  whitelistQ -- no --> whitelistAsk(["Asks you"])',
		'  blacklistQ -- yes --> blacklistReject(["Rejected"])',
		'  blacklistDanger -- no --> blacklistRun(["Runs"])',
		'  acceptDanger -- no --> acceptRun(["Runs"])',
		'  rejectAll --> rejectAllNode(["Rejected"])',
		'  manualAsk --> toAsk',
		'  whitelistAsk --> toAsk',
		'',
		'  subgraph danger["dangerous commands"]',
		'    direction TB',
		'    dangerWhich{{"dangerous commands policy?"}}',
		'    llmReview["independent LLM review"]',
		'  end',
		'',
		'  acceptDanger -- yes --> dangerWhich',
		'  blacklistDanger -- yes --> dangerWhich',
		'  dangerWhich -- ask --> dangerAsk(["Asks you"])',
		'  dangerWhich -- allow --> dangerRun(["Runs"])',
		'  dangerWhich -- llm_review --> llmReview',
		'  llmReview -- allow --> reviewRun(["Runs"])',
		'  llmReview -- decline --> reviewAsk(["Asks you"])',
		'  llmReview -- unavailable --> reviewUnavailable(["Asks you"])',
		'  dangerAsk --> toAsk',
		'',
		'  subgraph response["approval response policy"]',
		'    direction TB',
		'    toAsk["submit approval request"]',
		'    responseQ{{"ask or never?"}}',
		'    responder{{"a surface answers?"}}',
		'    verdict{{"approved?"}}',
		'    toAsk --> responseQ',
		'    responseQ -- ask --> responder',
		'    responder -- yes --> verdict',
		'  end',
		'',
		'  responseQ -- never --> neverReject(["Rejected"])',
		'  responder -- no --> noResponder(["Rejected"])',
		'  verdict -- no --> verdictReject(["Rejected"])',
		'  verdict -- yes --> sandbox["sandbox mode limits this call"]',
		'  whitelistRun --> sandbox',
		'  blacklistRun --> sandbox',
		'  acceptRun --> sandbox',
		'  allowRun --> sandbox',
		'',
		'  style cap fill:transparent,stroke:#8a8a8a,stroke-dasharray:4 4',
		'  style rules fill:transparent,stroke:#8a8a8a,stroke-dasharray:4 4',
		'  style policy fill:transparent,stroke:#8a8a8a,stroke-dasharray:4 4',
		'  style response fill:transparent,stroke:#8a8a8a,stroke-dasharray:4 4',
		'  style danger fill:transparent,stroke:#8a8a8a,stroke-dasharray:4 4',
		'  classDef reject fill:#6d2f2f,stroke:#c26060,color:#ffffff',
		'  classDef confirm fill:#6d5620,stroke:#d5a33a,color:#ffffff',
		'  classDef run fill:#1e5c39,stroke:#43b581,color:#ffffff',
		'  class capReject,netReject,feasibleReject,denyReject,blacklistReject,rejectAllNode,neverReject,noResponder,verdictReject reject',
		'  class askRuleAsk,manualAsk,whitelistAsk,dangerAsk,reviewAsk,reviewUnavailable,toAsk confirm',
		'  class allowRun,whitelistRun,blacklistRun,acceptRun,dangerRun,reviewRun,sandbox run',
	].join('\n');
}

/** Every pattern that makes a shell command dangerous, with the reason shown to the user and reviewer. */
const DANGEROUS_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
	{ pattern: /\bsudo\b|\bdoas\b/, reason: 'it escalates privileges' },
	{ pattern: /\bchmod\s+(-R\s+)?(777|a\+rwx)\b/i, reason: 'it makes a path world-writable' },
	{ pattern: /\b(curl|wget)\b[^\n|]*\|\s*(ba|z|da|k)?sh\b/i, reason: 'it pipes a download into a shell' },
	{ pattern: /\bgit\s+push\b[^\n]*(--force\b|\s-f\b)/i, reason: 'it force-pushes' },
	{ pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/i, reason: 'it discards git history or untracked files' },
	{ pattern: /\bmkfs\b|\bdd\s+[^\n]*of=\/dev\//i, reason: 'it writes to a raw device' },
	{ pattern: /\b(shutdown|reboot|halt)\b/, reason: 'it powers off or reboots the machine' },
	{ pattern: />\s*\/dev\/(sd|disk|nvme)/i, reason: 'it writes to a raw device' },
	{ pattern: /:\(\)\s*\{[^}]*\}\s*;?\s*:/, reason: 'it defines a fork bomb' },
	{ pattern: /\bdiskutil\b[^\n]*\berase\b/i, reason: 'it erases a disk' },
];

export type DeletionContext = DeletionOwnership;

/**
 * Why this shell call deserves an explicit answer, or `undefined` when it does not. The reason
 * travels to the approval dialog and to the independent reviewer, so both can explain the flag.
 */
export function inspectDanger(call: ToolCall, tool: ToolSpec | undefined, deletion?: DeletionContext): string | undefined {
	if (!isShellCapability(tool?.capability)) {
		return undefined;
	}
	const command = callTarget(call, tool);
	// The test shell writes only its scratch and a private temp tree: its sandbox already answers the
	// deletion question, so an rm there is never a reason to stop. A workspace-writable shell still
	// asks unless every operand lands under a tree this session owns or made.
	if (tool?.capability !== 'shell_test' && RM_PATTERN.test(command) && !(deletion && deletionTargetsAreOwned(command, deletion))) {
		return "it deletes paths outside the session's own files";
	}
	return DANGEROUS_PATTERNS.find(({ pattern }) => pattern.test(command))?.reason;
}

/** Flags shell commands that deserve an explicit prompt even when the policy auto-approves. */
export function isDangerous(call: ToolCall, tool: ToolSpec | undefined, deletion?: DeletionContext): boolean {
	return inspectDanger(call, tool, deletion) !== undefined;
}

export function suggestAllowRule(call: ToolCall, tool: ToolSpec | undefined): string {
	const name = call.name;
	let args: Record<string, unknown> = {};
	try {
		args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
	} catch {
		return name;
	}
	if (isShellCapability(tool?.capability)) {
		const command = typeof args.command === 'string' ? args.command.trim() : '';
		const tokens = command.split(/\s+/).filter((token) => token && !token.startsWith('-'));
		if (tokens.length >= 2) {
			return `${name}(${tokens[0]} ${tokens[1]}:*)`;
		}
		if (tokens.length === 1) {
			return `${name}(${tokens[0]}:*)`;
		}
		return name;
	}
	const url = typeof args.url === 'string' ? args.url : '';
	if (url) {
		try {
			return `${name}(domain:${new URL(url).hostname})`;
		} catch {
			return name;
		}
	}
	const path = args.path ?? args.file_path ?? args.file;
	if (typeof path === 'string' && path.trim()) {
		return `${name}(${normalizeTarget(path)})`;
	}
	return name;
}
