// SPDX-License-Identifier: AGPL-3.0-only
import { Service, type Context } from 'cordis';
import {
	resolveProviderLayers,
	type ModelInfo,
	type ProviderEntry,
	type ProviderLayer,
	type ProviderMap,
} from '@comonad/model';
import { BUILTIN_ROLES, READ_ONLY_GRANT, type AgentRole, type SubagentGrant } from '../lib/agents';
import { normalizeBudget, type BudgetLimits, type SubagentBudgetMode } from '../lib/budget';
import { asReasoningEffort } from '../lib/effort';
import { asApproval, asApprovalResponse, asDangerPolicy, asStoredWorkMode, asWorkMode, MODE_CAPS, parseRules, type RuleSet } from '../lib/policy';
import {
	DEFAULT_COMPACTION_HEADROOM,
	DEFAULT_COMPACTION_RETAIN_PERCENT,
	MAX_COMPACTION_HEADROOM,
	MAX_COMPACTION_RETAIN_PERCENT,
	MIN_COMPACTION_RETAIN_PERCENT,
	type ContextForm,
} from '../lib/prompt';
import { parsePromptLayout, parseToolLayout, type PromptBlockSetting, type ToolPromptSetting } from '../lib/prompt-layout';
import { asSandboxMode, DEFAULT_SANDBOX_MODE, NO_OS_SANDBOX_MODE_LOCK, sandboxModeForHost, sandboxModeSelectable } from '../lib/sandbox';
import type { Approval, ApprovalResponse, Capability, DangerPolicy, ReasoningEffort, SandboxMode, SessionPolicy, WorkMode } from '../lib/types';
import type { Host, SettingsScope } from './host';

/** Typed view over the `comonad.*` settings section. */

/** How a tool card starts out: folded to its header, folded with a preview, or open. */
export type ToolCardMode = 'collapsed' | 'preview' | 'open';
export const TOOL_CARD_MODES: readonly ToolCardMode[] = ['collapsed', 'preview', 'open'];

/** The folded height of a long user prompt, in rows; also how many rows count as long. */
export const DEFAULT_PROMPT_FOLD_LINES = 10;
export const MIN_PROMPT_FOLD_LINES = 3;
export const MAX_PROMPT_FOLD_LINES = 40;

/** Whether a settled turn starts with its thoughts and tool calls hidden. */
export const DEFAULT_AUTO_COLLAPSE_PROCESS = false;

/** Default `grep_files` hit cap; the previous hardcoded 200 was tight for code search. */
export const DEFAULT_GREP_MAX_HITS = 1000;
export const MIN_GREP_MAX_HITS = 50;
export const MAX_GREP_MAX_HITS = 5000;

/** The root agent is unlimited unless the user sets a budget; a child gets a focused default. */
export const DEFAULT_ROOT_BUDGET: BudgetLimits = { turns: 0, tools: 0, tokens: 0, milliseconds: 0 };
export const DEFAULT_SUBAGENT_BUDGET: BudgetLimits = { turns: 24, tools: 100, tokens: 0, milliseconds: 0 };
export const SUBAGENT_BUDGET_MODES: readonly SubagentBudgetMode[] = ['inherit', 'custom'];
export const DEFAULT_SUBAGENT_BUDGET_MODE: SubagentBudgetMode = 'inherit';

/** The global pool for workers and verifiers. */
export const DEFAULT_SUBAGENT_CONCURRENCY = 4;
export const MIN_SUBAGENT_CONCURRENCY = 1;
export const MAX_SUBAGENT_CONCURRENCY = 32;
export const ORCHESTRATION_MODES = ['model', 'auto'] as const;
export type OrchestrationMode = (typeof ORCHESTRATION_MODES)[number];
export const DEFAULT_ORCHESTRATION_MODE: OrchestrationMode = 'model';


export const DEFAULT_BACKGROUND_NOTIFICATIONS = true;

/** What happens to old session scratch trees when the extension starts. */
export type ScratchCleanupMode = 'manual' | 'on-open';
export const SCRATCH_CLEANUP_MODES: readonly ScratchCleanupMode[] = ['manual', 'on-open'];
export const DEFAULT_SCRATCH_CLEANUP: ScratchCleanupMode = 'on-open';
export const DEFAULT_SCRATCH_RETAIN_DAYS = 7;
export const MAX_SCRATCH_RETAIN_DAYS = 365;

/**
 * A provider layer is one settings scope's `providers` object: complete provider entries, or
 * `null` to disable an id inherited from the other scope. There is no shipped/default set.
 * Model facts (windows, prices, thinking quirks) are not configured here: the definition carries
 * them and the merge engine layers them under the instance at resolve time.
 */
const PROVIDER_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_PROVIDER_INSTANCES = 64;
const PROVIDER_FIELDS = new Set([
	'id',
	'provider',
	// Retired: parsed only to report the rename to `wire`.
	'protocol',
	'wire',
	'base',
	'model',
	'keyEnv',
	'chatPath',
	'modelsPath',
	'auth',
	'headers',
	'options',
	'models',
	'modelRules',
	'retry',
	'timeouts',
	'fallback',
	'keySource',
	// Runtime-only; accepted and stripped so a round-trip cannot persist it.
	'origin',
]);

export interface ProviderLayerResult {
	providers: ProviderLayer;
	errors: string[];
}

function httpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === 'http:' || url.protocol === 'https:';
	} catch {
		return false;
	}
}

function optionalString(value: unknown, path: string, errors: string[]): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== 'string' || !value.trim()) {
		errors.push(`${path}: expected a non-empty string`);
		return undefined;
	}
	return value.trim();
}

function providerEntry(
	name: string,
	raw: Record<string, unknown>,
	path: string,
	errors: string[],
): ProviderEntry | undefined {
	const unknown = Object.keys(raw).filter((key) => !PROVIDER_FIELDS.has(key));
	if (unknown.length) {
		errors.push(`${path}: unknown field(s): ${unknown.join(', ')}`);
	}
	if (raw.id !== undefined && (typeof raw.id !== 'string' || raw.id !== name)) {
		errors.push(`${path}.id: must match the map key "${name}"`);
	}
	const base = typeof raw.base === 'string' ? raw.base.trim() : '';
	const model = typeof raw.model === 'string' ? raw.model.trim() : '';
	if (!base) {
		errors.push(`${path}.base: expected a non-empty URL`);
	} else if (!httpUrl(base)) {
		errors.push(`${path}.base: expected an http(s) URL`);
	} else {
		const url = new URL(base);
		if (url.username || url.password) {
			errors.push(`${path}.base: must not contain credentials`);
		}
	}
	if (!model) {
		errors.push(`${path}.model: expected a non-empty model id`);
	}
	if (!base || !model || !httpUrl(base) || errors.some((error) => error.startsWith(`${path}.base:`))) {
		return undefined;
	}
	const instance: ProviderEntry = { id: name, base, model };
	const provider = optionalString(raw.provider, `${path}.provider`, errors);
	if (provider) {
		instance.provider = provider;
	}
	const protocol = optionalString(raw.protocol, `${path}.protocol`, errors);
	if (protocol) {
		errors.push(`${path}.protocol: renamed to "wire" (one of the provider's declared wires, e.g. "chat-completions" or "messages")`);
	}
	const wire = optionalString(raw.wire, `${path}.wire`, errors);
	if (wire) {
		instance.wire = wire;
	}
	const chatPath = optionalString(raw.chatPath, `${path}.chatPath`, errors);
	if (chatPath) {
		instance.chatPath = chatPath;
	}
	const modelsPath = optionalString(raw.modelsPath, `${path}.modelsPath`, errors);
	if (modelsPath) {
		instance.modelsPath = modelsPath;
	}
	if (raw.keyEnv === null) {
		instance.keyEnv = null;
	} else if (typeof raw.keyEnv === 'string') {
		const name = raw.keyEnv.trim();
		if (name) {
			instance.keyEnv = name;
		} else {
			instance.keyEnv = null;
		}
	} else if (Array.isArray(raw.keyEnv)) {
		const names = raw.keyEnv.map((item) => String(item).trim()).filter(Boolean);
		instance.keyEnv = names.length ? names : null;
	} else if (raw.keyEnv !== undefined) {
		errors.push(`${path}.keyEnv: expected a string, an array of strings, or null`);
	}
	const auth = sanitizeAuth(raw.auth);
	if (auth) {
		instance.auth = auth;
	} else if (raw.auth !== undefined) {
		errors.push(`${path}.auth: expected a bearer/header/query object`);
	}
	if (raw.headers !== undefined) {
		if (!raw.headers || typeof raw.headers !== 'object' || Array.isArray(raw.headers)) {
			errors.push(`${path}.headers: expected an object of string values`);
		} else {
			const headers = sanitizeStringMap(raw.headers);
			if (headers) {
				instance.headers = headers;
			}
		}
	}
	if (raw.options !== undefined) {
		if (!raw.options || typeof raw.options !== 'object' || Array.isArray(raw.options)) {
			errors.push(`${path}.options: expected an object`);
		} else {
			const options = sanitizeRecord(raw.options);
			if (options) {
				instance.options = options;
			}
		}
	}
	if (raw.models !== undefined) {
		if (!raw.models || typeof raw.models !== 'object' || Array.isArray(raw.models)) {
			errors.push(`${path}.models: expected an object of model facts`);
		} else {
			const models = sanitizeModelFacts(raw.models);
			if (models) {
				instance.models = models;
			}
		}
	}
	const rules = raw.modelRules;
	if (rules !== undefined) {
		if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
			errors.push(`${path}.modelRules: expected an object`);
		} else {
			const rule = rules as Record<string, unknown>;
			const modelRules: { prefix?: string; skip?: string } = {};
			if (rule.prefix !== undefined) {
				if (typeof rule.prefix === 'string') {
					modelRules.prefix = rule.prefix;
				} else {
					errors.push(`${path}.modelRules.prefix: expected a string`);
				}
			}
			if (rule.skip !== undefined) {
				if (typeof rule.skip === 'string') {
					try {
						new RegExp(rule.skip);
						modelRules.skip = rule.skip;
					} catch {
						errors.push(`${path}.modelRules.skip: expected a valid regular expression`);
					}
				} else {
					errors.push(`${path}.modelRules.skip: expected a string`);
				}
			}
			if (modelRules.prefix !== undefined || modelRules.skip !== undefined) {
				instance.modelRules = modelRules;
			}
		}
	}
	if (raw.retry !== undefined) {
		if (!raw.retry || typeof raw.retry !== 'object' || Array.isArray(raw.retry)) {
			errors.push(`${path}.retry: expected an object`);
		} else {
			const retry = sanitizeRetry(raw.retry);
			if (retry) {
				instance.retry = retry;
			}
		}
	}
	if (raw.timeouts !== undefined) {
		if (!raw.timeouts || typeof raw.timeouts !== 'object' || Array.isArray(raw.timeouts)) {
			errors.push(`${path}.timeouts: expected an object of millisecond clocks`);
		} else {
			const timeouts: { connectMs?: number; idleMs?: number; progressMs?: number } = {};
			for (const clock of ['connectMs', 'idleMs', 'progressMs'] as const) {
				const value = (raw.timeouts as Record<string, unknown>)[clock];
				if (value === undefined) {
					continue;
				}
				if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
					errors.push(`${path}.timeouts.${clock}: expected a positive number of milliseconds`);
				} else {
					timeouts[clock] = value;
				}
			}
			if (Object.keys(timeouts).length) {
				instance.timeouts = timeouts;
			}
		}
	}
	if (raw.fallback !== undefined) {
		if (!Array.isArray(raw.fallback)) {
			errors.push(`${path}.fallback: expected an array of provider ids`);
		} else {
			const fallback = raw.fallback.map((item) => String(item).trim()).filter(Boolean);
			if (fallback.length) {
				instance.fallback = [...new Set(fallback)];
			}
		}
	}
	if (raw.keySource !== undefined) {
		if (raw.keySource === 'keychain' || raw.keySource === 'env') {
			instance.keySource = raw.keySource;
		} else {
			errors.push(`${path}.keySource: expected "keychain" or "env"`);
		}
	}
	return instance;
}

/** Parses one settings layer. Invalid entries are dropped from the runtime view and reported. */
export function sanitizeProviderLayer(value: unknown, label = 'providers'): ProviderLayerResult {
	const providers: ProviderLayer = {};
	const errors: string[] = [];
	if (value === undefined) {
		return { providers, errors };
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		errors.push(`${label}: expected an object of provider entries`);
		return { providers, errors };
	}
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length > MAX_PROVIDER_INSTANCES) {
		errors.push(`${label}: at most ${MAX_PROVIDER_INSTANCES} providers (found ${entries.length})`);
	}
	for (const [rawName, raw] of entries.slice(0, MAX_PROVIDER_INSTANCES)) {
		const name = rawName.trim().toLowerCase();
		if (!PROVIDER_NAME.test(name) || name.length > 64 || UNSAFE_PROVIDER_KEYS.has(name)) {
			errors.push(`${label}.${rawName}: invalid provider id`);
			continue;
		}
		if (raw === null) {
			providers[name] = null;
			continue;
		}
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			errors.push(`${label}.${name}: expected an object or null`);
			continue;
		}
		const entry = providerEntry(name, raw as Record<string, unknown>, `${label}.${name}`, errors);
		if (entry) {
			providers[name] = entry;
		}
	}
	return { providers, errors };
}

const UNSAFE_PROVIDER_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function sanitizeAuth(value: unknown): ProviderEntry['auth'] {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const auth = value as Record<string, unknown>;
	if (auth.kind === 'bearer') {
		return { kind: 'bearer' };
	}
	if (auth.kind === 'header' || auth.kind === 'query') {
		const name = typeof auth.name === 'string' ? auth.name.trim() : '';
		if (name) {
			return { kind: auth.kind, name };
		}
	}
	return undefined;
}

function sanitizeStringMap(value: unknown): Record<string, string> | undefined {
	const map = sanitizeRecord(value);
	if (!map) {
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(map)) {
		if (typeof entry === 'string') {
			out[key] = entry;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const out: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (!UNSAFE_PROVIDER_KEYS.has(key) && entry !== undefined) {
			out[key] = entry;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeModelFacts(value: unknown): ProviderEntry['models'] {
	const map = sanitizeRecord(value);
	if (!map) {
		return undefined;
	}
	const out: NonNullable<ProviderEntry['models']> = {};
	for (const [id, rawFacts] of Object.entries(map)) {
		if (!rawFacts || typeof rawFacts !== 'object' || Array.isArray(rawFacts)) {
			continue;
		}
		const facts = rawFacts as Record<string, unknown>;
		const entry: Record<string, unknown> = {};
		if (typeof facts.label === 'string') {
			entry.label = facts.label;
		}
		for (const key of ['contextWindow', 'maxOutput'] as const) {
			const count = Number(facts[key]);
			if (Number.isFinite(count) && count > 0) {
				entry[key] = count;
			}
		}
		const pricing = facts.pricing;
		if (pricing && typeof pricing === 'object' && !Array.isArray(pricing)) {
			const priced: Record<string, number> = {};
			for (const key of ['inPerM', 'cachedInPerM', 'cacheWritePerM', 'outPerM'] as const) {
				const price = Number((pricing as Record<string, unknown>)[key]);
				if (Number.isFinite(price) && price >= 0) {
					priced[key] = price;
				}
			}
			if (Object.keys(priced).length) {
				entry.pricing = priced;
			}
		}
		if (Object.keys(entry).length) {
			out[id] = entry as Partial<ModelInfo>;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeRetry(value: unknown): ProviderEntry['retry'] {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const retry = value as Record<string, unknown>;
	const out: NonNullable<ProviderEntry['retry']> = {};
	const attempts = Number(retry.maxAttempts);
	if (Number.isInteger(attempts) && attempts >= 1 && attempts <= 10) {
		out.maxAttempts = attempts;
	}
	if (Array.isArray(retry.retryableCodes) && retry.retryableCodes.length) {
		out.retryableCodes = retry.retryableCodes.map(String).filter(Boolean).slice(0, 16) as NonNullable<
			ProviderEntry['retry']
		>['retryableCodes'];
	}
	for (const key of ['baseDelayMs', 'maxDelayMs'] as const) {
		const delay = Number(retry[key]);
		if (Number.isFinite(delay) && delay >= 0) {
			out[key] = delay;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

/**
 * Per-purpose model overrides: a summary, a policy hook or the danger reviewer can run on a
 * different model than the chat it serves. Absent means "the chat's own model".
 */
export interface ModelRoutes {
	compaction?: string;
	softRoute?: string;
	hook?: string;
	dangerReview?: string;
}

function sanitizeRoutes(value: unknown): ModelRoutes {
	const out: ModelRoutes = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return out;
	}
	const routes = value as Record<string, unknown>;
	for (const key of ['compaction', 'softRoute', 'hook', 'dangerReview'] as const) {
		const model = routes[key];
		if (typeof model === 'string' && model.trim()) {
			out[key] = model.trim();
		}
	}
	return out;
}

/** The effective instances, in menu order; the first one is `auto`; an empty map is valid. */
export function providersOf(config: Pick<Config, 'providers'>): ProviderEntry[] {
	return Object.values(config.providers);
}

/**
 * What a model with no configured window is assumed to hold. 128K is the floor every current
 * frontier model clears, so a wrong guess costs an occasional unnecessary summary instead of a
 * rejected request — and the panel says the number is a guess, so it can be corrected.
 */
export const DEFAULT_CONTEXT_WINDOW = 131_072;

export interface PermissionsConfig {
	allow: string[];
	ask: string[];
	deny: string[];
}

export type { SubagentGrant } from '../lib/agents';
export { READ_ONLY_GRANT } from '../lib/agents';

export type SubagentGrants = Record<string, SubagentGrant>;

/**
 * The shipped subagent grants, derived from the role table so a role's default and its Settings
 * checkbox can never disagree. A project file that shadows a built-in name loses the default.
 */
export const DEFAULT_SUBAGENT_GRANTS: Readonly<Record<string, SubagentGrant>> = Object.fromEntries(
	BUILTIN_ROLES.filter((role) => role.grant.files || role.grant.test).map((role) => [role.id, { ...role.grant }]),
);

const SUBAGENT_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_SUBAGENT_GRANTS = 64;

/** A user's `comonad.subagents` object, sanitised: names are slugs, values are booleans. */
export function sanitizeSubagentGrants(value: unknown): SubagentGrants {
	const out: SubagentGrants = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return out;
	}
	for (const [rawName, rawGrant] of Object.entries(value as Record<string, unknown>).slice(0, MAX_SUBAGENT_GRANTS)) {
		const name = rawName.trim().toLowerCase();
		if (!SUBAGENT_NAME.test(name) || name.length > 64) {
			continue;
		}
		if (name === '__proto__' || name === 'prototype' || name === 'constructor') {
			continue;
		}
		if (!rawGrant || typeof rawGrant !== 'object' || Array.isArray(rawGrant)) {
			continue;
		}
		const grant = rawGrant as Record<string, unknown>;
		out[name] = { files: grant.files === true, test: grant.test === true };
	}
	return out;
}

/**
 * The effective grant of one role: an explicit entry wins outright, then the built-in role's own
 * default, then read-only. A custom role that reuses a built-in id gets nothing.
 */
export function subagentGrant(config: Pick<Config, 'subagents'>, role: AgentRole | undefined): SubagentGrant {
	const key = role?.id.trim().toLowerCase() ?? '';
	if (key && Object.hasOwn(config.subagents, key)) {
		return { ...config.subagents[key]! };
	}
	const shipped = role?.builtin ? role.grant : undefined;
	return shipped ? { ...shipped } : { ...READ_ONLY_GRANT };
}

export interface McpServerSettings {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	enabled?: boolean;
	capability?: Capability;
	writeTools?: string[];
	exclude?: string[];
	overrides?: Record<string, { capability?: Capability; needsNetwork?: boolean }>;
	timeoutMs?: number;
}

export interface Config {
	mode: WorkMode;
	approval: Approval;
	/** What a dangerous command confirmation becomes when the approval policy raises one. */
	dangerousCommands: DangerPolicy;
	/** Who answers the requests the tool approval policy raised. */
	approvalResponse: ApprovalResponse;
	network: boolean;
	/** The OS-enforced read and write range for every call. */
	sandboxMode: SandboxMode;
	/** When stale session scratch trees are swept: only by hand, or once at startup too. */
	scratchCleanup: ScratchCleanupMode;
	/** Days a scratch tree may sit unused before a sweep removes it; `0` removes every tree. */
	scratchRetainDays: number;
	workingDirectory: string;
	commandTimeout: number;
	/** Pin every foreground shell call to `commandTimeout` instead of letting the model choose. */
	commandTimeoutOverride: boolean;
	denyReadPaths: string[];
	/** Workspace-relative folder for plan files; empty uses `.comonad/plans`. */
	planDirectory: string;
	/** Native run budget for the root agent; `0` fields mean unlimited. */
	budget: BudgetLimits;
	/** Default native budget for a child agent; a role or task can only tighten it. */
	subagentBudget: BudgetLimits;
	/** `inherit` copies the parent's four limits; `custom` spends `subagentBudget`. */
	subagentBudgetMode: SubagentBudgetMode;
	/** The global cap on active worker/verifier children across every chat. */
	subagentConcurrency: number;
	/** Whether ready nodes are started by the runtime or only by an explicit delegate. */
	orchestrationMode: OrchestrationMode;
	/** Whether a settled background task may wake a new root turn. */
	backgroundNotifications: boolean;
	model: string;
	/** The effective providers after the user and workspace layers are folded. */
	providers: ProviderMap;
	/** Per-purpose model overrides; absent falls back to the chat's own model. */
	modelRoutes: ModelRoutes;
	mcpServers: Record<string, McpServerSettings>;
	permissions: PermissionsConfig;
	/** Per-agent capability grants for subagents; see `SubagentGrant`. */
	subagents: SubagentGrants;
	instructions: boolean;
	skills: boolean;
	memory: boolean;
	checkpoints: boolean;
	/** Leave files under the workspace's `.comonad` folder out of the review listings. */
	excludeComonadFromReview: boolean;
	/** Leave `.gitignore`-matched paths out of the `@` picker and folder overview. */
	excludeGitignoredFromReferences: boolean;
	/** Leave the workspace's `.comonad` out of the `@` picker and folder overview. */
	excludeComonadFromReferences: boolean;
	/** Default hit cap for `grep_files`; a call's `max` may override it within 1–5000. */
	grepMaxHits: number;
	chatWindow: boolean;
	/** Show a VS Code notification when a question waits and no chat webview is attached. */
	questionNotification: boolean;
	contextForm: ContextForm;
	displayForm: ContextForm;
	/** How a tool call is drawn when it first appears: preview, header only, or open. */
	toolCard: ToolCardMode;
	/** Hide every thought and tool call of a settled turn behind a small › Process anchor at the answer. */
	autoCollapseProcess: boolean;
	/** Lines a folded prompt keeps, and the row budget that decides what folds. */
	promptFoldLines: number;
	reasoningEffort: ReasoningEffort;
	/** Window override in tokens for new chats; `0` resolves from the model profile. */
	contextWindow: number;
	/** Tokens left before the window fills at which a request triggers a summary; `0` disables it. */
	compactionHeadroom: number;
	/** Percent of the window kept verbatim after a summary. */
	compactionRetainPercent: number;
	budgetUsd: number;
	filterSensitiveEnv: boolean;
	allowFullAccess: boolean;
	/** A local tokenizer folder whose `src/tokenizers` holds the tokenizer files it ships. */
	tokenizerDir: string;
	/** Comonad's own prompt blocks: order, switches and the editable static prefix of each. */
	prompts: PromptBlockSetting[];
	/** Tool order and per-tool switches; definitions themselves stay with their plugins. */
	toolPrompts: ToolPromptSetting[];
}

/** Build the policy a turn uses from one effective Config snapshot. */
export function policyFromConfig(config: Config): SessionPolicy {
	return {
		workMode: config.mode,
		capabilities: [...MODE_CAPS[config.mode]],
		rules: parseRules(config.permissions),
		approval: config.approval,
		dangerousCommands: config.dangerousCommands,
		approvalResponse: config.approvalResponse,
		network: config.network,
		sandboxMode: config.sandboxMode,
		workingDirectory: config.workingDirectory,
		commandTimeout: config.commandTimeout,
		commandTimeoutOverride: config.commandTimeoutOverride,
		denyReadPaths: [...config.denyReadPaths],
		planDirectory: config.planDirectory,
		budget: { ...config.budget },
		model: config.model,
	};
}

/**
 * Every settings key the kernel reads, in one place. `Host.config()` reports the keys the manifest
 * declares, so a setting nothing lists is a setting nothing reads back. `as const`
 * makes a typo a compile error; a test compares the lists with `contributes.configuration` to catch a
 * setting added on one side only.
 */
export const CONFIG_KEYS = [
	'mode',
	'approval',
	'dangerousCommands',
	'approvalResponse',
	'network',
	'sandboxMode',
	'scratchCleanup',
	'scratchRetainDays',
	'workingDirectory',
	'commandTimeout',
	'commandTimeoutOverride',
	'denyReadPaths',
	'planDirectory',
	'budget',
	'subagentBudget',
	'subagentBudgetMode',
	'subagentConcurrency',
	'orchestrationMode',
	'backgroundNotifications',
	'model',
	'providers',
	'modelRoutes',
	'mcpServers',
	'permissions',
	'subagents',
	'instructions',
	'skills',
	'memory',
	'checkpoints',
	'excludeComonadFromReview',
	'excludeGitignoredFromReferences',
	'excludeComonadFromReferences',
	'grepMaxHits',
	'chatWindow',
	'questionNotification',
	'contextForm',
	'displayForm',
	'toolCard',
	'autoCollapseProcess',
	'promptFoldLines',
	'reasoningEffort',
	'contextWindow',
	'compactionHeadroom',
	'compactionRetainPercent',
	'budgetUsd',
	'filterSensitiveEnv',
	'allowFullAccess',
	'tokenizerDir',
	'prompts',
	'toolPrompts',
] as const satisfies readonly (keyof Config)[];

/**
 * The keys a chat may override through its Session scope. They are the settings that shape one
 * conversation's turns; providers, MCP servers, tools, prompts, subagents and plugins remain
 * shared resources and deliberately stay out of this list.
 */
export const SESSION_KEYS = [
	'mode',
	'approval',
	'dangerousCommands',
	'approvalResponse',
	'network',
	'sandboxMode',
	'workingDirectory',
	'commandTimeout',
	'commandTimeoutOverride',
	'denyReadPaths',
	'planDirectory',
	'budget',
	'permissions',
	'model',
	'reasoningEffort',
	'contextWindow',
	'contextForm',
	'compactionHeadroom',
	'compactionRetainPercent',
] as const satisfies readonly (keyof Config)[];

/** The Agent tab's keys: the settings a turn's policy is built from. */
export const AGENT_KEYS = [
	'model',
	'mode',
	'approval',
	'dangerousCommands',
	'approvalResponse',
	'displayForm',
	'toolCard',
	'autoCollapseProcess',
	'promptFoldLines',
	'contextForm',
	'compactionHeadroom',
	'compactionRetainPercent',
	'questionNotification',
	'excludeComonadFromReview',
	'excludeGitignoredFromReferences',
	'excludeComonadFromReferences',
	'grepMaxHits',
	'reasoningEffort',
	'contextWindow',
	'chatWindow',
	'filterSensitiveEnv',
	'allowFullAccess',
	'budgetUsd',
	'skills',
	'instructions',
	'memory',
	'checkpoints',
	'network',
	'sandboxMode',
	'workingDirectory',
	'commandTimeout',
	'commandTimeoutOverride',
	'planDirectory',
	'denyReadPaths',
	'budget',
] as const satisfies readonly (keyof Config)[];

/** A textarea (one entry per line) or an array, trimmed and without blanks. */
export function asList(value: unknown): string[] {
	return Array.isArray(value)
		? value.map((item) => String(item).trim()).filter(Boolean)
		: String(value ?? '')
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean);
}

/** The mutable part of a session the Settings service reads and writes for Session scope. */
export interface SessionSettingsSource {
	settings?: Record<string, unknown>;
	contextForm?: ContextForm;
	reasoningEffort?: ReasoningEffort;
	contextWindow?: number;
}

/** A stored session's settings bag, filtered to the keys a chat may override. */
export function sanitizeSessionSettings(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const source = value as Record<string, unknown>;
	const settings: Record<string, unknown> = {};
	for (const key of SESSION_KEYS) {
		if (Object.hasOwn(source, key) && source[key] !== undefined) {
			settings[key] = source[key];
		}
	}
	return Object.keys(settings).length ? settings : undefined;
}

/**
 * The Agent tab's share of a settings patch. Only the keys the patch actually carries are returned:
 * a partial patch must never turn an absent `network` into `false`. This is what lets the webview
 * save a single control and leaves every other setting exactly as it was.
 */
export type AgentConfig = Pick<Config, (typeof AGENT_KEYS)[number]>;

export function normalizeAgentPatch(
	patch: Record<string, unknown>,
	current: AgentConfig &
		Partial<
			Pick<
				Config,
				| 'budget'
				| 'subagentBudget'
				| 'subagentBudgetMode'
				| 'subagentConcurrency'
				| 'orchestrationMode'
				| 'backgroundNotifications'
				| 'scratchCleanup'
				| 'scratchRetainDays'
			>
		>,
): Partial<Config> {
	const next: Partial<Config> = {};
	const budgetOf = (value: unknown, fallback: BudgetLimits): BudgetLimits =>
		value && typeof value === 'object' && !Array.isArray(value)
			? normalizeBudget({ ...fallback, ...(value as Record<keyof BudgetLimits, number>) })
			: fallback;
	const has = (key: keyof Config): boolean => Object.hasOwn(patch, key);
	const form = (key: 'displayForm' | 'contextForm'): ContextForm => {
		const value = patch[key];
		return typeof value === 'string' && (CONTEXT_FORMS as readonly string[]).includes(value)
			? (value as ContextForm)
			: current[key];
	};
	if (has('model')) {
		next.model = typeof patch.model === 'string' ? patch.model : current.model;
	}
	if (has('mode')) {
		next.mode = asWorkMode(patch.mode, current.mode);
	}
	if (has('approval')) {
		next.approval = asApproval(patch.approval, current.approval);
	}
	if (has('dangerousCommands')) {
		next.dangerousCommands = asDangerPolicy(patch.dangerousCommands, current.dangerousCommands);
	}
	if (has('approvalResponse')) {
		next.approvalResponse = asApprovalResponse(patch.approvalResponse, current.approvalResponse);
	}
	if (has('sandboxMode')) {
		next.sandboxMode = asSandboxMode(patch.sandboxMode, current.sandboxMode);
	}
	if (has('scratchCleanup')) {
		const value = patch.scratchCleanup;
		next.scratchCleanup =
			typeof value === 'string' && (SCRATCH_CLEANUP_MODES as readonly string[]).includes(value)
				? (value as ScratchCleanupMode)
				: current.scratchCleanup;
	}
	if (has('scratchRetainDays')) {
		const value = Number(patch.scratchRetainDays);
		next.scratchRetainDays = Number.isFinite(value)
			? Math.min(MAX_SCRATCH_RETAIN_DAYS, Math.max(0, Math.round(value)))
			: current.scratchRetainDays;
	}
	if (has('displayForm')) {
		next.displayForm = form('displayForm');
	}
	if (has('contextForm')) {
		next.contextForm = form('contextForm');
	}
	if (has('compactionHeadroom')) {
		const value = Number(patch.compactionHeadroom);
		next.compactionHeadroom = Number.isFinite(value)
			? Math.min(MAX_COMPACTION_HEADROOM, Math.max(0, Math.round(value)))
			: current.compactionHeadroom;
	}
	if (has('compactionRetainPercent')) {
		const value = Number(patch.compactionRetainPercent);
		next.compactionRetainPercent = Number.isFinite(value)
			? Math.min(MAX_COMPACTION_RETAIN_PERCENT, Math.max(MIN_COMPACTION_RETAIN_PERCENT, Math.round(value)))
			: current.compactionRetainPercent;
	}
	if (has('toolCard')) {
		const value = patch.toolCard;
		next.toolCard =
			typeof value === 'string' && (TOOL_CARD_MODES as readonly string[]).includes(value)
				? (value as ToolCardMode)
				: current.toolCard;
	}
	if (has('autoCollapseProcess')) {
		const value = patch.autoCollapseProcess;
		next.autoCollapseProcess = typeof value === 'boolean' ? value : current.autoCollapseProcess;
	}
	if (has('promptFoldLines')) {
		const value = Number(patch.promptFoldLines);
		next.promptFoldLines = Number.isFinite(value)
			? Math.min(MAX_PROMPT_FOLD_LINES, Math.max(MIN_PROMPT_FOLD_LINES, Math.round(value)))
			: current.promptFoldLines;
	}
	if (has('questionNotification')) {
		next.questionNotification = Boolean(patch.questionNotification);
	}
	if (has('excludeComonadFromReview')) {
		next.excludeComonadFromReview = Boolean(patch.excludeComonadFromReview);
	}
	if (has('excludeGitignoredFromReferences')) {
		const value = patch.excludeGitignoredFromReferences;
		next.excludeGitignoredFromReferences = typeof value === 'boolean' ? value : current.excludeGitignoredFromReferences;
	}
	if (has('excludeComonadFromReferences')) {
		const value = patch.excludeComonadFromReferences;
		next.excludeComonadFromReferences = typeof value === 'boolean' ? value : current.excludeComonadFromReferences;
	}
	if (has('grepMaxHits')) {
		const value = Number(patch.grepMaxHits);
		next.grepMaxHits = Number.isFinite(value)
			? Math.min(MAX_GREP_MAX_HITS, Math.max(MIN_GREP_MAX_HITS, Math.round(value)))
			: current.grepMaxHits;
	}
	if (has('network')) {
		next.network = Boolean(patch.network);
	}
	if (has('workingDirectory')) {
		next.workingDirectory = String(patch.workingDirectory ?? '').trim();
	}
	if (has('commandTimeout')) {
		next.commandTimeout = Math.max(1, Number(patch.commandTimeout) || current.commandTimeout);
	}
	if (has('commandTimeoutOverride')) {
		next.commandTimeoutOverride = Boolean(patch.commandTimeoutOverride);
	}
	if (has('planDirectory')) {
		next.planDirectory = String(patch.planDirectory ?? '').trim();
	}
	if (has('denyReadPaths')) {
		next.denyReadPaths = asList(patch.denyReadPaths);
	}
	if (has('budget')) {
		next.budget = budgetOf(patch.budget, current.budget ?? DEFAULT_ROOT_BUDGET);
	}
	if (has('subagentBudget')) {
		next.subagentBudget = budgetOf(patch.subagentBudget, current.subagentBudget ?? DEFAULT_SUBAGENT_BUDGET);
	}
	if (has('subagentBudgetMode')) {
		const mode = patch.subagentBudgetMode;
		next.subagentBudgetMode =
			typeof mode === 'string' && (SUBAGENT_BUDGET_MODES as readonly string[]).includes(mode)
				? (mode as SubagentBudgetMode)
				: (current.subagentBudgetMode ?? DEFAULT_SUBAGENT_BUDGET_MODE);
	}
	if (has('subagentConcurrency')) {
		const value = Number(patch.subagentConcurrency);
		next.subagentConcurrency = Number.isFinite(value)
			? Math.min(MAX_SUBAGENT_CONCURRENCY, Math.max(MIN_SUBAGENT_CONCURRENCY, Math.round(value)))
			: (current.subagentConcurrency ?? DEFAULT_SUBAGENT_CONCURRENCY);
	}
	if (has('orchestrationMode')) {
		const value = patch.orchestrationMode;
		next.orchestrationMode =
			typeof value === 'string' && (ORCHESTRATION_MODES as readonly string[]).includes(value)
				? (value as OrchestrationMode)
				: (current.orchestrationMode ?? DEFAULT_ORCHESTRATION_MODE);
	}
	if (has('backgroundNotifications')) {
		next.backgroundNotifications =
			typeof patch.backgroundNotifications === 'boolean'
				? patch.backgroundNotifications
				: (current.backgroundNotifications ?? DEFAULT_BACKGROUND_NOTIFICATIONS);
	}
	if (has('reasoningEffort')) {
		next.reasoningEffort = asReasoningEffort(patch.reasoningEffort);
	}
	if (has('contextWindow')) {
		const value = Number(patch.contextWindow);
		next.contextWindow = Number.isFinite(value) ? Math.max(0, Math.round(value)) : current.contextWindow;
	}
	if (has('chatWindow')) {
		next.chatWindow = Boolean(patch.chatWindow);
	}
	if (has('filterSensitiveEnv')) {
		next.filterSensitiveEnv = Boolean(patch.filterSensitiveEnv);
	}
	if (has('allowFullAccess')) {
		next.allowFullAccess = Boolean(patch.allowFullAccess);
	}
	if (has('budgetUsd')) {
		const value = Number(patch.budgetUsd);
		next.budgetUsd = Number.isFinite(value) ? Math.max(0, value) : current.budgetUsd;
	}
	if (has('skills')) {
		next.skills = Boolean(patch.skills);
	}
	if (has('instructions')) {
		next.instructions = Boolean(patch.instructions);
	}
	if (has('memory')) {
		next.memory = Boolean(patch.memory);
	}
	if (has('checkpoints')) {
		next.checkpoints = Boolean(patch.checkpoints);
	}
	return next;
}

declare module 'cordis' {
	interface Context {
		settings: Settings;
	}
}

export class Settings extends Service {
	static inject = ['host'];

	constructor(ctx: Context) {
		super(ctx, 'settings');
	}

	private get host(): Host {
		return this.ctx.host;
	}

	/** The raw provider layers, with invalid entries dropped and their reasons kept. */
	private providerLayerState(): { layers: { user: ProviderLayer; workspace: ProviderLayer }; errors: string[] } {
		const raw = this.host.layers();
		const user = sanitizeProviderLayer(raw.user.providers, 'user.providers');
		const workspace = sanitizeProviderLayer(raw.workspace.providers, 'workspace.providers');
		return {
			layers: { user: user.providers, workspace: workspace.providers },
			errors: [...user.errors, ...workspace.errors],
		};
	}

	/** The provider overrides each scope actually stores; used by the Settings JSON editor. */
	providerLayers(): { user: ProviderLayer; workspace: ProviderLayer } {
		return this.providerLayerState().layers;
	}

	/** Invalid provider entries found while reading the layers. */
	providerIssues(): string[] {
		return this.providerLayerState().errors;
	}

	/** The sparse Session layer a chat overlays on the two settings files. */
	private sessionOverlay(session?: SessionSettingsSource): Record<string, unknown> {
		if (!session) {
			return {};
		}
		const overlay: Record<string, unknown> = { ...(sanitizeSessionSettings(session.settings) ?? {}) };
		if (session.contextForm !== undefined) {
			overlay.contextForm = session.contextForm;
		}
		if (session.reasoningEffort !== undefined) {
			overlay.reasoningEffort = session.reasoningEffort;
		}
		if (session.contextWindow !== undefined) {
			overlay.contextWindow = session.contextWindow;
		}
		return overlay;
	}

	get(session?: SessionSettingsSource): Config {
		const raw = { ...this.host.config(), ...this.sessionOverlay(session) };
		const providerState = this.providerLayerState();
		const effectiveProviders = resolveProviderLayers(providerState.layers.user, providerState.layers.workspace).providers;
		const folder = this.workspace();
		const value = <T>(key: keyof Config, fallback: T): T => {
			const found = raw[key];
			return found === undefined ? fallback : (found as T);
		};
		// A hand-edited settings file can hold anything. A bad value is read as its fallback rather
		// than carried into a gate or a lookup that crashes on it — a wrong `mode` used to take the
		// whole policy path down (`MODE_CAPS[mode]`).
		const oneOf = <T extends string>(key: keyof Config, allowed: readonly T[], fallback: T): T => {
			const found = raw[key];
			return typeof found === 'string' && (allowed as readonly string[]).includes(found) ? (found as T) : fallback;
		};
		const count = (key: keyof Config, fallback: number, minimum: number): number => {
			const found = Number(raw[key]);
			return Number.isFinite(found) && found >= minimum ? found : fallback;
		};
		const range = (key: keyof Config, fallback: number, minimum: number, maximum: number): number => {
			const found = Number(raw[key]);
			return Number.isFinite(found) ? Math.min(maximum, Math.max(minimum, Math.round(found))) : fallback;
		};
		const flag = (key: keyof Config, fallback: boolean): boolean => {
			const found = raw[key];
			return typeof found === 'boolean' ? found : fallback;
		};
		const lines = (key: keyof Config, fallback: string[]): string[] =>
			Array.isArray(raw[key]) ? (raw[key] as unknown[]).map(String) : fallback;
		const budget = (key: 'budget' | 'subagentBudget', fallback: BudgetLimits): BudgetLimits => {
			const found = raw[key];
			return found && typeof found === 'object' && !Array.isArray(found)
				? normalizeBudget({ ...fallback, ...(found as Record<keyof BudgetLimits, number>) })
				: fallback;
		};
		const permissions = value('permissions', undefined as unknown as PermissionsConfig);
		return {
			mode: asStoredWorkMode(raw.mode),
			approval: asApproval(raw.approval),
			dangerousCommands: asDangerPolicy(raw.dangerousCommands),
			approvalResponse: oneOf('approvalResponse', APPROVAL_RESPONSES, 'ask'),
			network: flag('network', false),
			sandboxMode: sandboxModeForHost(asSandboxMode(raw.sandboxMode, DEFAULT_SANDBOX_MODE), this.host.sandboxKind()),
			scratchCleanup: oneOf('scratchCleanup', SCRATCH_CLEANUP_MODES, DEFAULT_SCRATCH_CLEANUP),
			scratchRetainDays: range('scratchRetainDays', DEFAULT_SCRATCH_RETAIN_DAYS, 0, MAX_SCRATCH_RETAIN_DAYS),
			workingDirectory: (typeof raw.workingDirectory === 'string' ? raw.workingDirectory : '') || folder,
			commandTimeout: count('commandTimeout', 60, 1),
			commandTimeoutOverride: flag('commandTimeoutOverride', false),
			denyReadPaths: lines('denyReadPaths', ['.env', '**/.env']),
			planDirectory: typeof raw.planDirectory === 'string' ? raw.planDirectory : '',
			budget: budget('budget', DEFAULT_ROOT_BUDGET),
			subagentBudget: budget('subagentBudget', DEFAULT_SUBAGENT_BUDGET),
			subagentBudgetMode: oneOf('subagentBudgetMode', SUBAGENT_BUDGET_MODES, DEFAULT_SUBAGENT_BUDGET_MODE),
			subagentConcurrency: range('subagentConcurrency', DEFAULT_SUBAGENT_CONCURRENCY, MIN_SUBAGENT_CONCURRENCY, MAX_SUBAGENT_CONCURRENCY),
			orchestrationMode: oneOf('orchestrationMode', ORCHESTRATION_MODES, DEFAULT_ORCHESTRATION_MODE),
			backgroundNotifications: flag('backgroundNotifications', DEFAULT_BACKGROUND_NOTIFICATIONS),
			model: typeof raw.model === 'string' ? raw.model : 'auto',
			// A settings file is untrusted input; bad entries drop out. No provider is implicit:
			// two empty layers mean there is nothing to run until the user adds one.
			providers: effectiveProviders,
			modelRoutes: sanitizeRoutes(raw.modelRoutes),
			mcpServers: raw.mcpServers && typeof raw.mcpServers === 'object' ? (raw.mcpServers as Record<string, McpServerSettings>) : {},
			permissions:
				permissions && typeof permissions === 'object'
					? {
							allow: Array.isArray(permissions.allow) ? permissions.allow.map(String) : [],
							ask: Array.isArray(permissions.ask) ? permissions.ask.map(String) : [],
							deny: Array.isArray(permissions.deny) ? permissions.deny.map(String) : [],
						}
					: { allow: [], ask: [], deny: [] },
			subagents: sanitizeSubagentGrants(raw.subagents),
			instructions: flag('instructions', true),
			skills: flag('skills', true),
			memory: flag('memory', true),
			checkpoints: flag('checkpoints', true),
			excludeComonadFromReview: flag('excludeComonadFromReview', true),
			excludeGitignoredFromReferences: flag('excludeGitignoredFromReferences', true),
			excludeComonadFromReferences: flag('excludeComonadFromReferences', true),
			grepMaxHits: range('grepMaxHits', DEFAULT_GREP_MAX_HITS, MIN_GREP_MAX_HITS, MAX_GREP_MAX_HITS),
			chatWindow: flag('chatWindow', false),
			questionNotification: flag('questionNotification', true),
			contextForm: oneOf('contextForm', CONTEXT_FORMS, 'rendered'),
			displayForm: oneOf('displayForm', CONTEXT_FORMS, 'rendered'),
			toolCard: oneOf('toolCard', TOOL_CARD_MODES, 'collapsed'),
			autoCollapseProcess: flag('autoCollapseProcess', DEFAULT_AUTO_COLLAPSE_PROCESS),
			promptFoldLines: range('promptFoldLines', DEFAULT_PROMPT_FOLD_LINES, MIN_PROMPT_FOLD_LINES, MAX_PROMPT_FOLD_LINES),
			reasoningEffort: asReasoningEffort(raw.reasoningEffort),
			contextWindow: count('contextWindow', 0, 0),
			compactionHeadroom: range('compactionHeadroom', DEFAULT_COMPACTION_HEADROOM, 0, MAX_COMPACTION_HEADROOM),
			compactionRetainPercent: range(
				'compactionRetainPercent',
				DEFAULT_COMPACTION_RETAIN_PERCENT,
				MIN_COMPACTION_RETAIN_PERCENT,
				MAX_COMPACTION_RETAIN_PERCENT,
			),
			budgetUsd: count('budgetUsd', 0, 0),
			filterSensitiveEnv: flag('filterSensitiveEnv', true),
			allowFullAccess: flag('allowFullAccess', true),
			tokenizerDir: typeof raw.tokenizerDir === 'string' ? raw.tokenizerDir : '',
			// Both are untrusted arrays: a webview save, a hand-edited settings file or a value from an
			// older build is sanitized into the canonical shape before it reaches the prompt builder.
			prompts: parsePromptLayout(raw.prompts),
			toolPrompts: parseToolLayout(raw.toolPrompts),
		};
	}

	rules(session?: SessionSettingsSource): RuleSet {
		return parseRules(this.get(session).permissions);
	}

	/**
	 * Applies a sparse patch to one chat's Session layer. The value is normalized exactly like a
	 * settings-file save, but only `SESSION_KEYS` may land; everything else is a shared resource.
	 */
	updateForSession(session: SessionSettingsSource, patch: Record<string, unknown>): void {
		const current = this.get(session);
		const next = normalizeAgentPatch(patch, current);
		if (Object.hasOwn(patch, 'permissions')) {
			const value = patch.permissions;
			if (value && typeof value === 'object' && !Array.isArray(value)) {
				const permissions = value as Record<string, unknown>;
				next.permissions = {
					allow: asList(permissions.allow ?? current.permissions.allow),
					ask: asList(permissions.ask ?? current.permissions.ask),
					deny: asList(permissions.deny ?? current.permissions.deny),
				};
			}
		}
		const settings = { ...(session.settings ?? {}) };
		let changed = false;
		for (const key of SESSION_KEYS) {
			if (!Object.hasOwn(next, key) && !Object.hasOwn(patch, key)) {
				continue;
			}
			const value = (next as Record<string, unknown>)[key] ?? patch[key];
			if (key === 'contextForm' || key === 'reasoningEffort' || key === 'contextWindow') {
				if (Object.hasOwn(settings, key)) {
					delete settings[key];
					changed = true;
				}
			}
			if (key === 'contextForm') {
				if (value === undefined) {
					if (session.contextForm !== undefined) {
						delete session.contextForm;
						changed = true;
					}
				} else {
					session.contextForm = value as ContextForm;
					changed = true;
				}
				continue;
			}
			if (key === 'reasoningEffort') {
				if (value === undefined) {
					if (session.reasoningEffort !== undefined) {
						delete session.reasoningEffort;
						changed = true;
					}
				} else {
					session.reasoningEffort = value as ReasoningEffort;
					changed = true;
				}
				continue;
			}
			if (key === 'contextWindow') {
				if (value === undefined) {
					if (session.contextWindow !== undefined) {
						delete session.contextWindow;
						changed = true;
					}
				} else {
					session.contextWindow = value as number;
					changed = true;
				}
				continue;
			}
			if (value === undefined) {
				if (Object.hasOwn(settings, key)) {
					delete settings[key];
					changed = true;
				}
			} else {
				settings[key] = value;
				changed = true;
			}
		}
		if (Object.hasOwn(settings, 'sandboxMode')) {
			const mode = asSandboxMode(settings.sandboxMode, DEFAULT_SANDBOX_MODE);
			if (!sandboxModeSelectable(mode, this.host.sandboxKind())) {
				delete settings.sandboxMode;
			}
		}
		session.settings = Object.keys(settings).length ? settings : undefined;
		if (changed) {
			this.ctx.emit('settings/changed');
		}
	}

	workspace(): string {
		return this.host.workspace();
	}

	home(): string {
		return this.host.home();
	}

	trusted(): boolean {
		return this.host.trusted();
	}

	/** Refuses a confined sandbox mode on a host that cannot enforce one. */
	private assertSandboxModeWritable(value: unknown): void {
		const mode = asSandboxMode(value, DEFAULT_SANDBOX_MODE);
		if (!sandboxModeSelectable(mode, this.host.sandboxKind())) {
			throw new Error(NO_OS_SANDBOX_MODE_LOCK);
		}
	}

	/** Writes one key through to the host store — the kernel's own, or a plugin's. */
	async update(key: string, value: unknown, scope?: SettingsScope): Promise<void> {
		if (key === 'sandboxMode') {
			this.assertSandboxModeWritable(value);
		}
		await this.host.update(key, value, scope);
		this.ctx.emit('settings/changed');
	}

	/** Writes several keys into one scope in one file write. */
	async updateMany(entries: Record<string, unknown>, scope: SettingsScope): Promise<void> {
		if (Object.hasOwn(entries, 'sandboxMode')) {
			this.assertSandboxModeWritable(entries.sandboxMode);
		}
		await this.host.updateMany(entries, scope);
		this.ctx.emit('settings/changed');
	}

	/** Applies a preset or partial policy through the host's scope-aware update. A `scope` (the chat
	 *  composer) pins every key to that file; without one each key follows `defaultWriteScope`. */
	async applyPolicy(
		patch: {
			mode?: WorkMode;
			approval?: Approval;
			approvalResponse?: ApprovalResponse;
			network?: boolean;
			sandboxMode?: SandboxMode;
		},
		scope?: SettingsScope,
	): Promise<void> {
		if (patch.mode) {
			await this.host.update('mode', patch.mode, scope);
		}
		if (patch.approval) {
			await this.host.update('approval', patch.approval, scope);
		}
		if (patch.approvalResponse) {
			await this.host.update('approvalResponse', patch.approvalResponse, scope);
		}
		if (patch.network !== undefined) {
			await this.host.update('network', patch.network, scope);
		}
		if (patch.sandboxMode) {
			// A preset may still name Workspace write; on a host with no OS sandbox that pick becomes
			// No sandbox rather than failing the rest of the preset.
			const mode = sandboxModeForHost(patch.sandboxMode, this.host.sandboxKind());
			await this.host.update('sandboxMode', mode, scope);
		}
		this.ctx.emit('settings/changed');
	}

	async addAllowRule(rule: string): Promise<void> {
		const current = this.get().permissions;
		if (current.allow.includes(rule)) {
			return;
		}
		await this.update('permissions', { allow: [...current.allow, rule], ask: [...current.ask], deny: [...current.deny] });
	}
}

export const settingsPlugin = Settings;

/** The remaining value sets a `get()` may fall back within — a settings file is untrusted input. */
const CONTEXT_FORMS: readonly ContextForm[] = ['rendered', 'token', 'raw'];
const APPROVAL_RESPONSES: readonly ApprovalResponse[] = ['ask', 'never'];
