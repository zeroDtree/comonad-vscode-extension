// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { COMONAD_BLOCK, COMONAD_BLOCKS, DEFAULT_BLOCK_PREFIX, type ComonadBlockId } from '../lib/blocks';
import { isLoopbackBase } from '../lib/endpoint';
import { defaultPromptLayout, parsePromptLayout, parseToolLayout } from '../lib/prompt-layout';
import { pluginNodeStatus, pluginTree, type PluginNode } from '../lib/plugins';
import {
	APPROVAL_LABELS,
	APPROVAL_RESPONSE_LABELS,
	capabilityAllowed,
	DANGER_LABELS,
	gateFlow,
	MODE_LABELS,
	parseRule,
	SANDBOX_LABELS,
} from '../lib/policy';
import { type ContextForm } from '../lib/prompt';
import { ensureSettingsFile, settingsDisplayPath, workspaceFirstScope, type SettingsScope, type SettingsTarget } from '../lib/settings-file';
import { estimateTokens } from '../lib/tokens';
import { describe } from '../lib/util';
import { isSettingsGuestMessage, type SettingsGuestMessage } from '../lib/settings-protocol';
import {
	asList,
	normalizeAgentPatch,
	providersOf,
	sanitizeProviderLayer,
	sanitizeSubagentGrants,
	subagentGrant,
	SESSION_KEYS,
	type McpServerSettings,
	type ToolCardMode,
} from '../services/settings';
import { formatModelId, groupModelChoices, providerLabelFor } from '../services/model';
import { definitionIdOf } from '@comonad/model';
import type { ProviderEntry, ProviderLayer } from '@comonad/model';
import { unavailableInSandbox } from '../services/tools';
import { registerCommand } from './register';

/** Webview settings panel: the core tabs. */

/** A message's scope, defaulting to the user's own file when an older client sends none. */
const panelScope = (value: unknown): SettingsTarget =>
	value === 'workspace' || value === 'session' ? value : 'user';

/** The same message for a control that can only live in one of the two settings files. */
const fileScope = (value: unknown): SettingsScope => {
	const scope = panelScope(value);
	if (scope === 'session') {
		throw new Error('This page is shared across chats — switch to User or Workspace.');
	}
	return scope;
};

const DISPLAY_LABELS: Record<ContextForm, string> = {
	rendered: 'Rendered — folded thoughts, tool cards',
	token: 'Token — assistant text only',
	raw: 'Raw — the full record',
};

const TOOL_CARD_LABELS: Record<ToolCardMode, string> = {
	collapsed: 'Collapsed — header only (default)',
	preview: 'Preview — folded, with the first lines',
	open: 'Open — command and output',
};

const CONTEXT_LABELS: Record<ContextForm, string> = {
	rendered: 'Rendered — text, thoughts, and tool results',
	token: 'Token — assistant text only',
	raw: 'Raw — the full record',
};

/** One row of the Models tab's provider table: the credential, and the last probe of the endpoint. */
export interface ProviderStatusRow {
	id: string;
	definitionId: string;
	base: string;
	model: string;
	origin: string;
	key: string;
	keyStored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	keyEnvName: string;
	keyPreferred: 'keychain' | 'env';
	listed: number;
	rules: string;
	fallback: string;
	error: string;
	/** Only the credential half has landed; the endpoint has not answered yet. */
	probing: boolean;
}

/** What `keyInfo` answers: the effective source, both available ones, and why it could not resolve. */
export interface ProviderKeyInfo {
	source: 'stored' | 'env' | 'none';
	envName?: string;
	stored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	env: boolean;
	preferred: 'keychain' | 'env';
	error?: string;
}

/**
 * One status row, pure: the credential half always, the probe half once it has answered. The two
 * phases are what make a newly added provider light up immediately — reading the keychain takes no
 * network, so that half is posted before any endpoint is asked for its models.
 */
export function providerStatusRow(
	entry: ProviderEntry,
	info: ProviderKeyInfo,
	probe?: { ids: readonly string[]; error?: string },
	previous?: ProviderStatusRow,
): ProviderStatusRow {
	// A resolve failure is not "no key": `missing` tells the user to add one, which would be wrong
	// for an entry whose model or definition is what needs fixing.
	const key = info.error
		? 'unknown'
		: info.source === 'stored'
			? `keychain (${info.storedScope})`
			: info.source === 'env'
				? `env ${info.envName ?? ''}`.trim()
				: 'missing';
	return {
		id: entry.id,
		definitionId: definitionIdOf(entry),
		base: entry.base,
		model: entry.model ?? '',
		origin: entry.origin ?? 'user',
		key,
		keyStored: info.stored,
		storedScope: info.storedScope,
		keyEnvName: info.envName ?? '',
		keyPreferred: info.preferred,
		// A credential-only pass keeps the framed listing instead of zeroing the table.
		listed: probe ? probe.ids.length : (previous?.listed ?? 0),
		rules: entry.modelRules ? `${entry.modelRules.prefix ?? ''} ${entry.modelRules.skip ?? ''}`.trim() : '',
		fallback: (entry.fallback ?? []).join(' → '),
		error: probe ? (probe.error ?? info.error ?? '') : (info.error ?? ''),
		probing: probe === undefined,
	};
}

export function settingsPanel(ctx: Context): void {
	let panel: vscode.WebviewPanel | null = null;
	/** The scope the webview last selected, so chat switches only repaint while Session is open. */
	let panelScopeName: SettingsTarget = 'workspace';
	/** The last active-chat availability, so creating/deleting a chat updates the Session button. */
	let lastSessionAvailable = false;
	// One message at a time: two live saves must not interleave their writes.
	let queue: Promise<void> = Promise.resolve();
	// The plugin list is the host's own service, and the host is what mounts this row: it is read when
	// the tab is drawn rather than captured here, because at this moment it does not exist yet.
	const pluginHost = () => ctx.get('plugins');
	/** One row per plugin, with what it provides, what it needs and who needs it. */
	const pluginDependencies = () => (pluginHost()?.dependencies() ?? []).map((row) => ({ ...row, requires: row.requires.map((require) => ({ ...require })) }));
	const pluginNodes = (): PluginNode[] =>
		pluginDependencies().map((row) => ({
			id: row.id,
			group: row.group,
			status: pluginNodeStatus(row),
			provides: row.provides,
			requires: row.requires,
			usedBy: row.usedBy,
		}));
	/** What the document and the first state push both say about the scope selector. */
	const scopeState = (initialScope?: SettingsTarget): SettingsDocumentScope => {
		const workspace = ctx.settings.workspace();
		const trusted = ctx.settings.trusted();
		const session = ctx.sessions.active();
		const fallback = workspaceFirstScope(workspace, trusted);
		const defaultScope =
			initialScope === 'session' ? (session ? 'session' : fallback) : (initialScope ?? fallback);
		return {
			defaultScope,
			folderOpen: Boolean(workspace),
			trusted,
			userFile: settingsDisplayPath(ctx.host.settingsPath('user'), homedir()),
			workspaceFile: settingsDisplayPath(ctx.host.settingsPath('workspace'), homedir()),
			sessionAvailable: Boolean(session),
			sessionTitle: session?.title ?? '',
		};
	};

	/** One level of directories for the working-directory picker. */
	const listDirs = (raw: string): { path: string; parent: string; entries: { name: string; path: string }[]; error: string } => {
		const home = ctx.settings.home();
		const wanted = raw.trim() || ctx.settings.workspace() || home;
		const expanded = wanted === '~' ? home : wanted.startsWith('~/') ? join(home, wanted.slice(2)) : wanted;
		const path = resolve(expanded);
		const parent = dirname(path) === path ? '' : dirname(path);
		try {
			const entries = readdirSync(path, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => ({ name: entry.name, path: join(path, entry.name) }))
				.sort((left, right) => left.name.localeCompare(right.name))
				.slice(0, 300);
			return { path, parent, entries, error: '' };
		} catch (error) {
			return { path, parent, entries: [], error: describe(error) };
		}
	};

	/** The rule lists from the Agent tab, rejecting anything `parseRule` cannot read. */
	const ruleList = (value: unknown, key: string): string[] => {
		const rules = asList(value);
		for (const rule of rules) {
			if (!parseRule(rule)) {
				throw new Error(`${key}: "${rule}" is not a rule — write tool or tool(pattern), e.g. run_shell(npm run test:*)`);
			}
		}
		return rules;
	};

	const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

	/**
	 * Installs a plugin: the ones that ship with Comonad are offered by name, and anything else by its
	 * folder. The host copies it into the library and writes the row, so this is a shortcut for a step
	 * a user can take by hand — and `uninstallPlugin` is the same two steps taken back.
	 */
	const installPlugin = async (): Promise<void> => {
		const sources = pluginHost()?.bundled() ?? [];
		const picked = await vscode.window.showQuickPick(
			[
				...sources.map((source) => ({ label: source.label, description: `ships with Comonad — ${source.id}`, id: source.id, dir: source.dir })),
				{ label: '$(folder) A folder on disk…', description: 'a plugin you built or downloaded', id: '', dir: '' },
			],
			{ title: 'Comonad plugin to install', ignoreFocusOut: true },
		);
		if (!picked) {
			return;
		}
		let dir = picked.dir;
		let id = picked.id;
		if (!dir) {
			const chosen = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				openLabel: 'Install this plugin',
				title: 'The plugin folder — the one with its package.json',
			});
			const folder = chosen?.[0]?.fsPath;
			if (!folder) {
				return;
			}
			dir = folder;
			id = basename(folder);
		}
		const states = await pluginHost()?.install(dir, id);
		const row = states?.find((entry) => entry.id === id);
		void vscode.window.showInformationMessage(
			row?.loaded
				? `Comonad: ${id} is installed and loaded.`
				: `Comonad: ${id} is installed and written into your cordis.yml — the Plugins tab says what it is waiting for.`,
		);
	};

	/**
	 * Uninstalls a plugin: the host takes its row out of every list (which disposes it) and deletes the
	 * folder an install copied into the library. A row that was never installed is still removed — its
	 * files are a user's own and stay — so the confirmation says which of the two this one is.
	 */
	const uninstallPlugin = async (id: string): Promise<void> => {
		const host = pluginHost();
		if (!host) {
			return;
		}
		const dir = host.installedDirOf(id);
		const sure = await vscode.window.showWarningMessage(
			dir
				? `Uninstall "${id}"? Its entry is removed from your cordis.yml, and ${dir} is deleted.`
				: `Uninstall "${id}"? Its entry is removed from your cordis.yml; the files it loads stay where they are.`,
			{ modal: true },
			'Uninstall',
		);
		if (sure !== 'Uninstall') {
			return;
		}
		await host.uninstall(id);
		void vscode.window.showInformationMessage(`Comonad: ${id} is uninstalled.`);
	};

	/**
	 * Writes what the panel sent. Only keys the patch actually carries are touched: the live controls
	 * send one key at a time, and none may write a stale value for something it does not own.
	 */
	const apply = async (patch: Record<string, unknown>, scope: SettingsTarget): Promise<void> => {
		const session =
			scope === 'session' ? (ctx.sessions.active() ?? ctx.sessions.ensureActive(ctx.agent.policyFor())) : undefined;
		const current = ctx.settings.get(session);
		const next: Record<string, unknown> = { ...normalizeAgentPatch(patch, current) };
		if (Object.hasOwn(patch, 'allow') || Object.hasOwn(patch, 'ask') || Object.hasOwn(patch, 'deny')) {
			next.permissions = {
				allow: ruleList(patch.allow ?? current.permissions.allow, 'allow'),
				ask: ruleList(patch.ask ?? current.permissions.ask, 'ask'),
				deny: ruleList(patch.deny ?? current.permissions.deny, 'deny'),
			};
		}
		if (scope === 'session') {
			if (patch.mcpServers) {
				throw new Error('MCP servers are shared across chats — switch to User or Workspace.');
			}
			ctx.sessions.updateSettings(session!, next);
			return;
		}
		const mcpServers =
			patch.mcpServers && typeof patch.mcpServers === 'object'
				? (patch.mcpServers as Record<string, unknown>)
				: undefined;
		// A key reads against the raw store under the defaulted view, so a value that did not actually
		// change is not written back.
		const seen: Record<string, unknown> = { ...ctx.host.config(), ...current };
		for (const [key, value] of Object.entries(next)) {
			if (!same(seen[key], value)) {
				await ctx.settings.update(key, value, scope);
			}
		}
		if (mcpServers) {
			await ctx.settings.update('mcpServers', mcpServers, scope);
		}
		if (mcpServers) {
			await ctx.mcp.reload();
		}
	};

	/**
	 * The model list the panel shows. It is fetched off the push path — an endpoint that is slow or
	 * down must never stall a state message — and posted on its own when it lands.
	 */
	let lastModels: Awaited<ReturnType<typeof ctx.model.availableModels>> = [];
	let modelsAt = 0;
	let modelsInFlight: Promise<void> | null = null;
	/** A forced refresh arrived while a fetch was running: its answer is already stale. */
	let modelsDirty = false;
	const refreshModels = (force = false, scope: 'all' | 'local' = 'all'): Promise<void> => {
		if (modelsInFlight) {
			if (force) {
				modelsDirty = true;
			}
			return modelsInFlight;
		}
		if (!force && Date.now() - modelsAt < 60_000) {
			return Promise.resolve();
		}
		modelsInFlight = (async () => {
			try {
				let refresh = force && scope === 'all';
				let refreshLocal = force && scope === 'local';
				for (;;) {
					modelsDirty = false;
					lastModels = await ctx.model.availableModels({ refresh, refreshLocal });
					modelsAt = Date.now();
					if (!modelsDirty) {
						break;
					}
					refresh = scope === 'all';
					refreshLocal = true;
				}
				if (panel) {
					void panel.webview.postMessage({ type: 'models', models: lastModels });
				}
			} catch (error) {
				void panel?.webview.postMessage({ type: 'error', message: describe(error) });
			} finally {
				modelsInFlight = null;
			}
		})();
		return modelsInFlight;
	};

	/**
	 * The last status snapshot, kept so every state push can carry it: a row whose key was already
	 * read must not fall back to "unknown" just because a settings write rebuilt the list.
	 */
	let statusRows = new Map<string, ProviderStatusRow>();
	/** The newest status run; an older one may not post once a newer one started. */
	let statusRun = 0;
	let statusTimer: NodeJS.Timeout | undefined;
	/** The endpoint set the last probe saw: a settings write that changes none of it costs no probe. */
	let lastProviderSignature = '';

	/** The endpoint rows as one string, so an unrelated settings write never re-probes the network. */
	const providerSignature = (): string =>
		providersOf(ctx.settings.get())
			.map((entry) =>
				[
					entry.id,
					definitionIdOf(entry),
					entry.base,
					entry.model ?? '',
					entry.origin ?? '',
					entry.keySource ?? '',
					Array.isArray(entry.keyEnv) ? entry.keyEnv.join(',') : (entry.keyEnv ?? ''),
				].join('|'),
			)
			.join('\n');

	const pushState = (): void => {
		if (!panel) {
			return;
		}
		const config = ctx.settings.get();
		const session = ctx.sessions.active();
		lastSessionAvailable = Boolean(session);
		const sessionConfig = session ? ctx.settings.get(session) : null;
		const scope = scopeState();
		// One walk of the plugin tree answers every question the panel asks about it.
		const dependencies = pluginDependencies();
		void panel.webview.postMessage({
			type: 'state',
			providerLayers: ctx.settings.providerLayers(),
			providerIssues: ctx.settings.providerIssues(),
			sessionConfig,
			sessionAvailable: Boolean(session),
			sessionTitle: session?.title ?? '',
			session: session ? { id: session.id, title: session.title, overrides: Object.keys(session.settings ?? {}) } : null,
			sessionKeys: [...SESSION_KEYS],
			config: {
				mode: config.mode,
				approval: config.approval,
				dangerousCommands: config.dangerousCommands,
				approvalResponse: config.approvalResponse,
				network: config.network,
				sandboxMode: config.sandboxMode,
				scratchCleanup: config.scratchCleanup,
				scratchRetainDays: config.scratchRetainDays,
				workingDirectory: config.workingDirectory,
				commandTimeout: config.commandTimeout,
				commandTimeoutOverride: config.commandTimeoutOverride,
				planDirectory: config.planDirectory,
				denyReadPaths: config.denyReadPaths,
				budget: config.budget,
				subagentBudget: config.subagentBudget,
				subagentBudgetMode: config.subagentBudgetMode,
				subagentConcurrency: config.subagentConcurrency,
				orchestrationMode: config.orchestrationMode,
				backgroundNotifications: config.backgroundNotifications,
				displayForm: config.displayForm,
				toolCard: config.toolCard,
				autoCollapseProcess: config.autoCollapseProcess,
				promptFoldLines: config.promptFoldLines,
				contextForm: config.contextForm,
				reasoningEffort: config.reasoningEffort,
				contextWindow: config.contextWindow,
				compactionHeadroom: config.compactionHeadroom,
				compactionRetainPercent: config.compactionRetainPercent,
				questionNotification: config.questionNotification,
				excludeComonadFromReview: config.excludeComonadFromReview,
				excludeGitignoredFromReferences: config.excludeGitignoredFromReferences,
				excludeComonadFromReferences: config.excludeComonadFromReferences,
				grepMaxHits: config.grepMaxHits,
				chatWindow: config.chatWindow,
				filterSensitiveEnv: config.filterSensitiveEnv,
				allowFullAccess: config.allowFullAccess,
				budgetUsd: config.budgetUsd,
				skills: config.skills,
				instructions: config.instructions,
				memory: config.memory,
				checkpoints: config.checkpoints,
				model: config.model,
				providers: config.providers,
				modelRoutes: config.modelRoutes,
				permissions: config.permissions,
			},
			subagents: {
				grants: config.subagents,
				agents: ctx.catalog.agents.map((agent) => {
					const grant = subagentGrant(config, agent);
					const listed = agent.tools ?? [];
					return {
						name: agent.id,
						title: agent.title,
						description: agent.description,
						builtin: agent.builtin === true,
						capabilities: agent.capabilities,
						network: agent.network,
						risk: agent.risk,
						budget: agent.budget ?? {},
						tools: listed,
						canFiles: listed.some((name) => {
							const tool = ctx.tools.get(name);
							return tool?.capability === 'rw' && tool.trackedWrite === true;
						}),
						canTest: listed.some((name) => ctx.tools.get(name)?.capability === 'shell_test'),
						files: grant.files,
						test: grant.test,
					};
				}),
			},
			plugins: {
				rows: dependencies,
				dependencies,
				project: String(pluginHost()?.projectFile ?? ''),
				user: String(pluginHost()?.userFile ?? ''),
				// Not shown as a row any more, but the toggle/uninstall buttons need to know a write
				// has a file to land in.
				writable: String(pluginHost()?.patchFile ?? ''),
				trusted: Boolean(ctx.host.trusted()),
			},
			labels: {
				modes: MODE_LABELS,
				approvals: APPROVAL_LABELS,
				dangerous: DANGER_LABELS,
				approvalResponses: APPROVAL_RESPONSE_LABELS,
				sandboxes: SANDBOX_LABELS,
				scratchCleanups: { manual: 'Manual', 'on-open': 'On open' },
				displays: DISPLAY_LABELS,
				toolCards: TOOL_CARD_LABELS,
				contexts: CONTEXT_LABELS,
			},
			models: lastModels,
			endpoints: providersOf(config).map((entry) => ({
				id: entry.id,
				definitionId: definitionIdOf(entry),
				providerLabel: providerLabelFor(definitionIdOf(entry)),
				base: entry.base,
				model: entry.model ?? '',
				origin: entry.origin ?? 'user',
			})),
			providerEntries: providersOf(config).map((entry) => {
				const copy = { ...entry };
				delete copy.origin;
				return copy;
			}),
			definitions: ctx.model.definitions().map((def) => ({
				id: def.id,
				label: providerLabelFor(def.id),
				baseURL: def.baseURL ?? '',
				wires: Object.keys(def.wires),
			})),
			// The status snapshot travels with the rows it describes, so the two can never disagree
			// and a fresh row is rendered as "checking…" rather than as a healthy unknown.
			providerStatus: providersOf(config).flatMap((entry) => {
				const row = statusRows.get(entry.id);
				return row ? [row] : [];
			}),
			mcpServers: config.mcpServers,
			mcp: ctx.mcp.status(),
			tools: ctx.tools.all().map((tool) => ({
				name: tool.name,
				capability: tool.capability,
				network: tool.needsNetwork,
				workspace: tool.needsWorkspace,
				description: tool.description,
			})),
			flow: gateFlow(),
			workspace: config.workingDirectory,
			home: ctx.settings.home(),
			settingsFiles: { user: scope.userFile, workspace: scope.workspaceFile },
			folderOpen: scope.folderOpen,
			trusted: scope.trusted,
			environment: { remote: ctx.host.remoteName() ?? '', sandbox: ctx.host.sandboxKind() },
			localProviders: ctx.model.localProviders(),
			localModelHost: ctx.model.localStatus(),
		});
		void refreshModels();
	};

	/**
	 * The one way a state is pushed. A single action lands as two or three events — the answer to the
	 * message, `settings/changed`, `tools/changed` — and each of them used to rebuild and resend the
	 * whole state; they collapse into one push here. Never cancelled, only pushed later.
	 */
	let pushTimer: NodeJS.Timeout | undefined;
	const schedulePush = (): void => {
		clearTimeout(pushTimer);
		pushTimer = setTimeout(() => {
			pushTimer = undefined;
			pushState();
		}, 50);
	};

	/**
	 * The layout editor's data: Comonad's blocks (their order, switch, editable prefix and generated
	 * body) and every tool definition with its order/switch. Read on demand — it reads instruction
	 * files and memory from disk — so the tab asks for it rather than waiting for a state push.
	 */
	const promptsSlice = async (): Promise<Record<string, unknown>> => {
		const session = ctx.sessions.active();
		// The pane answers "what would the next turn carry": the active chat's effective policy,
		// including its Session scope.
		const policy = session ? ctx.agent.policyFor(session) : undefined;
		const effective = session && policy ? { ...session, policy } : undefined;
		const visible = new Set(effective && policy ? ctx.tools.visible(policy).map((tool) => tool.name) : []);
		const blocks = effective ? await ctx.agent.promptBlocks(effective) : [];
		const byId = new Map(blocks.map((block) => [block.id, block]));
		const layout = ctx.settings.get().prompts;
		const toolsBlockEnabled = layout.find((entry) => entry.id === COMONAD_BLOCK.tools)?.enabled !== false;
		const toolsGate = toolsBlockEnabled;

		const comonadRow = (id: ComonadBlockId, enabled: boolean, order: number): Record<string, unknown> => {
			const block = byId.get(id);
			const setting = layout.find((entry) => entry.id === id);
			return {
				id,
				name: block?.name ?? COMONAD_BLOCKS.find((entry) => entry.id === id)?.name ?? id,
				prefix: setting?.prefix ?? DEFAULT_BLOCK_PREFIX[id],
				defaultPrefix: DEFAULT_BLOCK_PREFIX[id],
				body: block?.body ?? '',
				text: block?.text ?? '',
				tokens: block ? estimateTokens(block.text) : 0,
				placement: block?.placement ?? 'system',
				enabled,
				order,
			};
		};
		const comonad = layout.map((entry, index) => comonadRow(entry.id, entry.enabled, index));

		const mode = policy ? (MODE_LABELS[policy.workMode] ?? policy.workMode).split(' — ')[0] : '';
		const tools = ctx.tools.layout().map(({ tool, enabled }, order) => {
			const policyOffered = visible.has(tool.name);
			const offered = enabled && policyOffered && toolsGate;
			const reason = !enabled
				? 'switched off in Prompts'
				: !toolsGate
					? 'the Tools block is off'
					: policyOffered
						? undefined
						: !policy
							? 'no active chat'
							: !capabilityAllowed(tool.capability, policy)
								? `not in ${mode} mode`
								: tool.needsNetwork && !policy.network
									? 'network is off'
									: tool.needsWorkspace && !policy.workingDirectory.trim()
										? 'no workspace'
										: unavailableInSandbox(tool, policy)
											? `not available under ${policy.sandboxMode}`
											: 'not offered';
			return {
				name: tool.name,
				capability: tool.capability,
				description: tool.description,
				parameters: tool.parameters,
				visible: offered,
				reason,
				enabled,
				order,
				// What travels with every request is the whole definition, parameter schema included — the
				// panel counts the same thing the context budget does, not just the prose.
				tokens: estimateTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })),
			};
		});
		return {
			chat:
				session && policy
					? {
							title: session.title,
							mode: MODE_LABELS[policy.workMode] ?? policy.workMode,
							approval: APPROVAL_LABELS[policy.approval] ?? policy.approval,
							dangerous: DANGER_LABELS[policy.dangerousCommands] ?? policy.dangerousCommands,
							approvalResponse: APPROVAL_RESPONSE_LABELS[policy.approvalResponse] ?? policy.approvalResponse,
							sandbox: SANDBOX_LABELS[policy.sandboxMode] ?? policy.sandboxMode,
						}
					: null,
			toolsBlockEnabled,
			comonad,
			tools,
			defaults: {
				comonad: defaultPromptLayout(),
				tools: ctx.tools.all().map((tool) => ({ name: tool.name })),
			},
		};
	};

	/**
	 * Read every provider's credential, then ask every endpoint for its models, and hand the rows to
	 * the panel. Touches no settings, so no state push — a completion here must never re-arm the push
	 * that clears the table.
	 *
	 * Two phases, because the two halves cost wildly different things: the keychain is local and
	 * instant, the model listing is a network round trip per endpoint. Posting the credential first is
	 * what makes a provider that was just added light up in the same frame as its row, instead of
	 * waiting out every other endpoint's probe.
	 */
	const postProviderStatus = async (): Promise<void> => {
		if (!panel) {
			return;
		}
		const run = ++statusRun;
		const entries = providersOf(ctx.settings.get());
		lastProviderSignature = providerSignature();
		const postRows = (rows: ProviderStatusRow[]): void => {
			void panel?.webview.postMessage({ type: 'providerStatus', rows });
		};

		const keyed = await Promise.all(
			entries.map(async (entry) => ({ entry, info: await ctx.model.keyInfo(entry.id) })),
		);
		if (!panel || run !== statusRun) {
			return;
		}
		const credentials = keyed.map(({ entry, info }) => providerStatusRow(entry, info, undefined, statusRows.get(entry.id)));
		// Keep the snapshot current even mid-probe: a state push landing now carries the credential
		// that was just read, and only the listing half is still unknown.
		statusRows = new Map(credentials.map((row) => [row.id, row]));
		postRows(credentials);

		// Concurrent, so one dead host cannot hold back every other row: each probe is already
		// bounded by the model menu's own timeout.
		const probed = await Promise.all(
			keyed.map(async ({ entry, info }) => ({ entry, info, probe: await ctx.model.probeModels(entry.id) })),
		);
		if (!panel || run !== statusRun) {
			return;
		}
		const rows = probed.map(({ entry, info, probe }) => providerStatusRow(entry, info, probe));
		statusRows = new Map(rows.map((row) => [row.id, row]));
		postRows(rows);
	};

	/** Coalesce the writes one action makes into a single probe. */
	const scheduleProviderStatus = (force = false): void => {
		if (!panel) {
			return;
		}
		clearTimeout(statusTimer);
		statusTimer = setTimeout(() => {
			statusTimer = undefined;
			// A panel action may already have probed what this wake-up was queued for: the run sets
			// the signature, so a match means nothing is left to read.
			if (!force && providerSignature() === lastProviderSignature) {
				return;
			}
			void postProviderStatus();
		}, 150);
	};

	const handle = async (message: SettingsGuestMessage): Promise<void> => {
		if (!panel) {
			return;
		}
		try {
			switch (message.type) {
				case 'refresh':
					// A refresh is the user asking the endpoints again, so skip the cached model lists.
					pushState();
					void refreshModels(true);
					return;
				case 'ready':
					pushState();
					// The first paint has no status yet; read the credentials now rather than making the
					// user press List models to see where each key comes from.
					void postProviderStatus();
					return;
				case 'listDirs':
					void panel.webview.postMessage({ type: 'dirs', ...listDirs(String(message.path ?? '')) });
					return;
				case 'selectScope':
					panelScopeName = panelScope(message.scope);
					return;
				case 'resetSession': {
					const session = ctx.sessions.active();
					if (!session) {
						void panel.webview.postMessage({ type: 'error', message: 'No active chat to reset.' });
						return;
					}
					ctx.sessions.resetSettings(session);
					void panel.webview.postMessage({ type: 'ok', message: 'Session settings reset to User/Workspace.' });
					return;
				}
				case 'close':
					panel.dispose();
					return;
				case 'saveAgent':
					// No `ok`: the state push after the write redraws the live controls.
					await apply((message.config ?? {}) as Record<string, unknown>, panelScope(message.scope));
					break;
				case 'cleanScratch': {
					const result = ctx.scratch.clean();
					const trees = `${result.removed} scratch tree${result.removed === 1 ? '' : 's'}`;
					void panel.webview.postMessage({
						type: 'ok',
						message: `Removed ${trees}${result.skipped ? ` (skipped ${result.skipped})` : ''}.`,
					});
					break;
				}
				case 'saveSubagents':
					await ctx.settings.update(
						'subagents',
						sanitizeSubagentGrants(message.subagents),
						fileScope(message.scope),
					);
					break;
				case 'openLocalModels':
					await vscode.commands.executeCommand('comonad.openLocalModelSettings');
					break;
				case 'reconnectLocal': {
					const ok = await ctx.model.reconnectLocalHost();
					void panel.webview.postMessage({
						type: ok ? 'ok' : 'error',
						message: ok
							? 'Comonad Local reconnected.'
							: 'Comonad Local is still unreachable — check that the extension is installed on this machine.',
					});
					void refreshModels(true);
					break;
				}
				case 'configureModel':
					await vscode.commands.executeCommand('comonad.configureModel', { scope: fileScope(message.scope) });
					// A newly added provider shows without another click on List models. The probe goes
					// first: `refreshModels` invalidates every catalog it touches, and a status read that
					// ran after it would start from a cold cache for no reason.
					await postProviderStatus();
					void refreshModels(true);
					{
						const model = ctx.settings.get().model;
						const id = model && model !== 'auto' ? model.split(':')[0] : '';
						if (id) {
							void panel.webview.postMessage({ type: 'editProvider', id });
						}
					}
					break;
				case 'saveProvider': {
					const raw = message.entry;
					if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
						void panel.webview.postMessage({ type: 'error', message: 'A provider entry is required.' });
						return;
					}
					const id = String((raw as { id?: unknown }).id ?? '').trim().toLowerCase();
					const scope = fileScope(message.scope);
					const result = sanitizeProviderLayer({ [id]: raw }, `${scope}.providers`);
					if (result.errors.length || !result.providers[id] || result.providers[id] === null) {
						void panel.webview.postMessage({
							type: 'error',
							message: result.errors.join('\n') || 'The provider entry could not be saved.',
						});
						return;
					}
					const layers = ctx.settings.providerLayers();
					const target: ProviderLayer = { ...layers[scope], [id]: result.providers[id] as ProviderEntry };
					await ctx.settings.updateMany({ providers: target }, scope);
					ctx.model.invalidateCatalog(id);
					void panel.webview.postMessage({ type: 'ok', message: `${id}: provider saved.` });
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'setProviderKey': {
					const id = String(message.id ?? '');
					const entry = providersOf(ctx.settings.get()).find((row) => row.id === id);
					if (!entry) {
						return;
					}
					const scope = fileScope(message.scope);
					const answer = await vscode.window.showInputBox({
						prompt: `API key for ${id} — stored by VS Code for this endpoint`,
						password: true,
						ignoreFocusOut: true,
					});
					if (answer === undefined) {
						return;
					}
					if (!answer) {
						void panel.webview.postMessage({ type: 'error', message: 'The API key was empty; nothing was stored.' });
						return;
					}
					await ctx.model.setSecret(id, answer, entry.base, scope);
					ctx.model.invalidateCatalog(id);
					void panel.webview.postMessage({ type: 'ok', message: `${id}: key saved.` });
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'deleteProvider': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const layers = ctx.settings.providerLayers();
					const owned = layers[scope][id] !== undefined;
					const answer = await vscode.window.showWarningMessage(
						owned
							? `Delete provider "${id}" from ${scope} settings?`
							: `Disable inherited provider "${id}" in ${scope} settings?`,
						{ modal: true },
						owned ? 'Delete' : 'Disable',
					);
					if (!answer) {
						return;
					}
					const target: ProviderLayer = { ...layers[scope] };
					if (owned) {
						delete target[id];
					} else {
						target[id] = null;
					}
					await ctx.settings.updateMany({ providers: target }, scope);
					ctx.model.invalidateCatalog(id);
					void panel.webview.postMessage({ type: 'ok', message: `${id}: provider removed from this scope.` });
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'saveProviders': {
					let parsed: unknown;
					try {
						parsed = JSON.parse(String(message.json ?? '{}')) as unknown;
					} catch {
						void panel.webview.postMessage({ type: 'error', message: 'Providers must be a JSON object.' });
						return;
					}
					const scope = fileScope(message.scope);
					const result = sanitizeProviderLayer(parsed, `${scope}.providers`);
					if (result.errors.length) {
						void panel.webview.postMessage({ type: 'error', message: result.errors.join('\n') });
						return;
					}
					await ctx.settings.update('providers', result.providers, scope);
					ctx.model.invalidateCatalog();
					void panel.webview.postMessage({
						type: 'ok',
						message: `Provider overrides updated in ${settingsDisplayPath(ctx.host.settingsPath(scope), homedir())}.`,
					});
					void refreshModels(true);
					void postProviderStatus();
					break;
				}
				case 'saveRoutes': {
					const routes = (message.routes ?? {}) as Record<string, unknown>;
					const known = new Set(providersOf(ctx.settings.get()).map((entry) => entry.id));
					const clean: Record<string, string> = {};
					for (const key of ['compaction', 'softRoute', 'hook', 'dangerReview'] as const) {
						const value = routes[key];
						if (typeof value !== 'string' || !value.trim()) {
							continue;
						}
						const ref = value.trim();
						const providerId = ref.split(':')[0] ?? '';
						if (providerId !== 'auto' && providerId !== '' && !known.has(providerId)) {
							void panel.webview.postMessage({ type: 'error', message: `${key}: unknown provider "${providerId}".` });
							return;
						}
						clean[key] = ref;
					}
					await ctx.settings.update('modelRoutes', clean, fileScope(message.scope));
					void panel.webview.postMessage({ type: 'ok', message: 'Model routing saved.' });
					break;
				}
				case 'probeProviders':
					// No settings changed: answer with rows only, and skip the fall-through schedulePush.
					await postProviderStatus();
					return;
				case 'forgetKey': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const answer = await vscode.window.showWarningMessage(
						scope === 'workspace'
							? `Forget the workspace key for ${id}? The user key, if any, remains as the fallback.`
							: `Forget the user key for ${id}? Every workspace that relies on this endpoint key will lose it.`,
						'Forget',
					);
					if (answer !== 'Forget') {
						return;
					}
					await ctx.model.forgetSecret(id, scope);
					ctx.model.invalidateCatalog(id);
					void panel.webview.postMessage({ type: 'ok', message: `${id}: ${scope} key forgotten.` });
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'disableProvider': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const info = await ctx.model.keyInfo(id);
					let forget = false;
					if (info.stored && info.storedScope === scope) {
						const answer = await vscode.window.showWarningMessage(
							`${id} has a stored ${scope} key. Disable the provider and forget that key?`,
							'Disable and forget',
							'Disable and keep key',
						);
						if (!answer) {
							return;
						}
						forget = answer === 'Disable and forget';
					}
					const layers = ctx.settings.providerLayers();
					const target: ProviderLayer = { ...layers[scope], [id]: null };
					await ctx.settings.updateMany({ providers: target }, scope);
					if (forget) {
						await ctx.model.forgetSecret(id, scope);
					}
					ctx.model.invalidateCatalog(id);
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'resetProvider': {
					const id = String(message.id ?? '');
					const scope = fileScope(message.scope);
					const layers = ctx.settings.providerLayers();
					const target: ProviderLayer = { ...layers[scope] };
					delete target[id];
					await ctx.settings.updateMany({ providers: target }, scope);
					ctx.model.invalidateCatalog(id);
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'setKeySource': {
					// Both a keychain key and an env var exist: the endpoint records which wins.
					const id = String(message.id ?? '');
					const source = message.source === 'env' ? 'env' : 'keychain';
					const scope = fileScope(message.scope);
					if (!(await patchProvider(ctx, id, scope, { keySource: source }))) {
						return;
					}
					void panel.webview.postMessage({ type: 'ok', message: `${id}: key now comes from ${source === 'env' ? 'the environment' : 'the keychain'}.` });
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'editKeyEnv': {
					// The key chip opens a prompt: the env var name(s) this provider reads.
					const id = String(message.id ?? '');
					const entry = providersOf(ctx.settings.get()).find((row) => row.id === id);
					if (!entry) {
						return;
					}
					const definition = ctx.model.definitions().find((row) => row.id === definitionIdOf(entry));
					const effective = entry.keyEnv ?? definition?.keyEnv ?? '';
					const current = Array.isArray(effective) ? effective.join(', ') : effective;
					const answer = await vscode.window.showInputBox({
						prompt: `${id}: environment variable(s) holding the key, comma separated — empty uses the definition's default`,
						value: current,
						ignoreFocusOut: true,
					});
					if (answer === undefined) {
						return;
					}
					const names = answer.split(',').map((name) => name.trim()).filter(Boolean);
					const scope = fileScope(message.scope);
					if (!(await patchProvider(ctx, id, scope, { keyEnv: names.length ? (names.length === 1 ? names[0] : names) : null }))) {
						return;
					}
					void panel.webview.postMessage({
						type: 'ok',
						message: names.length ? `${id}: keyEnv = ${names.join(', ')}.` : `${id}: keyEnv cleared — using the definition's default.`,
					});
					void postProviderStatus();
					void refreshModels(true);
					break;
				}
				case 'saveMcp': {
					let parsed: unknown;
					try {
						parsed = JSON.parse(String(message.json ?? '{}'));
					} catch {
						void panel.webview.postMessage({ type: 'error', message: 'MCP servers must be a JSON object.' });
						return;
					}
					const servers = sanitizeMcpServers(parsed);
					const scope = fileScope(message.scope);
					await ctx.settings.update('mcpServers', servers, scope);
					await ctx.mcp.reload();
					void panel.webview.postMessage({
						type: 'ok',
						message: `MCP servers updated in ${settingsDisplayPath(ctx.host.settingsPath(scope), homedir())}.`,
					});
					break;
				}
				case 'reloadMcp':
					await ctx.mcp.reload();
					void panel.webview.postMessage({ type: 'ok', message: 'MCP servers reloaded.' });
					break;
				case 'plugins': {
					if (message.action === 'reload') {
						await pluginHost()?.reconcile();
					} else if (message.action === 'toggle') {
						await pluginHost()?.set(String(message.id ?? ''), { disabled: Boolean(message.disabled) });
					} else if (message.action === 'install') {
						await installPlugin();
					} else if (message.action === 'uninstall') {
						await uninstallPlugin(String(message.id ?? ''));
					}
					break;
				}
				case 'pluginTree': {
					// The chain is text the client prints as it is: the panel has the whole list already.
					void panel.webview.postMessage({ type: 'pluginTree', id: String(message.id ?? ''), text: pluginTree(pluginNodes(), String(message.id ?? '')) });
					return;
				}
				case 'prompts': {
					void panel.webview.postMessage({ type: 'prompts', prompts: await promptsSlice() });
					break;
				}
				case 'inspectPrompts': {
					void panel.webview.postMessage({ type: 'inspectPrompts', preview: await ctx.agent.promptPreview() });
					break;
				}
				case 'savePrompts': {
					const scope = fileScope(message.scope);
					const prompts = parsePromptLayout(message.prompts);
					const nextTools = parseToolLayout(message.toolPrompts);
					// A tool that is temporarily unregistered keeps its saved place and switch: the editor
					// only knows the tools loaded right now, so anything it did not mention is carried over.
					const seen = new Set(nextTools.map((entry) => entry.name));
					for (const entry of ctx.settings.get().toolPrompts) {
						if (!seen.has(entry.name)) {
							nextTools.push(entry);
							seen.add(entry.name);
						}
					}
					await ctx.settings.update('prompts', prompts, scope);
					await ctx.settings.update('toolPrompts', nextTools, scope);
					// Not the generic `ok`: that also clears the form's dirty flag, which belongs to the
					// other tabs and may hold edits this save does not write.
					void panel.webview.postMessage({ type: 'prompts', prompts: await promptsSlice(), saved: true });
					break;
				}
				case 'openConfig': {
					const scope = fileScope(message.scope);
					const file = ctx.host.settingsPath(scope);
					if (!file) {
						throw new Error('Open a workspace folder before using workspace settings.');
					}
					if (scope === 'workspace' && !ctx.host.trusted()) {
						throw new Error('Trust this workspace before using workspace settings.');
					}
					ensureSettingsFile(file);
					const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
					await vscode.window.showTextDocument(document, { preview: false });
					return;
				}
			}
		} catch (error) {
			void panel.webview.postMessage({ type: 'error', message: describe(error) });
		}
		schedulePush();
	};

	/** Reveal the panel. */
	const open = (initialScope?: SettingsTarget): void => {
		if (panel) {
			panel.reveal();
			if (initialScope) {
				panelScopeName = initialScope;
				void panel.webview.postMessage({ type: 'scope', scope: initialScope });
			}
			pushState();
			void postProviderStatus();
			return;
		}
		const extensionUri = ctx.host.extensionUri as vscode.Uri;
		const first = scopeState(initialScope);
		panelScopeName = first.defaultScope;
		panel = vscode.window.createWebviewPanel('comonad.settings', 'Comonad Settings', vscode.ViewColumn.Active, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.file(join(extensionUri.fsPath, 'resources'))],
		});
		panel.onDidDispose(() => {
			panel = null;
		});
		panel.webview.html = settingsDocument(panel.webview, extensionUri, scopeState(initialScope));
		panel.webview.onDidReceiveMessage((message: unknown) => {
			if (isSettingsGuestMessage(message)) {
				queue = queue.then(() => handle(message));
			}
		});
		pushState();
		void postProviderStatus();
	};

	ctx.on('settings/changed', () => {
		schedulePush();
		// A provider added through the chat menu, the command palette, the slash command or a hand
		// edit lands here, not in a handler of this panel. Only a change to the endpoint set costs a
		// probe — a mode, budget or UI switch must not send every endpoint to the network.
		if (providerSignature() === lastProviderSignature) {
			return;
		}
		scheduleProviderStatus();
	});
	ctx.on('tools/changed', schedulePush);
	ctx.on('plugins/changed', schedulePush);
	ctx.on('catalog/changed', schedulePush);
	// Session scope follows the active chat. Other scopes don't care about transcript updates, so a
	// streaming turn must not repaint the Settings panel.
	ctx.on('sessions/changed', () => {
		const available = Boolean(ctx.sessions.active());
		if (panelScopeName === 'session' || available !== lastSessionAvailable) {
			lastSessionAvailable = available;
			schedulePush();
		}
	});
	ctx.on('sessions/deleted', schedulePush);
	// A saved key changes both the no-key markers and the lists each endpoint can now report. The
	// key is not part of the endpoint signature, so this wake-up may not be skipped.
	ctx.on('llm/keys-changed', () => {
		schedulePush();
		void refreshModels(true);
		scheduleProviderStatus(true);
	});
	ctx.on('model/catalog-changed', () => {
		schedulePush();
		void refreshModels(true);
	});
	// The local half moved: force the local read, but leave the remote endpoints on their cached
	// lists. A local provider edit must not send every remote provider back to `/models`.
	ctx.on('model/local-catalog-changed', () => {
		schedulePush();
		void refreshModels(true, 'local');
	});
	// A lease that expired and re-helloed changes the status card without changing the catalog;
	// repaint the state (not the model list) so "Connected" is never a stale claim.
	ctx.on('model/local-status-changed', schedulePush);
	lastProviderSignature = providerSignature();

	registerCommand(ctx, 'comonad.openSettings', (scope?: SettingsTarget) => open(scope));
	registerCommand(ctx, 'comonad.reconnectLocalModelHost', async () => {
		const ok = await ctx.model.reconnectLocalHost();
		void vscode.window.showInformationMessage(
			ok ? 'Comonad: local model host reconnected.' : 'Comonad: local model host is still unreachable.',
		);
	});
	registerCommand(ctx, 'comonad.openLocalModelSettings', async () => {
		try {
			await vscode.commands.executeCommand('comonad.local.openModelSettings');
		} catch {
			void vscode.window.showWarningMessage('Comonad Local is not installed. Install the local model host extension first.');
		}
	});
	registerCommand(ctx, 'comonad.reloadMcp', async () => {
		await ctx.mcp.reload();
		await ctx.mcp.ensure();
		void vscode.window.showInformationMessage('Comonad: MCP servers reloaded.');
	});
	registerCommand(ctx, 'comonad.pickModel', (scope?: SettingsScope) => pickModel(ctx, scope));
	registerCommand(ctx, 'comonad.configureModel', (preset?: { providerId?: string; model?: string; scope?: SettingsScope }) =>
		configureModel(ctx, preset, preset?.scope),
	);
}
settingsPanel.inject = ['host', 'settings', 'model', 'tools', 'mcp', 'sessions', 'agent', 'catalog', 'scratch'];

export async function pickModel(
	ctx: Context,
	scope: SettingsScope = workspaceFirstScope(ctx.settings.workspace(), ctx.settings.trusted()),
): Promise<void> {
	const choices = await ctx.model.availableModels({ refresh: true });
	const setup = ctx.model.setupChoices();
	const groups = groupModelChoices(choices);
	const auto = choices.find((choice) => choice.id === 'auto');
	const items: (vscode.QuickPickItem & { id: string })[] = [];
	const setupByDefinition = new Map<string, typeof setup>();
	for (const row of setup) {
		const list = setupByDefinition.get(row.providerId) ?? [];
		list.push(row);
		setupByDefinition.set(row.providerId, list);
	}
	const emit = (choice: (typeof choices)[number]): void => {
		items.push({
			label: choice.needsKey ? `$(warning) ${choice.label}` : choice.label,
			description: choice.description,
			id: choice.id,
		});
	};
	for (const group of groups) {
		items.push({ kind: vscode.QuickPickItemKind.Separator, label: group.providerLabel, id: '' });
		for (const choice of group.choices) {
			emit(choice);
		}
		for (const row of setupByDefinition.get(group.definitionId) ?? []) {
			items.push({ label: row.label, description: row.description, id: row.id });
			setupByDefinition.delete(group.definitionId);
		}
	}
	// Definitions that only offer setup (not configured yet) get their own group at the end.
	for (const [providerId, rows] of setupByDefinition) {
		items.push({ kind: vscode.QuickPickItemKind.Separator, label: rows[0]?.providerLabel ?? providerId, id: '' });
		for (const row of rows) {
			items.push({ label: row.label, description: row.description, id: row.id });
		}
	}
	if (auto) {
		emit(auto);
	}
	items.push({ label: '$(gear) Configure a provider…', description: 'Add an OpenAI-compatible endpoint', id: '' });
	const picked = await vscode.window.showQuickPick(items, {
		title: 'Comonad model',
		ignoreFocusOut: true,
		matchOnDescription: true,
	});
	if (!picked) {
		return;
	}
	const setupRef = parseSetupRef(picked.id);
	if (setupRef) {
		await configureModel(ctx, setupRef, scope);
		return;
	}
	if (!picked.id) {
		await configureModel(ctx, undefined, scope);
		return;
	}
	const choice = choices.find((item) => item.id === picked.id);
	if (choice?.needsKey) {
		const action = await vscode.window.showWarningMessage(
			`Comonad: ${choice.label} has no API key for its endpoint.`,
			'Configure provider…',
		);
		if (action) {
			await configureModel(ctx, undefined, scope);
		}
		return;
	}
	await ctx.settings.update('model', picked.id, scope);
}

/** The persisted shape of an effective entry: runtime provenance is not written. */
function withoutOrigin(entry: ProviderEntry): ProviderEntry {
	const { origin: _origin, ...rest } = entry;
	return rest;
}

/**
 * Persist one provider override. The target scope's layer is the source of truth: an existing
 * entry is patched, an inherited entry is copied once, and a new one is appended. The model is
 * written in the same file operation so a provider and its selection cannot land in two scopes.
 */
async function saveProvider(ctx: Context, instance: ProviderEntry, scope: SettingsScope, key?: string): Promise<void> {
	const id = instance.id.trim().toLowerCase();
	const layers = ctx.settings.providerLayers();
	const target: ProviderLayer = { ...layers[scope] };
	const current = target[id];
	const effective = ctx.settings.get().providers[id];
	const base = current && current !== null
		? current
		: effective
			? withoutOrigin(effective)
			: undefined;
	const next = {
		...(base ?? {}),
		...withoutOrigin(instance),
		id,
	} as ProviderEntry;
	target[id] = next;
	await ctx.settings.updateMany(
		{ providers: target, model: formatModelId(id, instance.model) },
		scope,
	);
	if (key) {
		await ctx.model.setSecret(id, key, instance.base, scope);
	}
	ctx.model.invalidateCatalog(id);
}

/** Patch one provider in one scope, copying an inherited entry into an explicit override. */
async function patchProvider(ctx: Context, id: string, scope: SettingsScope, patch: Partial<ProviderEntry>): Promise<boolean> {
	const layers = ctx.settings.providerLayers();
	const target: ProviderLayer = { ...layers[scope] };
	const current = target[id];
	const effective = ctx.settings.get().providers[id];
	const base = current && current !== null
		? current
		: effective
			? withoutOrigin(effective)
			: undefined;
	if (!base) {
		return false;
	}
	target[id] = { ...base, ...patch, id };
	await ctx.settings.updateMany({ providers: target }, scope);
	ctx.model.invalidateCatalog(id);
	return true;
}

/**
 * A setup row's payload: `__setup:<providerId>[:<model>]`. Split on the first two colons only, so a
 * model id containing colons survives intact.
 */
export function parseSetupRef(ref: string): { providerId: string; model?: string } | undefined {
	if (!ref.startsWith('__setup:')) {
		return undefined;
	}
	const rest = ref.slice('__setup:'.length);
	const colon = rest.indexOf(':');
	if (colon < 0) {
		return { providerId: rest };
	}
	const model = rest.slice(colon + 1);
	return { providerId: rest.slice(0, colon), model: model || undefined };
}

/**
 * The one add-provider flow. No preset: pick a definition, then base/key/model — definitions
 * that carry defaults (base URL, keyEnv) skip those questions. With a preset (a `__setup:` row)
 * the definition and often the model are already known, so only the missing pieces are asked.
 */
export async function configureModel(
	ctx: Context,
	preset?: { providerId?: string; model?: string },
	scope: SettingsScope = workspaceFirstScope(ctx.settings.workspace(), ctx.settings.trusted()),
): Promise<void> {
	const definitions = ctx.model.definitions();
	const configured = providersOf(ctx.settings.get());
	const remote = ctx.host.remoteName();

	// --- which provider? ---
	const presetId = preset?.providerId;
	let definition = presetId ? definitions.find((def) => def.id === presetId) : undefined;
	if (preset?.providerId && !definition) {
		// A stale setup ref: the full wizard owns it.
		preset = undefined;
	}
	if (!definition) {
		const ordered = [...definitions].sort((a, b) => (a.id === 'custom' ? 1 : b.id === 'custom' ? -1 : 0));
		const picked = await vscode.window.showQuickPick(
			ordered.map((def) => ({
				label: providerLabelFor(def.id),
				description: def.baseURL ?? 'base URL entered next',
				id: def.id,
			})),
			{ title: 'Add a provider', ignoreFocusOut: true },
		);
		if (!picked) {
			return;
		}
		definition = definitions.find((def) => def.id === picked.id);
		if (!definition) {
			return;
		}
	}
	const def = definition;
	const defLabel = providerLabelFor(def.id);

	// --- entry id: the definition id, or the first free suffix; existing → confirm replace ---
	let id = def.id;
	if (configured.some((entry) => entry.id === id)) {
		if (preset) {
			// The setup row raced an existing entry of the same provider: reuse it below.
			id = '';
		} else {
			const replace = await vscode.window.showWarningMessage(
				`Comonad: ${defLabel} is already configured as "${def.id}". Replace it?`,
				'Replace',
			);
			if (replace !== 'Replace') {
				return;
			}
			id = def.id;
		}
	} else if (!preset) {
		const answer = await vscode.window.showInputBox({
			prompt: 'Provider id (letters, digits, dash, no colon)',
			value: id,
			ignoreFocusOut: true,
		});
		if (answer === undefined) {
			return;
		}
		if (answer.includes(':')) {
			void vscode.window.showWarningMessage('Comonad: a provider id cannot contain ":", it separates the model in `comonad.model`.');
			return;
		}
		const chosen = (answer || def.id).trim().toLowerCase();
		if (!/^[a-z0-9][a-z0-9._-]*$/.test(chosen) || chosen.length > 64) {
			void vscode.window.showWarningMessage('Comonad: a provider id must be lowercase letters, digits, dot, underscore or dash.');
			return;
		}
		id = chosen;
	} else {
		// Preset with a free id: mint it without asking (suffix if a race took the name).
		for (let n = 2; configured.some((entry) => entry.id === id); n++) {
			id = `${def.id}-${n}`;
		}
	}

	// An existing entry for this definition (setup-row race): repoint the chat, nothing to create.
	const existing = id === '' ? configured.find((entry) => definitionIdOf(entry) === def.id) : undefined;
	if (existing) {
		const model = preset?.model ?? existing.model ?? '';
		if (model) {
			await ctx.settings.update('model', formatModelId(existing.id, model), scope);
		}
		return;
	}

	const entryId = id || def.id;
	const effectiveExisting = configured.find((entry) => entry.id === entryId);
	const targetLayer = ctx.settings.providerLayers()[scope];
	const targetExisting = targetLayer[entryId];
	const scopedExisting = targetExisting && targetExisting !== null ? targetExisting : undefined;

	// --- base: the scoped/effective entry first, then the definition default ---
	const defaultBase = scopedExisting?.base ?? effectiveExisting?.base ?? def.baseURL?.trim();
	let base: string;
	if (defaultBase) {
		const answer = await vscode.window.showInputBox({
			prompt: `API base URL for ${defLabel}`,
			value: defaultBase,
			ignoreFocusOut: true,
		});
		if (answer === undefined) {
			return;
		}
		base = answer.trim() || defaultBase;
	} else {
		const answer = await vscode.window.showInputBox({ prompt: 'API base URL', ignoreFocusOut: true });
		if (!answer?.trim()) {
			return;
		}
		base = answer.trim();
	}
	try {
		const url = new URL(base);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			void vscode.window.showWarningMessage('Comonad: the provider base must be an http(s) URL.');
			return;
		}
	} catch {
		void vscode.window.showWarningMessage('Comonad: the provider base must be a valid http(s) URL.');
		return;
	}
	if (remote && isLoopbackBase(base)) {
		const go = await vscode.window.showWarningMessage(
			`Comonad runs on the remote (${remote}). ${base} is a loopback address there: it reaches the remote machine, not your local one.`,
			'Continue anyway',
		);
		if (go !== 'Continue anyway') {
			return;
		}
	}

	// --- keyEnv: the definition owns it; only definitions without one are asked ---
	let keyEnv: string[] = [];
	if (!def.keyEnv) {
		const currentKeyEnv = effectiveExisting?.keyEnv ?? '';
		const answer = await vscode.window.showInputBox({
			prompt: 'Environment variable(s) holding the key, comma separated (optional)',
			value: Array.isArray(currentKeyEnv) ? currentKeyEnv.join(', ') : currentKeyEnv,
			ignoreFocusOut: true,
		});
		if (answer === undefined) {
			return;
		}
		keyEnv = answer.split(',').map((name) => name.trim()).filter(Boolean);
	}

	// --- key: remote providers use this machine's SecretStorage ---
	let storedKey = await ctx.model.storedKeyFor(base, scope);
	const stored = Boolean(storedKey);
	const answer = await vscode.window.showInputBox({
		prompt: stored
			? 'API key — this provider already has a saved key; leave empty to reuse it'
			: keyEnv.length
				? `API key — stored by VS Code; leave empty to read ${keyEnv.join(' or ')} from the ${remote ? 'remote ' : ''}environment`
				: def.keyEnv
					? `API key — stored by VS Code; leave empty to read ${def.keyEnv} from the ${remote ? 'remote ' : ''}environment`
					: 'API key — stored by VS Code for this provider',
		password: true,
		ignoreFocusOut: true,
	});
	if (answer === undefined) {
		return;
	}
	const key = answer;

	// --- probe, then pick the model ---
	const probeEntry: ProviderEntry = {
		...(effectiveExisting ? withoutOrigin(effectiveExisting) : {}),
		...(scopedExisting ?? {}),
		id: entryId,
		provider: def.id,
		base,
		model: preset?.model || effectiveExisting?.model || 'placeholder',
	};
	const probe = await ctx.model.probeProvider(probeEntry, key || storedKey || undefined);
	if (probe.error) {
		void vscode.window.showWarningMessage(`Comonad: could not list models from ${base}: ${probe.error}`);
	}
	let model = preset?.model ?? effectiveExisting?.model ?? '';
	if (!model) {
		if (probe.models.length) {
			const picked = await vscode.window.showQuickPick(
				probe.models.map((row) => ({
					label: row.label?.trim() || row.id,
					description: row.id,
					id: row.id,
				})),
				{
					title: `${defLabel}: pick the model`,
					ignoreFocusOut: true,
					matchOnDescription: true,
				},
			);
			if (picked === undefined) {
				return; // cancel aborts — a model is required
			}
			model = picked.id;
		} else {
			const typed = await vscode.window.showInputBox({ prompt: 'Model name', value: '', ignoreFocusOut: true });
			if (!typed) {
				return;
			}
			model = typed;
		}
	} else if (probe.ids.length && !probe.ids.includes(model)) {
		const go = await vscode.window.showWarningMessage(`Comonad: ${model} is not in ${base}'s list.`, 'Continue anyway');
		if (go !== 'Continue anyway') {
			return;
		}
	}

	// --- save ---
	const entry: ProviderEntry = { id: entryId, base, model };
	if (entryId !== def.id) {
		entry.provider = def.id;
	}
	if (!def.keyEnv) {
		entry.keyEnv = keyEnv.length ? (keyEnv.length === 1 ? keyEnv[0] : keyEnv) : null;
	}
	await saveProvider(ctx, entry, scope, key || storedKey || undefined);
	const file = settingsDisplayPath(ctx.host.settingsPath(scope), homedir());
	void vscode.window.showInformationMessage(`Comonad: ${defLabel} connected (${model})${file ? ` in ${file}` : ''}.`);
}

function sanitizeMcpServers(value: unknown): Record<string, McpServerSettings> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('MCP servers must be a JSON object.');
	}
	const next: Record<string, McpServerSettings> = {};
	for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
		if (!id.trim()) {
			throw new Error('An MCP server name cannot be empty.');
		}
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			throw new Error(`${id}: each MCP server must be an object.`);
		}
		const row = raw as Record<string, unknown>;
		const command = typeof row.command === 'string' ? row.command.trim() : '';
		const url = typeof row.url === 'string' ? row.url.trim() : '';
		if (!command && !url) {
			throw new Error(`${id}: set a command or a URL.`);
		}
		next[id] = raw as McpServerSettings;
	}
	return next;
}

/** A pane names its own tab and titles it, and that text lands in the host's markup: it is escaped. */
function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A 16px stroke icon: the sidebar draws these alone when it is collapsed to the icon rail. */
const tabIcon = (body: string): string => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;

const TAB_ICONS = {
	agent: tabIcon(
		'<rect x="3" y="5" width="10" height="7" rx="2"/><path d="M8 2.3v2.7M5.7 8.1h.01M10.3 8.1h.01M6.2 11.9v1.6M9.8 11.9v1.6"/>',
	),
	models: tabIcon(
		'<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v4c0 1.1 2.2 2 5 2s5-.9 5-2V4"/><path d="M3 8v4c0 1.1 2.2 2 5 2s5-.9 5-2V8"/>',
	),
	policies: tabIcon('<path d="M8 2.2 12.5 4v3.2c0 2.8-1.8 5-4.5 5.6-2.7-.6-4.5-2.8-4.5-5.6V4z"/><path d="M5.8 7.6 7.3 9l3-3"/>'),
	ui: tabIcon(
		'<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11M6 6v7"/>',
	),
	subagents: tabIcon(
		'<rect x="2.5" y="4" width="4.2" height="4.2" rx="1"/><rect x="9.3" y="4" width="4.2" height="4.2" rx="1"/><rect x="2.5" y="9.8" width="4.2" height="4.2" rx="1"/><path d="M9.4 10.1h4M11.4 8.1v4"/>',
	),
	mcp: tabIcon(
		'<path d="M6 2.4v3M10 2.4v3"/><path d="M4.4 5.4h7.2v2.2a3.6 3.6 0 0 1-7.2 0z"/><path d="M8 11.2v2.4"/>',
	),
	tools: tabIcon(
		'<path d="M10.7 2.7a3.1 3.1 0 0 0-3.9 3.9l-4 4a1.4 1.4 0 0 0 2 2l4-4a3.1 3.1 0 0 0 3.9-3.9L10.7 6 9.3 4.6z"/>',
	),
	prompts: tabIcon('<path d="M3 4h10M3 8h7M3 12h5"/><path d="M12.2 9.8l.5 1.2 1.3.5-1.3.5-.5 1.2-.5-1.2-1.3-.5 1.3-.5z"/>'),
	inspect: tabIcon('<circle cx="7" cy="7" r="4"/><path d="M10 10l3.3 3.3"/><path d="M5.4 7h3.2M7 5.4v3.2"/>'),
	plugins: tabIcon(
		'<path d="M6.1 3.2a1.2 1.2 0 0 1 2.4 0V4h2.1v2.1h.8a1.2 1.2 0 0 1 0 2.4h-.8V12H8.5v-.8a1.2 1.2 0 0 0-2.4 0v.8H3V9.5h.8a1.2 1.2 0 0 0 0-2.4H3V4h3.1z"/>',
	),
} as const;

/** Scope controls use the same 16px stroke language as the tab rail; no platform emoji. */
const SCOPE_ICONS = {
	scope: tabIcon('<path d="M2.6 8a5.4 5.4 0 1 0 10.8 0A5.4 5.4 0 0 0 2.6 8z"/><path d="M8 5.2v3.2l2.1 1.2"/>'),
	user: tabIcon('<circle cx="8" cy="5" r="2.4"/><path d="M3.6 13c.5-2.2 2.1-3.4 4.4-3.4s3.9 1.2 4.4 3.4"/>'),
	workspace: tabIcon('<path d="M2.5 4.2h4l1.2 1.4h5.8v6.2h-11z"/><path d="M2.5 6.2h11"/>'),
	session: tabIcon('<path d="M3 3.5h10v7H7l-2.6 2.2v-2.2H3z"/><path d="M5.4 6.2h5.2M5.4 8.4h3.4"/>'),
	file: tabIcon('<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>'),
} as const;

const tabButton = (id: string, label: string, title: string, icon: string): string =>
	`        <button class="tab" type="button" role="tab" id="tab-${escapeHtml(id)}" aria-controls="pane-${escapeHtml(id)}" data-tab="${escapeHtml(id)}" title="${escapeHtml(title)}"><span class="tab-icon">${icon}</span><span class="tab-label">${escapeHtml(label)}</span></button>`;

/** What the scope selector needs before the first state push arrives. */
export interface SettingsDocumentScope {
	/** The scope a fresh document (no remembered pick) starts on. */
	defaultScope: SettingsTarget;
	folderOpen: boolean;
	trusted: boolean;
	/** Display paths, so the first paint names the right file. */
	userFile: string;
	workspaceFile: string;
	/** Whether the Session scope has an active chat to edit. */
	sessionAvailable?: boolean;
	sessionTitle?: string;
}

export function settingsDocument(
	webview: vscode.Webview,
	extensionUri: vscode.Uri,
	scope: SettingsDocumentScope,
): string {
	const nonce = randomBytes(16).toString('base64');
	const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'settings.js'));
	const mermaid = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'mermaid.js'));
	const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'settings.css'));
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${style}" />
</head>
<body>
  <aside id="side">
    <input id="search" class="control" type="search" size="16" placeholder="Search settings" aria-label="Search settings" spellcheck="false" autocomplete="off" />
    <nav id="tabs" role="tablist" aria-orientation="vertical" aria-label="Comonad settings">
      <div class="tab-group">Setup</div>
${tabButton('models', 'Models', 'Models — providers, discovery and routing', TAB_ICONS.models)}
${tabButton('policies', 'Policies', 'Policies — the runtime policy pipeline', TAB_ICONS.policies)}
      <div class="tab-group">Chat</div>
${tabButton('agent', 'Agent', 'Agent — model, workspace, conversation', TAB_ICONS.agent)}
${tabButton('ui', 'UI', 'UI — how the conversation is displayed', TAB_ICONS.ui)}
      <div class="tab-group">Extend</div>
${tabButton('mcp', 'MCP', 'MCP — servers and their status', TAB_ICONS.mcp)}
${tabButton('plugins', 'Plugins', 'Plugins — every plugin in the tree, and what became of it', TAB_ICONS.plugins)}
${tabButton('subagents', 'Subagents', 'Subagents — step budget and per-agent capability grants', TAB_ICONS.subagents)}
      <div class="tab-group">Inspect</div>
${tabButton('prompts', 'Prompts', 'Prompts — Comonad blocks and tool definitions', TAB_ICONS.prompts)}
${tabButton('tools', 'Tools', 'Tools — what a turn may run', TAB_ICONS.tools)}
${tabButton('inspect', 'Inspect', 'Inspect — the tool policy flow, plugin dependencies and assembled messages', TAB_ICONS.inspect)}
    </nav>
    <div id="side-foot">
      <div class="row">
        <button class="secondary" id="close" type="button" title="Close"><span class="btn-icon" aria-hidden="true">✕</span><span class="btn-label">Close</span></button>
      </div>
    </div>
  </aside>
  <div id="side-resizer" role="separator" aria-orientation="vertical" aria-label="Resize the settings sidebar" tabindex="0"></div>

  <main id="content">
  <div id="scope-bar" class="scope-bar">
    <div class="scope-row">
      <span class="scope-title"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.scope}</span> Scope</span>
      <div id="scope-tabs" class="scope-tabs" role="radiogroup" aria-label="Where settings are saved">
        <button class="scope-tab" type="button" role="radio" data-scope="user" aria-checked="${scope.defaultScope === 'user'}" title="User — global defaults for every workspace"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.user}</span><span>User</span></button>
        <button class="scope-tab" type="button" role="radio" data-scope="workspace" aria-checked="${scope.defaultScope === 'workspace'}" title="Workspace — this workspace only"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.workspace}</span><span>Workspace</span></button>
        <button class="scope-tab" type="button" role="radio" data-scope="session" aria-checked="${scope.defaultScope === 'session'}" title="Session — this chat only"><span class="scope-icon" aria-hidden="true">${SCOPE_ICONS.session}</span><span>Session</span></button>
      </div>
      <button id="session-reset" class="secondary scope-reset" type="button" hidden title="Clear every Session override for this chat">Reset chat</button>
      <span id="session-overrides" class="hint" hidden></span>
      <span id="save-status" class="scope-status" role="status" aria-live="polite" aria-atomic="true" hidden></span>
      <button id="scope-path" class="link scope-icon-button" type="button" aria-label="Open the settings file" title="Open the settings file"><span aria-hidden="true">${SCOPE_ICONS.file}</span></button>
    </div>
  </div>
  <div id="search-results" class="search-results" hidden>
    <h1 class="page-title">Search results</h1>
    <div id="search-results-list"></div>
  </div>
  <section data-pane="agent">
    <h1 class="page-title">Agent</h1>
    <p class="group-note">Work mode, network, user rules, approvals and sandbox live in the <strong>Policies</strong> tab.</p>
    <h2 class="group-title">Workspace</h2>
    <div class="group">
      <div class="field">
        <label for="wd">Working directory</label>
        <p class="hint">Where the agent works. Empty uses the first workspace folder.</p>
        <div class="combo">
          <input id="wd" class="control" type="text" data-key="workingDirectory" spellcheck="false" autocomplete="off" placeholder="Empty uses the first workspace folder" />
          <div id="dirs" hidden></div>
        </div>
      </div>
      <div class="field">
        <label for="timeout">Command timeout</label>
        <p class="hint">Seconds before a shell command is killed. The model's fallback when it picks no timeout, and the fixed value when the override below is on.</p>
        <input id="timeout" class="control" type="number" min="1" data-key="commandTimeout" />
      </div>
      <div class="field">
        <label for="timeout-override">Always use the command timeout</label>
        <p class="hint">On: every foreground shell command gets the timeout above, ignoring the model's own. Off: the model chooses a timeout per call (clamped to 1–300 seconds), and the timeout above is the fallback when it omits one. Background tasks started with start_shell have no timeout.</p>
        <label class="check"><input type="checkbox" id="timeout-override" data-key="commandTimeoutOverride" /></label>
      </div>
      <div class="field">
        <label for="plans">Plan directory</label>
        <p class="hint">Workspace-relative folder for plan files.</p>
        <input id="plans" class="control" type="text" data-key="planDirectory" spellcheck="false" placeholder=".comonad/plans" />
      </div>
    </div>
    <h2 class="group-title">Conversation</h2>
    <div class="group">
      <div class="field">
        <label>Model</label>
        <p class="hint">The chat model pill changes this chat only. New chats start from Models → Default model.</p>
        <p class="hint" id="agent-model">No model selected.</p>
        <div class="row">
          <button class="secondary" id="agent-model-open" type="button">Open Models</button>
        </div>
      </div>
      <div class="field">
        <label for="reasoning-effort">Reasoning</label>
        <p class="hint">Default thinking effort for new chats. The chat model menu can override it for this chat.</p>
        <select id="reasoning-effort" class="control" data-key="reasoningEffort">
          <option value="auto">Auto</option>
          <option value="none">Off</option>
          <option value="minimal">Minimal</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
          <option value="xhigh">Extra high</option>
          <option value="max">Max</option>
        </select>
      </div>
      <div class="field">
        <label for="context-window">Context window</label>
        <p class="hint">Token window override for new chats. <code>0</code> uses the model's own window. The chat model menu can override it for this chat.</p>
        <input id="context-window" class="control" type="number" min="0" step="1" data-key="contextWindow" />
      </div>
      <div class="field">
        <label for="context">Context</label>
        <p class="hint">What the model actually receives: rendered text, token counts or raw form. Applies to the active chat and is the default for new chats.</p>
        <select id="context" class="control" data-key="contextForm"></select>
      </div>
      <div class="field">
        <label for="compaction-headroom">Summarize headroom</label>
        <p class="hint">Tokens kept free before a request triggers a summary. Checked before every model request; <code>0</code> turns proactive compaction off and leaves only the hard-limit trimming. Capped at half the window.</p>
        <input id="compaction-headroom" class="control" type="number" min="0" max="2000000" step="1000" data-key="compactionHeadroom" />
      </div>
      <div class="field">
        <label for="compaction-retain">Keep after summarizing</label>
        <p class="hint">Percent of the window kept verbatim after a summary. The newest turn is always kept; <code>/summarize</code> still folds everything before it.</p>
        <input id="compaction-retain" class="control" type="number" min="5" max="80" step="1" data-key="compactionRetainPercent" />
      </div>
    </div>
    <h2 class="group-title">Run budgets</h2>
    <div class="group">
      <p class="hint">Four independent hard limits for the main agent. Each one stops the run at its limit and keeps a partial transcript; 0 means no limit. Tokens are input + output; time is wall clock in milliseconds.</p>
      <div class="grid budget-grid" data-session-key="budget">
        <div class="field">
          <label for="budget-turns">Turns</label>
          <input id="budget-turns" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-tools">Tool calls</label>
          <input id="budget-tools" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-tokens">Tokens</label>
          <input id="budget-tokens" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="budget-milliseconds">Time (ms)</label>
          <input id="budget-milliseconds" class="control" type="number" min="0" step="1" />
        </div>
      </div>
    </div>
  </section>

  <section data-pane="models" hidden>
    <h1 class="page-title">Models</h1>
    <p class="group-note">Pick the provider and model you talk to. Keys and raw JSON live under Advanced.</p>
    <h2 class="group-title">Providers</h2>
    <div class="group">
      <div class="field">
        <label>Added providers</label>
        <p class="hint">Every provider you have added. Click a row to edit it. Raw JSON stays under Advanced.</p>
        <div id="provider-list" class="provider-list"></div>
        <div class="row">
          <button class="secondary" id="providers-add" type="button">Add provider…</button>
        </div>
        <div id="provider-editor" class="provider-editor" hidden>
          <div class="provider-editor-head">
            <h3 id="provider-editor-title">Edit provider</h3>
            <span id="provider-editor-dirty" class="hint" hidden>Unsaved changes</span>
          </div>
          <div id="provider-editor-errors" class="provider-issues" hidden></div>
          <div class="row">
            <div class="field">
              <label for="pe-id">Provider ID</label>
              <input id="pe-id" class="control" type="text" spellcheck="false" />
            </div>
            <div class="field">
              <label for="pe-definition">Definition</label>
              <select id="pe-definition" class="control"></select>
            </div>
          </div>
          <div class="field">
            <label for="pe-base">Base URL</label>
            <input id="pe-base" class="control" type="text" spellcheck="false" />
          </div>
          <div class="row">
            <div class="field">
              <label for="pe-wire">Wire</label>
              <select id="pe-wire" class="control"></select>
            </div>
            <div class="field">
              <label for="pe-model">Default model</label>
              <input id="pe-model" class="control" type="text" spellcheck="false" />
            </div>
          </div>
          <div class="row">
            <div class="field">
              <label for="pe-key-source">Key source</label>
              <select id="pe-key-source" class="control">
                <option value="keychain">Keychain</option>
                <option value="env">Environment variable</option>
              </select>
            </div>
            <div class="field">
              <label for="pe-key-env">Environment variable names</label>
              <input id="pe-key-env" class="control" type="text" spellcheck="false" placeholder="OPENAI_API_KEY" />
            </div>
          </div>
          <div class="row">
            <button class="secondary" id="pe-set-key" type="button">Set key</button>
            <button class="secondary" id="pe-forget-key" type="button">Forget key</button>
          </div>
          <details class="help-fold">
            <summary>Advanced fields</summary>
            <div class="row">
              <div class="field">
                <label for="pe-chat-path">Chat path</label>
                <input id="pe-chat-path" class="control" type="text" spellcheck="false" />
              </div>
              <div class="field">
                <label for="pe-models-path">Models path</label>
                <input id="pe-models-path" class="control" type="text" spellcheck="false" />
              </div>
            </div>
            <div class="field"><label for="pe-headers">Headers</label><textarea id="pe-headers" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-options">Options</label><textarea id="pe-options" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-retry">Retry</label><textarea id="pe-retry" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-timeouts">Timeouts</label><textarea id="pe-timeouts" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-fallback">Fallback provider IDs</label><textarea id="pe-fallback" class="control" spellcheck="false" rows="2"></textarea></div>
            <div class="field"><label for="pe-models">Model overrides</label><textarea id="pe-models" class="control" spellcheck="false" rows="3"></textarea></div>
            <div class="field"><label for="pe-model-rules">Model rules</label><textarea id="pe-model-rules" class="control" spellcheck="false" rows="2"></textarea></div>
            <div class="field"><label for="pe-auth">Auth scheme</label><textarea id="pe-auth" class="control" spellcheck="false" rows="2"></textarea></div>
          </details>
          <div class="row">
            <button class="primary" id="pe-save" type="button">Save provider</button>
            <button class="secondary" id="pe-cancel" type="button">Close</button>
            <button class="secondary" id="pe-delete" type="button">Delete</button>
          </div>
        </div>
      </div>
    </div>
    <h2 class="group-title">Local providers</h2>
    <div class="group">
      <div class="field">
        <label>Local providers (this computer)</label>
        <p class="hint">Managed by Comonad Local on this computer. Click a row to open Local Model Settings. Remote providers are added above; local ones are added there.</p>
        <p class="hint" id="local-provider-status"></p>
        <div id="local-provider-list" class="provider-list"></div>
        <p class="hint" id="local-provider-empty" hidden>No local providers configured. Open Local Model Settings to add one on this computer.</p>
        <div class="row">
          <button class="secondary" id="local-reconnect" type="button">Reconnect</button>
          <button class="secondary" id="open-local-models" type="button">Open Local Model Settings</button>
        </div>
      </div>
    </div>
    <h2 class="group-title">Models</h2>
    <div class="group">
      <div class="field">
        <label for="model">Default model</label>
        <p class="hint">What a new chat talks to. Pick the provider first, then one of its models. Tokenizer files stay JSON-only: set <code>tokenizerDir</code> in the settings file.</p>
        <div class="row">
          <select id="model-provider" class="control" title="Provider"></select>
          <select id="model" class="control" data-key="model" title="Model"></select>
          <button class="secondary" id="model-refresh" type="button">Refresh</button>
        </div>
      </div>
    </div>
    <h2 class="group-title">Routing</h2>
    <div class="group">
      <div class="field">
        <label>Per-purpose models</label>
        <p class="hint">Background tasks may run on their own model. Pick the provider first, then one of its models; empty uses the chat's own model.</p>
        <div class="row">
          <label class="route-label" for="route-compaction-provider">Compaction (summaries)</label>
          <select id="route-compaction-provider" class="control"></select>
          <select id="route-compaction" class="control"></select>
        </div>
        <div class="row">
          <label class="route-label" for="route-softRoute-provider">Soft routes (graph choices)</label>
          <select id="route-softRoute-provider" class="control"></select>
          <select id="route-softRoute" class="control"></select>
        </div>
        <div class="row">
          <label class="route-label" for="route-hook-provider">Prompt hooks</label>
          <select id="route-hook-provider" class="control"></select>
          <select id="route-hook" class="control"></select>
        </div>
        <div class="row">
          <label class="route-label" for="route-dangerReview-provider">Danger review (LLM)</label>
          <select id="route-dangerReview-provider" class="control"></select>
          <select id="route-dangerReview" class="control"></select>
        </div>
        <div class="row">
          <button class="primary" id="routes-save" type="button" disabled>Save routing</button>
          <button class="secondary" id="routes-reset" type="button">Discard</button>
        </div>
      </div>
    </div>
    <h2 class="group-title">Advanced</h2>
    <div class="group">
      <div class="field">
        <label for="providers">Providers JSON</label>
        <p class="hint">Edits the <strong>selected scope's raw provider layer</strong>, not the effective list. <code>{}</code> means no overrides; <code>null</code> disables a provider here.</p>
        <details class="help-fold"><summary>Details</summary><p class="group-note">One provider per entry: <code>{ "deepseek": { "base": "https://api.deepseek.com", "model": "deepseek-flash" } }</code>. The key names the provider unless <code>"provider"</code> says otherwise. Keys are stored in VS Code's keychain, never in this file. Per-model facts (<code>models</code>), paths, headers, options, retry and the <code>fallback</code> chain ride on the same entries.</p></details>
        <textarea id="providers" class="control" spellcheck="false" style="min-height:200px"></textarea>
        <div class="row">
          <button class="primary" id="providers-save" type="button" disabled>Save providers</button>
          <button class="secondary" id="providers-reset" type="button">Discard</button>
          <button class="secondary" id="providers-probe" type="button">List models</button>
        </div>
      </div>
      <div class="field">
        <label>Status</label>
        <p class="hint">What each effective provider resolves to, and what its endpoint lists. Key: <code>keychain</code> = saved for this endpoint, <code>env NAME</code> = read from <code>keyEnv</code>, <code>missing</code> = none set. Hover a row for its definition, base URL, model rules and fallback chain.</p>
        <div class="table-scroll"><table id="provider-status"></table></div>
      </div>
    </div>
  </section>

  <section data-pane="policies" hidden>
    <h1 class="page-title">Policies</h1>
    <p class="group-note">Every tool call walks these layers in order. The first layer that stops it ends the call; a call that reaches the end runs under the sandbox.</p>
    <h2 class="group-title">1 · Capability</h2>
    <div class="group">
      <div class="field">
        <label for="mode">Work mode</label>
        <p class="hint">The capability set a turn may use at all. A call outside it never reaches the later layers.</p>
        <select id="mode" class="control" data-key="mode"></select>
      </div>
    </div>
    <h2 class="group-title">2 · Network</h2>
    <div class="group">
      <div class="field">
        <label for="network">Network access policy</label>
        <p class="hint">On: network tools and network inside the shell sandbox may run. Off: both are refused; loopback stays available inside the sandbox so local test servers work.</p>
        <label class="check"><input type="checkbox" id="network" data-key="network" /></label>
      </div>
    </div>
    <h2 class="group-title">3 · User rules</h2>
    <div class="group" data-session-key="permissions">
      <div class="field">
        <label for="rules-deny">Deny</label>
        <p class="hint">Checked first and rejects the call, whatever the tool approval policy says.</p>
        <textarea id="rules-deny" class="control" data-key="deny" spellcheck="false" rows="3" placeholder="run_shell(rm:*)"></textarea>
      </div>
      <div class="field">
        <label for="rules-ask">Ask</label>
        <p class="hint">Checked second and asks you, even under an accept policy.</p>
        <textarea id="rules-ask" class="control" data-key="ask" spellcheck="false" rows="3" placeholder="run_shell(git push:*)"></textarea>
      </div>
      <div class="field">
        <label for="rules-allow">Allow</label>
        <p class="hint">Checked last and runs the call without asking. One rule per line: <code>tool</code> or <code>tool(pattern)</code> — <code>run_shell(npm run test:*)</code>, <code>read_file(./.env)</code>, <code>fetch_url(domain:example.com)</code>. “Always allow” in the approval prompt appends here. The later layers are consulted only when none of the three lists matches.</p>
        <textarea id="rules-allow" class="control" data-key="allow" spellcheck="false" rows="3" placeholder="run_shell(npm run test:*)"></textarea>
      </div>
    </div>
    <h2 class="group-title">4 · Tool approval</h2>
    <div class="group">
      <div class="field">
        <label for="approval">Tool approval policy</label>
        <p class="hint">Applied only when no user rule matched. It decides which calls run, which ask, and which are rejected.</p>
        <select id="approval" class="control" data-key="approval"></select>
      </div>
      <div class="field">
        <label for="dangerous-commands">Dangerous commands</label>
        <p class="hint">Only reached when the tool approval policy would otherwise ask about a dangerous command. <code>ask</code> confirms; <code>allow</code> runs it; <code>llm_review</code> asks a separate model first.</p>
        <details class="help-fold"><summary>Details</summary><p class="group-note">With <code>llm_review</code>, the command and a few policy facts are sent to the LLM review model (Models → Routing → Danger review; the chat's model when unset). User rules, hard denials and the sandbox are unchanged.</p></details>
        <select id="dangerous-commands" class="control" data-key="dangerousCommands"></select>
      </div>
    </div>
    <h2 class="group-title">5 · Approval response</h2>
    <div class="group">
      <div class="field">
        <label for="approval-response">Approval response policy</label>
        <p class="hint">Who answers a request the tool approval policy raised. <code>ask</code> sends it to the chat surface and denies when no surface answers; <code>never</code> denies every request outright.</p>
        <select id="approval-response" class="control" data-key="approvalResponse"></select>
      </div>
    </div>
    <h2 class="group-title">6 · Sandbox</h2>
    <div class="group">
      <div class="field">
        <label for="sandbox-mode">Sandbox mode</label>
        <p class="hint">The OS-enforced read and write range for every approved call. It is applied by the file tools and by <code>sandbox-exec</code>/<code>bwrap</code>; a call may narrow it but never widen it.</p>
        <select id="sandbox-mode" class="control" data-key="sandboxMode"></select>
      </div>
      <div class="field">
        <label for="scratch-cleanup">Scratch cleanup</label>
        <p class="hint">When old session scratch trees are swept. <code>on-open</code> sweeps once when the extension starts; <code>manual</code> leaves it to <code>/clean</code> or the button below.</p>
        <select id="scratch-cleanup" class="control" data-key="scratchCleanup"></select>
      </div>
      <div class="field">
        <label for="scratch-retain-days">Retain days</label>
        <p class="hint">A scratch tree unused for this many days is swept; <code>0</code> removes every stale tree.</p>
        <input id="scratch-retain-days" class="control" type="number" min="0" max="365" step="1" data-key="scratchRetainDays" />
      </div>
      <div class="field">
        <label>Clean now</label>
        <p class="hint">Removes every scratch tree past the retain window.</p>
        <button id="scratch-clean" class="secondary" type="button">Clean now</button>
      </div>
      <div class="field">
        <label for="filter-sensitive-env">Filter sensitive environment</label>
        <p class="hint">Strip keys, tokens and passwords from command environments.</p>
        <label class="check"><input type="checkbox" id="filter-sensitive-env" data-key="filterSensitiveEnv" /></label>
      </div>
      <div class="field">
        <label for="allow-full-access">Offer unrestricted preset</label>
        <p class="hint">When off, the No sandbox preset is hidden from the composer.</p>
        <label class="check"><input type="checkbox" id="allow-full-access" data-key="allowFullAccess" /></label>
      </div>
      <div class="field">
        <label for="budget-usd">Session cost alert</label>
        <p class="hint">US dollars. <code>0</code> means no alert.</p>
        <input id="budget-usd" class="control" type="number" min="0" step="0.01" data-key="budgetUsd" />
      </div>
      <div class="field">
        <label for="deny">Deny read paths</label>
        <p class="hint">One workspace-relative path or basename per line — file and shell tools refuse to read or write them.</p>
        <textarea id="deny" class="control" data-key="denyReadPaths" spellcheck="false" rows="3"></textarea>
      </div>
      <p class="group-note">Workspace-write and test shells share the session scratch: <code>TMPDIR</code> points at <code>&lt;scratch&gt;/tmp</code>, with <code>$COMONAD_SCRATCH</code> exposing the short private tree. Old trees are swept according to Scratch cleanup, or on demand with <code>/clean</code>. Workspace read also hides files like <code>~/.gitconfig</code> and <code>~/.npmrc</code> from git and npm. Changes on this tab apply immediately; a running turn keeps its policy, so they take effect from the next message.</p>
      <p class="group-note" id="environment-note"></p>
    </div>
  </section>

  <section data-pane="ui" hidden>
    <h1 class="page-title">UI</h1>
    <h2 class="group-title">Conversation</h2>
    <div class="group">
      <div class="field">
        <label for="display">Display</label>
        <p class="hint">How the transcript is drawn: rendered cards, token counts, or raw text.</p>
        <select id="display" class="control" data-key="displayForm"></select>
      </div>
      <div class="field">
        <label for="toolCard">Tool cards</label>
        <p class="hint">How a tool call starts out: folded to the header alone (the default), folded with a preview of its output, or open with the command and output.</p>
        <select id="toolCard" class="control" data-key="toolCard"></select>
      </div>
      <div class="field">
        <label for="auto-collapse-process">Auto-collapse thinking &amp; tool calls</label>
        <p class="hint">When a reply finishes, hide its thought blocks and tool cards behind a <strong>Show process</strong> action in the turn footer.</p>
        <label class="check"><input type="checkbox" id="auto-collapse-process" data-key="autoCollapseProcess" /></label>
      </div>
      <div class="field">
        <label for="prompt-fold-lines">Long prompt height</label>
        <p class="hint">How many lines a long prompt keeps before it folds; <strong>Show more</strong> opens the rest. The Build plan prompt inlines the plan, so this caps that message. 3–40 lines.</p>
        <input id="prompt-fold-lines" class="control" type="number" min="3" max="40" step="1" data-key="promptFoldLines" />
      </div>
    </div>
    <h2 class="group-title">Context search</h2>
    <div class="group">
      <div class="field">
        <label for="exclude-gitignored">Skip files ignored by <code>.gitignore</code> in <code>@</code> search</label>
        <p class="hint">Leave files and folders matched by the workspace's <code>.gitignore</code> out of the <code>@</code> picker and folder overview. An explicit <code>@path</code> still resolves.</p>
        <label class="check"><input type="checkbox" id="exclude-gitignored" data-key="excludeGitignoredFromReferences" /></label>
      </div>
      <div class="field">
        <label for="exclude-comonad-refs">Skip <code>.comonad</code> in <code>@</code> search</label>
        <p class="hint">Leave the workspace's <code>.comonad</code> folder — plans, scratch and Comonad's own bookkeeping — out of the <code>@</code> picker and folder overview. This wins over <code>.gitignore</code>.</p>
        <label class="check"><input type="checkbox" id="exclude-comonad-refs" data-key="excludeComonadFromReferences" /></label>
      </div>
      <div class="field">
        <label for="grep-max-hits">Search hit limit</label>
        <p class="hint">Default maximum matches returned by <code>grep_files</code>. A call may pass <code>max</code> to override this for one search. 50–5000.</p>
        <input id="grep-max-hits" class="control" type="number" min="50" max="5000" step="1" data-key="grepMaxHits" />
      </div>
    </div>
    <h2 class="group-title">Notifications</h2>
    <div class="group">
      <div class="field">
        <label for="question-notification">Question notification</label>
        <p class="hint">Show a VS Code notification when a question waits for an answer and the chat panel is closed.</p>
        <label class="check"><input type="checkbox" id="question-notification" data-key="questionNotification" /></label>
      </div>
      <div class="field">
        <label for="chat-window">Open chat in its own window</label>
        <p class="hint">When on, Open Chat uses a floating window instead of the side bar.</p>
        <label class="check"><input type="checkbox" id="chat-window" data-key="chatWindow" /></label>
      </div>
    </div>
    <h2 class="group-title">Review</h2>
    <div class="group">
      <div class="field">
        <label for="exclude-comonad">Hide <code>.comonad</code> files from review</label>
        <p class="hint">Leave files under the workspace's <code>.comonad</code> folder — plans, scratch and Comonad's own bookkeeping — out of the pending list and the Review tab, and out of Keep All / Undo All. They stay pending and come back when this is off; <strong>Review Changed File</strong> still opens one explicitly.</p>
        <label class="check"><input type="checkbox" id="exclude-comonad" data-key="excludeComonadFromReview" /></label>
      </div>
    </div>
  </section>

  <section data-pane="subagents" hidden>
    <h1 class="page-title">Subagents</h1>
    <h2 class="group-title">Default budget</h2>
    <div class="group">
      <div class="field">
        <label for="subagent-budget-mode">Budget source</label>
        <p class="hint">Inherit copies the main agent's four limits (not a shared pool); task budgets can still tighten, and a resume segment cannot be smaller than the previous one. If the main agent is unlimited (all 0), children are unlimited too.</p>
        <select id="subagent-budget-mode" class="control" data-key="subagentBudgetMode">
          <option value="inherit">Inherit from parent</option>
          <option value="custom">Custom — the budget below</option>
        </select>
      </div>
      <p class="hint" id="subagent-budget-note"></p>
      <p class="hint">Custom four-dimensional budget for a child agent. A role definition and a task plan can only tighten it. 0 means no limit.</p>
      <div class="grid budget-grid">
        <div class="field">
          <label for="subagent-budget-turns">Turns</label>
          <input id="subagent-budget-turns" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-tools">Tool calls</label>
          <input id="subagent-budget-tools" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-tokens">Tokens</label>
          <input id="subagent-budget-tokens" class="control" type="number" min="0" step="1" />
        </div>
        <div class="field">
          <label for="subagent-budget-milliseconds">Time (ms)</label>
          <input id="subagent-budget-milliseconds" class="control" type="number" min="0" step="1" />
        </div>
      </div>
    </div>
    <h2 class="group-title">Execution</h2>
    <div class="group">
      <div class="field">
        <label for="subagent-concurrency">Max concurrent subagents</label>
        <p class="hint">One global pool for workers and verifiers across all chats; extra work queues. Default 4.</p>
        <input id="subagent-concurrency" class="control" type="number" min="1" max="32" step="1" data-key="subagentConcurrency" />
      </div>
      <div class="field">
        <label for="orchestration-mode">Scheduling</label>
        <p class="hint">Auto mode follows the task graph's dependencies and starts nodes as soon as their dependencies are accepted. Model mode keeps delegation explicit.</p>
        <select id="orchestration-mode" class="control" data-key="orchestrationMode">
          <option value="model">Model delegates each batch</option>
          <option value="auto">Runtime auto-starts ready nodes</option>
        </select>
      </div>
      <div class="field">
        <label for="background-notifications">Wake for background task updates</label>
        <p class="hint">When a background task finishes or pauses and no turn is running, wake one runtime notification turn so the main agent can resume, replan or tidy up. Off keeps the update in the task inbox for the next user turn.</p>
        <label class="check"><input type="checkbox" id="background-notifications" data-key="backgroundNotifications" /></label>
      </div>
    </div>
    <h2 class="group-title">Agents</h2>
    <p class="group-note">Every subagent can use read-only tools, including the plan readers when the parent's effective capabilities include <code>ro_plan</code>. The grants below add the ability to write files and run tests; full shell and plan writes are never granted. Changes apply to the next spawn.</p>
    <p class="group-note">A delegation inherits the parent policy and can only narrow it. Its approval response is always <code>never</code>, so a call it would ask about is denied; a write-capable agent needs an inherited allow rule or <code>approval: "universal_accept"</code> on the delegation.</p>
    <div id="subagent-rows"></div>
    <details class="help-fold">
      <summary>How permissions work</summary>
      <p class="group-note">Read-only tools are always available; the plan readers (<code>list_plans</code>, <code>read_plan</code>) use <code>ro_plan</code> and appear only when the parent's effective capabilities include it. <b>Write files</b> grants the tracked write tools (<code>write_file</code>, <code>edit_text</code>, <code>edit_ranges</code>); <b>Run tests</b> grants <code>run_shell_test</code>, whose workspace is read-only and whose only writable place is the scratch directory. Full shell and plan writes (<code>write_plan</code>, <code>edit_plan</code>) are never granted to a subagent. The agent's own <code>tools</code> list still selects which tools it uses, and the parent's effective capabilities must include them too. Changes apply to the next spawn.</p>
    </details>
  </section>


  <section data-pane="prompts" hidden>
    <h1 class="page-title">Prompts</h1>
    <div class="group">
      <p class="hint" id="prompts-note"></p>
      <div id="pr-wrap">
        <div class="field">
          <label>Comonad blocks and tool definitions</label>
          <p class="hint">Comonad's blocks carry the static prefix you can edit; the dynamic content below it is generated every turn. Tools keep the definitions their plugins register — this page only orders and switches them. Pick a row to view or edit it.</p>
          <p class="hint" id="pr-chat"></p>
          <div id="pr-list"></div>
        </div>
      </div>
      <div class="row">
        <button class="primary" id="pr-save" type="button" title="Write this layout to settings">Save</button>
        <button class="secondary" id="pr-reset" type="button" title="Reset prefixes and tool switches; block order returns to the shipped order">Reset to defaults</button>
        <button class="secondary" id="pr-refresh" type="button" title="Read the prompts again">Refresh</button>
      </div>
    </div>
  </section>

  <section data-pane="inspect" hidden>
    <h1 class="page-title">Inspect</h1>
    <p class="group-note">The default graph source is JSON-only: set <code>graph</code> in the User or Workspace settings file.</p>
    <nav id="inspect-tabs" role="tablist" aria-label="Inspect">
      <button class="subtab" type="button" role="tab" data-inspect="flow" title="Tool Policy Flow — how one tool call is gated">Tool Policy Flow (TPF)</button>
      <button class="subtab" type="button" role="tab" data-inspect="plugins" title="Plugins — how the tree is wired, and what needs it">Plugins</button>
      <button class="subtab" type="button" role="tab" data-inspect="prompts" title="Prompts — the assembled message sequence sent to the model">Prompts</button>
    </nav>

    <div data-inspect-pane="flow">
      <div class="group">
        <div id="flow" class="diagram"></div>
      </div>
    </div>

    <div data-inspect-pane="plugins" hidden>
      <div class="group">
        <div class="field">
          <label>Plugins</label>
          <p class="hint">
            What the tree is wired with, plugin by plugin, and its state. Pick a plugin for its
            dependency tree: the services it <strong>needs</strong> and who provides each, what it waits
            for when nobody does, and the whole chain that goes down with it.
          </p>
          <div class="table-scroll"><table id="pg-deps"></table></div>
        </div>
        <div class="field" id="pg-detail-wrap" hidden>
          <label id="pg-detail-title">Dependency tree</label>
          <pre id="pg-detail" class="pr-view"></pre>
        </div>
      </div>
    </div>

    <div data-inspect-pane="prompts" hidden>
      <div class="group">
        <div class="field">
          <label>Prompts</label>
          <div class="inspect-prompts-pane">
            <p class="hint">
              The assembled message sequence for this chat: the composed system prompt, any compressed
              summary, the runtime snapshots each prompt travels with, and the model-visible history in
              send order. Pick a message to read its full prompt. This pane reads the request before
              automatic compaction or tool-output trimming, so a request near the window limit may be
              shortened when it is actually sent. Attachments appear as metadata only; their bytes are
              resolved when the request is sent.
            </p>
            <div id="inspect-prompts-meta" class="inspect-prompts-meta"></div>
            <div id="inspect-prompts-list" class="inspect-message-list" role="list" aria-label="Assembled messages"></div>
            <div class="row">
              <button class="secondary" id="inspect-prompts-refresh" type="button" title="Rebuild the message sequence from the current chat">Refresh</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    </section>

  <section data-pane="mcp" hidden>
    <h1 class="page-title">MCP</h1>
    <div class="group">
      <div class="field">
        <label>Servers</label>
        <p class="hint">Add a stdio command or an HTTP URL. JSON stays under Advanced.</p>
        <div id="mcp-list" class="provider-list"></div>
        <div class="row">
          <button class="secondary" id="mcp-add" type="button">Add server…</button>
        </div>
        <div id="mcp-editor" class="provider-editor" hidden>
          <div class="field">
            <label for="mcp-id">Server name</label>
            <input id="mcp-id" class="control" type="text" spellcheck="false" />
          </div>
          <div class="field">
            <label for="mcp-kind">Transport</label>
            <select id="mcp-kind" class="control">
              <option value="stdio">stdio</option>
              <option value="http">HTTP</option>
            </select>
          </div>
          <div class="field" id="mcp-stdio-fields">
            <label for="mcp-command">Command</label>
            <input id="mcp-command" class="control" type="text" spellcheck="false" />
            <label for="mcp-args">Arguments (one per line)</label>
            <textarea id="mcp-args" class="control" spellcheck="false" rows="3"></textarea>
            <label for="mcp-env">Environment (KEY=value, one per line)</label>
            <textarea id="mcp-env" class="control" spellcheck="false" rows="3"></textarea>
          </div>
          <div class="field" id="mcp-http-fields" hidden>
            <label for="mcp-url">URL</label>
            <input id="mcp-url" class="control" type="text" spellcheck="false" />
            <label for="mcp-headers">Headers (JSON)</label>
            <textarea id="mcp-headers" class="control" spellcheck="false" rows="3"></textarea>
          </div>
          <div class="row">
            <div class="field">
              <label for="mcp-capability">Capability</label>
              <input id="mcp-capability" class="control" type="text" spellcheck="false" placeholder="ro" />
            </div>
            <div class="field">
              <label for="mcp-timeout">Timeout (ms)</label>
              <input id="mcp-timeout" class="control" type="number" min="0" step="1" />
            </div>
          </div>
          <label class="check"><input type="checkbox" id="mcp-enabled" checked /> Enabled</label>
          <div class="row">
            <button class="primary" id="mcp-editor-save" type="button">Save server</button>
            <button class="secondary" id="mcp-editor-cancel" type="button">Close</button>
            <button class="secondary" id="mcp-editor-delete" type="button">Delete</button>
          </div>
        </div>
      </div>
      <details class="help-fold">
        <summary>Advanced JSON</summary>
        <div class="field">
          <label for="mcp">Servers JSON</label>
          <p class="hint">JSON object keyed by server name: { "name": { "command": "npx", "args": ["-y", "server"], "capability": "ro" } }</p>
          <textarea id="mcp" class="control" spellcheck="false" style="min-height:160px"></textarea>
          <div class="row">
            <button class="primary" id="mcp-save" type="button" disabled>Save and reload</button>
            <button class="secondary" id="mcp-reset" type="button">Discard</button>
            <button class="secondary" id="mcp-reload" type="button">Reload</button>
          </div>
        </div>
      </details>
      <div class="field">
        <label>Status</label>
        <div class="table-scroll"><table id="mcp-status"></table></div>
      </div>
    </div>
  </section>

  <section data-pane="plugins" hidden>
    <h1 class="page-title">Plugins</h1>
    <div class="group">
      <div class="field">
        <label>Plugin list</label>
        <p class="hint">
          Everything Comonad is made of, in load order. A plugin comes from the extension's own list,
          from the workspace's <span class="mono">cordis.yml</span> when it is trusted, or from yours —
          a later file overrides an earlier one. Turning a plugin off writes into the workspace's list
          when the workspace is trusted, or into yours otherwise — the same change you could make by
          hand, and the same place a plugin of your own is mounted from.
        </p>
        <div class="plugin-config">
          <div class="plugin-config-head">
            <span class="plugin-config-title">Config files</span>
            <button class="secondary" id="plugins-reload" type="button" title="Re-read the config files and apply only the rows that changed; plugins that did not change keep running">Refresh from config</button>
          </div>
          <dl class="plugin-config-rows">
            <dt>user</dt>
            <dd class="mono" id="plugins-user"></dd>
            <dt>workspace</dt>
            <dd class="mono" id="plugins-project"></dd>
          </dl>
        </div>
        <div class="row">
          <button class="secondary" id="plugins-install" type="button" title="Install — copy a plugin into your library and add its entry">Install…</button>
          <span class="hint" id="plugins-note"></span>
        </div>
        <div class="field">
          <label for="skills-index">Skill index in the system prompt</label>
          <p class="hint">Gates the skill metadata index only. <code>$name</code> mentions and the skill tool keep working with it off.</p>
          <label class="check"><input type="checkbox" id="skills-index" data-key="skills" /></label>
        </div>
        <div class="field">
          <label for="load-instructions">Project instructions</label>
          <p class="hint">Load <code>COMONAD.md</code>, <code>AGENTS.md</code> and <code>.comonad/instructions.md</code>.</p>
          <label class="check"><input type="checkbox" id="load-instructions" data-key="instructions" /></label>
        </div>
        <div class="field">
          <label for="load-memory">Agent memory</label>
          <p class="hint">Load agent-owned <code>MEMORY.md</code> into the prompt.</p>
          <label class="check"><input type="checkbox" id="load-memory" data-key="memory" /></label>
        </div>
        <div class="field">
          <label for="checkpoints-on">Checkpoints</label>
          <p class="hint">Journal every file the agent writes. Turning the checkpoints plugin off removes the journal and review commands.</p>
          <label class="check"><input type="checkbox" id="checkpoints-on" data-key="checkpoints" /></label>
        </div>
        <div class="table-scroll"><table id="plugins"></table></div>
      </div>
    </div>
  </section>

  <section data-pane="tools" hidden>
    <h1 class="page-title">Tools</h1>
    <div class="group">
      <div class="field">
        <label>Tools</label>
        <p class="hint">Every registered tool with what it needs. The work mode decides which capabilities exist; the tool approval policy and sandbox mode decide what happens to a call. Hover a row for the tool's description.</p>
        <div class="table-scroll"><table id="tools"></table></div>
      </div>
    </div>
  </section>
  </main>
<script nonce="${nonce}" src="${mermaid}"></script>
<script nonce="${nonce}" src="${script}" data-scope="${scope.defaultScope}" data-folder-open="${scope.folderOpen}" data-trusted="${scope.trusted}" data-user-file="${escapeHtml(scope.userFile)}" data-workspace-file="${escapeHtml(scope.workspaceFile)}" data-session-available="${scope.sessionAvailable ? 'true' : 'false'}" data-session-title="${escapeHtml(scope.sessionTitle ?? '')}"></script>
</body>
</html>`;
}
