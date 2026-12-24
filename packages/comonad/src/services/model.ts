// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { Service, type Context } from 'cordis';
import {
	definitionIdOf,
	HttpTransport,
	ModelError,
	ModelRuntime,
	anthropicProvider,
	anthropicMessagesProtocol,
	costFor,
	customProvider,
	deepseekProvider,
	geminiProtocol,
	glmProvider,
	googleProvider,
	kimiProvider,
	mimoProvider,
	normalizeEndpoint,
	openaiProvider,
	openaiChatProtocol,
	opencodeGoProvider,
	openrouterProvider,
	qwenProvider,
	parseModelRef,
	providerSecretKey,
	workspaceProviderSecretKey,
	type ProviderDefinition,
	type ChatOptions,
	type ChatRequest,
	type ChatResult,
	type Disposable,
	type InvocationContext,
	type KeyProvider,
	type ModelInfo,
	type ProtocolDefinition,
	type ProviderEntry,
	type ThinkingView,
	type EffortLevel,
	type UsageRecord,
} from '@comonad/model';
import { EFFORT_ORDER, resolveThinking } from '@comonad/model';
import type { SettingsScope } from '../lib/settings-file';
import type { ModelProfileWire } from '@comonad/protocol';
import { LocalModelClient, type LocalModelState, type LocalModelStatus } from './local-model-client';
import { providersOf } from './settings';

/** Model access: provider-instance resolution plus the Model Runtime that runs them. */

export interface ModelChoice {
	id: string;
	/** What the menu shows: the endpoint's display name, else the model id. */
	label: string;
	/** The endpoint's model id, kept for search and for stable dedupe. */
	modelId?: string;
	description: string;
	/** No key resolves for the instance behind this row; picking it would fail on the next turn. */
	needsKey: boolean;
	/** The definition this row's provider speaks for; '' on the Auto row. */
	definitionId: string;
	/** Display name for `definitionId`, shipped from the host so webviews carry no label map. */
	providerLabel: string;
	scope?: 'local' | 'remote';
	/** The provider's configured default model. */
	default?: boolean;
	/** The catalog family (and therefore the wire) this model runs on. */
	family?: string;
}

/** A provider not configured yet, offered as a setup row rather than a resolvable ref. */
export interface ModelSetupChoice {
	/** `__setup:<providerId>[:<model>]` — never stored; picking it opens the setup flow. */
	id: string;
	providerId: string;
	providerLabel: string;
	/** The model id, or '' for a whole-provider setup row. */
	label: string;
	description: string;
	scope?: 'local' | 'remote';
}

/** Choices of one definition, in menu order, for grouped pickers. Auto is excluded. */
export interface ModelGroup {
	definitionId: string;
	providerLabel: string;
	scope?: 'local' | 'remote';
	choices: ModelChoice[];
}

export interface LocalProviderRow {
	id: string;
	definitionId: string;
	providerLabel: string;
	base: string;
	model: string;
	/** How many models this provider lists; the row shows one (the default) plus the count. */
	models: number;
	needsKey: boolean;
	scope: 'local';
}

/** The bridge's state plus what the last catalog read learned; one object feeds both panels. */
export interface LocalModelStatusView extends LocalModelStatus {
	/** The rows below are the last known set; the host could not be asked. */
	stale: boolean;
	catalogError?: string;
	providers: number;
}

/** Why a model id cannot run, so a notice can say "disconnected" instead of "gone". */
export type ModelUnavailableReason = 'none' | 'local-disconnected' | 'local-missing' | 'local-incompatible' | 'unknown';

/** Group rows by definition, first-appearance order; the Auto row (`id === 'auto'`) is not grouped. */
export function groupModelChoices(choices: readonly ModelChoice[]): ModelGroup[] {
	const groups: ModelGroup[] = [];
	const byDefinition = new Map<string, ModelGroup>();
	for (const choice of choices) {
		if (choice.id === 'auto' || !choice.definitionId) {
			continue;
		}
		const key = `${choice.scope ?? 'remote'}:${choice.definitionId}`;
		let group = byDefinition.get(key);
		if (!group) {
			group = {
				definitionId: choice.definitionId,
				providerLabel: choice.providerLabel,
				...(choice.scope ? { scope: choice.scope } : {}),
				choices: [],
			};
			byDefinition.set(key, group);
			groups.push(group);
		}
		group.choices.push(choice);
	}
	return groups;
}

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	custom: 'Custom',
	deepseek: 'DeepSeek',
	glm: 'GLM',
	google: 'Google',
	kimi: 'Kimi',
	mimo: 'MiMo',
	openai: 'OpenAI',
	'opencode-go': 'OpenCode Go',
	openrouter: 'OpenRouter',
	qwen: 'Qwen',
};

/** The name a provider is shown under; unknown ids humanize (capitalize, `-` → space). */
export function providerLabelFor(id: string): string {
	const known = PROVIDER_LABELS[id];
	if (known) {
		return known;
	}
	if (!id) {
		return '';
	}
	const humanized = id.replace(/-/g, ' ');
	return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}

export interface ProviderKeyInfo {
	source: 'stored' | 'env' | 'none';
	envName?: string;
	stored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	env: boolean;
	preferred: 'keychain' | 'env';
	error?: string;
}

export interface CompleteCall {
	model: string;
	system: string;
	prompt: string;
	ctx: InvocationContext;
	options?: { reasoningEffort?: string; maxTokens?: number; temperature?: number };
	timeoutMs?: number;
	rejectReasoningOnly?: boolean;
	onUsage?(usage: UsageRecord): void;
}

/**
 * A completion that must answer rather than think: the first attempt asks for `none`, and the
 * retry needs a cap that still leaves room for the summary itself after the model's thoughts.
 */
export interface QuietCall extends CompleteCall {
	/** The cap the first attempt asks for: enough for the answer alone. */
	maxTokens: number;
	/** The cap the retry asks for once the first reply proves the endpoint thinks anyway. */
	thinkingMaxTokens: number;
}

declare module 'cordis' {
	interface Context {
		model: Model;
	}
}

export class Model extends Service {
	static inject = ['settings', 'host', 'log', 'localModelClient'];

	private readonly runtime: ModelRuntime;
	private readonly keyLogged = new Set<string>();
	private readonly definitionMap = new Map<string, ProviderDefinition>();
	/** Display labels seen in the last listing, keyed by `provider:model`; `describe` is sync. */
	private readonly labels = new Map<string, string>();
	/** Endpoints that answered a `none` completion with reasoning only, keyed by ref and declaration. */
	private readonly quietThinking = new Set<string>();
	private localChoices: ModelChoice[] = [];
	private localProfiles: Record<string, ModelProfileWire> = {};
	/** The last local catalog could not be refreshed; `localChoices` is the last known set. */
	private localStale = false;
	private localError: string | undefined;
	private localFailureLogged: string | undefined;
	private localState: LocalModelState | undefined;

	constructor(ctx: Context) {
		super(ctx, 'model');
		const keys: KeyProvider = {
			keyFor: async (baseURL, _providerId, origin) => {
				const user = await this.ctx.host.secret(providerSecretKey(baseURL));
				const workspace = this.ctx.host.workspace();
				if (origin === 'workspace' && workspace) {
					const scoped = await this.ctx.host.secret(workspaceProviderSecretKey(workspace, baseURL));
					if (scoped) {
						return scoped;
					}
				}
				return user || undefined;
			},
			env: (name) => this.ctx.host.env(name) || undefined,
		};
		this.runtime = new ModelRuntime({
			transport: new HttpTransport(),
			keys,
			entries: () => providersOf(this.ctx.settings.get()),
			log: (line) => this.ctx.log.message(line),
		});
		for (const protocol of [openaiChatProtocol, anthropicMessagesProtocol, geminiProtocol]) {
			this.runtime.registerProtocol(protocol);
		}
		for (const definition of [
			deepseekProvider,
			openaiProvider,
			opencodeGoProvider,
			googleProvider,
			anthropicProvider,
			glmProvider,
			kimiProvider,
			mimoProvider,
			openrouterProvider,
			qwenProvider,
			customProvider,
		]) {
			this.runtime.registerDefinition(definition);
			this.definitionMap.set(definition.id, definition);
		}
		void this.ctx.localModelClient.ensureReady()
			.then((ready) => (ready ? this.refreshLocalCatalog(false, true) : undefined))
			.catch(() => undefined);
	}

	/** The test seam: a protocol definition (often a fake) the runtime will run. */
	registerProtocol(def: ProtocolDefinition): Disposable {
		return this.runtime.registerProtocol(def);
	}

	registerDefinition(def: ProviderDefinition): Disposable {
		this.definitionMap.set(def.id, def);
		return this.runtime.registerDefinition(def);
	}

	/** Every registered provider definition, for setup rows and the setup flow. */
	definitions(): ProviderDefinition[] {
		return [...this.definitionMap.values()];
	}

	private ensureProvider(): void {
		if (!providersOf(this.ctx.settings.get()).length) {
			throw new ModelError('invalid_request', 'No provider is configured — add one in Settings → Models.');
		}
	}

	private isLocal(model: string): boolean {
		return parseModelRef(model).scope === 'local';
	}

	private effectiveModel(model: string): string {
		if (model.trim() !== 'auto') {
			return model;
		}
		return this.localChoices.find((choice) => !choice.needsKey)?.id
			?? this.localChoices[0]?.id
			?? 'auto';
	}

	/** One attempt over one provider: the conformance primitive. */
	stream(request: ChatRequest): Promise<ChatResult> {
		const model = this.effectiveModel(request.model);
		const routed = model === request.model ? request : { ...request, model };
		if (this.isLocal(model)) {
			return this.ctx.localModelClient.chat(routed);
		}
		this.ensureProvider();
		return this.runtime.stream(this.remoteRequest(routed));
	}

	/** The full pipeline: resolve → retry → fallback → usage. */
	chat(request: ChatRequest): Promise<ChatResult> {
		const model = this.effectiveModel(request.model);
		const routed = model === request.model ? request : { ...request, model };
		if (this.isLocal(model)) {
			return this.ctx.localModelClient.chat(routed);
		}
		this.ensureProvider();
		return this.runtime.chat(this.remoteRequest(routed));
	}

	/** One-shot text: a stopped or timed-out call throws instead of returning a partial. */
	complete(call: CompleteCall): Promise<string> {
		const model = this.effectiveModel(call.model);
		const routed = model === call.model ? call : { ...call, model };
		if (this.isLocal(model)) {
			return this.ctx.localModelClient.complete({
				model: routed.model,
				system: call.system,
				prompt: call.prompt,
				options: call.options,
				timeoutMs: call.timeoutMs,
				rejectReasoningOnly: call.rejectReasoningOnly,
				ctx: call.ctx,
			});
		}
		this.ensureProvider();
		return this.runtime.complete({
			model: call.model,
			system: call.system,
			prompt: call.prompt,
			ctx: call.ctx,
			options: call.options,
			timeoutMs: call.timeoutMs,
			rejectReasoningOnly: call.rejectReasoningOnly,
			onUsage: call.onUsage,
		});
	}

	private remoteRequest(request: ChatRequest): ChatRequest {
		if (!request.model.includes('/')) {
			return request;
		}
		return { ...request, model: request.model.replace(/^remote\//, '') };
	}

	/**
	 * A one-shot that must answer instead of thinking — a summary, not a reply. Some endpoints
	 * cannot turn thinking off at all (a custom gateway in front of an always-thinking model, e.g.
	 * GLM-5.3): the wire honestly sends nothing for `none`, the provider default keeps thinking on,
	 * and the whole output budget can go to reasoning. The first reasoning-only reply is the
	 * evidence; one retry at the shallowest level with room to think follows, and the endpoint is
	 * remembered so later quiet calls start there instead of paying that probe again.
	 */
	async completeQuiet(call: QuietCall): Promise<string> {
		const effective = this.effectiveModel(call.model);
		const routed = effective === call.model ? call : { ...call, model: effective };
		if (this.isLocal(effective)) {
			return this.ctx.localModelClient.completeQuiet({
				model: routed.model,
				system: call.system,
				prompt: call.prompt,
				options: call.options,
				timeoutMs: call.timeoutMs,
				maxTokens: call.maxTokens,
				thinkingMaxTokens: call.thinkingMaxTokens,
				ctx: call.ctx,
			});
		}
		this.ensureProvider();
		const { wire, model, entry } = this.preview(routed.model);
		const ref = formatModelId(entry.id, model);
		// The declaration and the endpoint are part of the key: adding `thinkingOff` or re-pointing
		// the provider later re-arms the cheap probe instead of inheriting an old verdict.
		const declared = typeof wire.options.thinkingOff === 'string' ? wire.options.thinkingOff : '';
		const key = `${ref}|${declared}|${wire.baseURL}`;
		// The retry never asks for less than the first attempt; the facts only lower the headroom.
		const ceiling = this.modelInfo(routed.model)?.maxOutput ?? call.thinkingMaxTokens;
		const escalated = Math.max(call.maxTokens, Math.min(call.thinkingMaxTokens, ceiling));
		const attempt = (effort: string, maxTokens: number): Promise<string> =>
			this.complete({
				model: routed.model,
				system: call.system,
				prompt: call.prompt,
				ctx: call.ctx,
				options: { ...call.options, reasoningEffort: effort, maxTokens },
				timeoutMs: call.timeoutMs,
				rejectReasoningOnly: true,
				onUsage: call.onUsage,
			});
		if (this.quietThinking.has(key)) {
			return attempt('low', escalated);
		}
		try {
			return await attempt('none', call.maxTokens);
		} catch (error) {
			if (!(error instanceof ModelError) || error.code !== 'empty_response') {
				throw error;
			}
			call.ctx.signal.throwIfAborted();
			this.quietThinking.add(key);
			this.ctx.log.message(
				`quiet completion (${ref}): the endpoint answered with reasoning only; retrying at "low" with ${escalated} tokens`,
			);
			return attempt('low', escalated);
		}
	}

	/**
	 * The soft-router's pick: a JSON `{"id": …}` answer, two attempts, then the first choice.
	 * Prompt formatting is host policy, so the helper lives here, not in the runtime.
	 */
	async choose(
		policyModel: string,
		request: { instruct: string; choices: { id: string; description: string }[] },
		ctx: InvocationContext,
		onUsage?: (usage: UsageRecord) => void,
	): Promise<string> {
		const ids = request.choices.map((choice) => choice.id);
		const system = [
			request.instruct,
			`Reply with JSON: {"id": "<one of: ${ids.join(', ')}>"}.`,
			...request.choices.map((choice) => `- ${choice.id}: ${choice.description}`),
		].join('\n');
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const text = await this.complete({ model: policyModel, system, prompt: 'Choose the next node.', ctx, onUsage });
				const match = text.match(/\{[\s\S]*?\}/);
				if (match) {
					const parsed = JSON.parse(match[0]) as { id?: string };
					if (parsed.id && ids.includes(parsed.id)) {
						return parsed.id;
					}
				}
			} catch (error) {
				ctx.signal.throwIfAborted();
				this.ctx.log.message(`choose failed: ${error instanceof Error ? error.message : String(error)}`);
				break;
			}
			ctx.signal.throwIfAborted();
		}
		ctx.signal.throwIfAborted();
		return ids[0]!;
	}

	/**
	 * The models to offer: every instance contributes the models its endpoint lists, so a new model
	 * shows up without touching settings. An instance whose list cannot be fetched (no key, offline)
	 * still offers the default model it declares.
	 */
	/** The definition's shipped catalog, plus the instance's declared model, for an offline menu. */
	private catalogModels(entry: ProviderEntry, includeDeclared = true): ModelInfo[] {
		const definition = this.definitionMap.get(definitionIdOf(entry));
		const models = (definition?.modelCatalog ?? []).map((model) => ({ ...model }));
		if (includeDeclared && entry.model && !models.some((model) => model.id === entry.model)) {
			models.push({ id: entry.model });
		}
		return models;
	}

	async availableModels(options: { refresh?: boolean; refreshLocal?: boolean; usableOnly?: boolean } = {}): Promise<ModelChoice[]> {
		const instances = providersOf(this.ctx.settings.get());
		const first = instances[0];
		// A definition with several entries needs the entry id on each row to tell them apart;
		// a single-entry provider shows the base alone.
		const entriesByDefinition = new Map<string, number>();
		for (const entry of instances) {
			const defId = definitionIdOf(entry);
			entriesByDefinition.set(defId, (entriesByDefinition.get(defId) ?? 0) + 1);
		}
		interface Candidate {
			choice: ModelChoice;
			position: number;
			declared: boolean;
			hasKey: boolean;
			base: string;
		}
		const candidates: Candidate[] = [];
		let position = 0;
		for (const instance of instances) {
			const ctx = this.ctxOf();
			const resolved = await this.resolveCall(instance.id, ctx);
			const hasKey = resolved.provider.keySource !== 'none';
			const where = hasKey
				? ''
				: resolved.provider.keyEnvNames.length
					? ` · no key — set ${resolved.provider.keyEnvNames.join(' or ')}`
					: ' · no key — run "Comonad: Configure Model Provider"';
			const hint = (entriesByDefinition.get(definitionIdOf(instance)) ?? 0) > 1 ? `${instance.id} · ` : '';
			let listed: ModelInfo[] = [];
			let failed = false;
			try {
				if (options.refresh) {
					this.runtime.invalidateCatalog(instance.id);
				}
				listed = await this.runtime.listModels(instance.id, ctx);
			} catch (error) {
				failed = true;
				this.ctx.log.message(`model list of ${instance.id} failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			const models: ModelInfo[] = listed.length ? listed : this.catalogModels(instance);
			for (const info of models) {
				// A model whose family this provider declares no wire for cannot run: hide it
				// instead of offering a row that fails on its first call.
				const route = this.runtime.routeOf(instance, info);
				if (!route) {
					continue;
				}
				const label = info.label?.trim() || info.id;
				const ref = formatModelId(instance.id, info.id);
				this.labels.set(ref, label);
				candidates.push({
					choice: {
						id: ref,
						label,
						modelId: info.id,
						description: `${hint}${info.id} · ${instance.base}${failed ? ' · models not listed' : ''}${where}`,
						needsKey: resolved.provider.keySource === 'none',
						definitionId: definitionIdOf(instance),
						providerLabel: providerLabelFor(definitionIdOf(instance)),
						scope: 'remote',
						default: instance.model === info.id,
						family: route.wireKey,
					},
					position: position++,
					declared: instance.model === info.id,
					hasKey: Boolean(resolved.provider.key),
					base: normalizeEndpoint(instance.base),
				});
			}
		}
		// Two endpoints on one physical base can report the same model. Show it once, bound to the
		// instance that can run it: a keyed instance beats a keyless one, and the one that declares
		// the model beats one that merely discovered it. Different bases never collapse — those are
		// genuinely different endpoints (official API vs a proxy) and each row must stay pickable.
		const byKey = new Map<string, Candidate>();
		for (const candidate of candidates) {
			const modelId = candidate.choice.modelId ?? candidate.choice.id;
			const key = `${candidate.base} ${modelId.toLowerCase()}`;
			const current = byKey.get(key);
			if (!current) {
				byKey.set(key, candidate);
				continue;
			}
			const better =
				(candidate.hasKey && !current.hasKey) ||
				(candidate.hasKey === current.hasKey && candidate.declared && !current.declared);
			if (better) {
				byKey.set(key, { ...candidate, position: current.position });
			}
		}
		const choices = [...byKey.values()]
			.sort((a, b) => a.position - b.position)
			.map((candidate) => candidate.choice);
		await this.refreshLocalCatalog(Boolean(options.refresh || options.refreshLocal));
		// Stale rows stay pickable: the model is known, the bridge is not. The status line and the
		// row description say which half failed instead of pretending the provider was deleted.
		choices.push(...(this.localStale
			? this.localChoices.map((choice) => ({
					...choice,
					description: `${choice.description} · local host disconnected`,
				}))
			: this.localChoices));
		const firstChoice = choices.find((choice) => choice.id !== 'auto');
		const autoChoice = this.localChoices.find((choice) => !choice.needsKey)
			?? this.localChoices[0]
			?? firstChoice;
		if (autoChoice) {
			const description = autoChoice.scope === 'local'
				? `${autoChoice.id} — local first, then remote`
				: `${autoChoice.id.split(':')[0]} — the first provider, model ${autoChoice.modelId ?? ''}`;
			choices.push({
				id: 'auto',
				label: 'Auto',
				description,
				needsKey: autoChoice.needsKey,
				definitionId: '',
				providerLabel: '',
				scope: autoChoice.scope,
			});
		}
		// The chat menu asks for this: a row that cannot run (no key source) is a setup task, not a
		// model to pick. Settings keeps the unfiltered list, because that is where the key is fixed.
		return options.usableOnly ? choices.filter((choice) => !choice.needsKey) : choices;
	}

	/**
	 * Providers not configured yet, as setup rows. Eligible: a registered definition with a default
	 * base, no configured entry, and not `custom` (its base comes only from the full wizard). These
	 * are never resolvable refs — picking one opens the setup flow, which stores the final id itself.
	 */
	setupChoices(): ModelSetupChoice[] {
		const configured = providersOf(this.ctx.settings.get());
		const rows: ModelSetupChoice[] = [];
		for (const def of this.definitions()) {
			if (def.id === 'custom') {
				continue;
			}
			if (configured.some((entry) => definitionIdOf(entry) === def.id)) {
				continue;
			}
			const base = def.baseURL?.trim();
			if (!base) {
				continue;
			}
			const providerLabel = providerLabelFor(def.id);
			const models = def.modelCatalog?.map((model) => model.id) ?? [];
			if (models.length) {
				for (const model of models) {
					rows.push({
						id: `__setup:${def.id}:${model}`,
						providerId: def.id,
						providerLabel,
						label: model,
						description: `Set up ${providerLabel} — ${base}`,
					});
				}
			} else {
				rows.push({
					id: `__setup:${def.id}`,
					providerId: def.id,
					providerLabel,
					label: `Set up ${providerLabel}…`,
					description: base,
				});
			}
		}
		return rows;
	}

	private async refreshLocalCatalog(refresh = false, notify = false): Promise<void> {
		const hadChoices = this.localChoices.length > 0;
		if (!this.ctx.localModelClient.active && !(await this.ctx.localModelClient.ensureReady())) {
			// A disconnect is not a deletion: keep the last known rows and let the status explain why
			// they cannot run. Only a successful catalog read may shrink the list.
			this.markLocalFailure(this.ctx.localModelClient.status().error ?? 'Comonad Local is not available');
			return;
		}
		try {
			const catalog = await this.ctx.localModelClient.catalog({ refresh });
			const statusChanged = this.noteLocalState() || this.localStale || this.localError !== undefined;
			this.localChoices = catalog.choices.map((choice) => ({
				...choice,
				id: `local/${choice.id}`,
				scope: 'local',
			}));
			this.localProfiles = Object.fromEntries(
				Object.entries(catalog.profiles).map(([ref, profile]) => [`local/${ref}`, profile]),
			);
			this.localStale = false;
			this.localError = undefined;
			this.localFailureLogged = undefined;
			if (statusChanged) {
				this.ctx.emit('model/local-status-changed');
			}
			if (notify || (!hadChoices && this.localChoices.length > 0)) {
				this.ctx.emit('model/local-catalog-changed');
			}
		} catch (error) {
			this.markLocalFailure(error instanceof Error ? error.message : String(error));
			if (hadChoices && notify) {
				this.ctx.emit('model/local-catalog-changed');
			}
		}
	}

	private markLocalFailure(message: string): void {
		const stateChanged = this.noteLocalState();
		const stale = this.localChoices.length > 0;
		const changed = stateChanged || this.localError !== message || this.localStale !== stale;
		this.localStale = stale;
		this.localError = message;
		if (!stale) {
			this.localProfiles = {};
		}
		if (this.localFailureLogged !== message) {
			this.localFailureLogged = message;
			this.ctx.log.message(`local model catalog failed: ${message}`);
		}
		if (changed) {
			this.ctx.emit('model/local-status-changed');
		}
	}

	/** Emits only when the bridge state itself moved (connecting → ready, ready → degraded, …). */
	private noteLocalState(): boolean {
		const state = this.ctx.localModelClient.status().state;
		const changed = this.localState !== state;
		this.localState = state;
		return changed;
	}

	/** The state the Models page and the chat banner render: bridge health plus catalog freshness. */
	localStatus(): LocalModelStatusView {
		return {
			...this.ctx.localModelClient.status(),
			stale: this.localStale,
			...(this.localError ? { catalogError: this.localError } : {}),
			providers: this.localProviders().length,
		};
	}

	/** Whether a model id can run now, and if not, which "not" the user should be told about. */
	unavailableReason(policyModel: string): ModelUnavailableReason {
		if (this.known(policyModel)) {
			return 'none';
		}
		const ref = parseModelRef(policyModel);
		if (ref.scope !== 'local') {
			return 'unknown';
		}
		const state = this.ctx.localModelClient.status().state;
		if (state === 'missing') {
			return 'local-missing';
		}
		if (state === 'incompatible') {
			return 'local-incompatible';
		}
		if (state !== 'ready') {
			return 'local-disconnected';
		}
		return 'unknown';
	}

	/** The Reconnect action: re-hello, then read the catalog the recovered host now owns. */
	async reconnectLocalHost(): Promise<boolean> {
		const ok = await this.ctx.localModelClient.reconnect();
		await this.refreshLocalCatalog(true, true);
		return ok;
	}

	/** Read-only local provider summary for the remote Settings page. */
	localProviders(): LocalProviderRow[] {
		const counts = new Map<string, number>();
		const chosen = new Map<string, ModelChoice>();
		for (const choice of this.localChoices) {
			const ref = parseModelRef(choice.id);
			const providerId = ref.providerId ?? choice.id;
			counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
			// The row names the provider's configured default; the first listed model is only a
			// fallback when the endpoint does not list the default or no default is marked.
			const current = chosen.get(providerId);
			if (!current || (choice.default && !current.default)) {
				chosen.set(providerId, choice);
			}
		}
		const rows: LocalProviderRow[] = [];
		for (const [providerId, choice] of chosen) {
			const profile = this.localProfiles[choice.id];
			rows.push({
				id: providerId,
				definitionId: choice.definitionId,
				providerLabel: choice.providerLabel,
				base: profile?.base ?? '',
				model: profile?.model ?? choice.modelId ?? '',
				models: counts.get(providerId) ?? 1,
				needsKey: choice.needsKey,
				scope: 'local',
			});
		}
		return rows;
	}

	/**
	 * The same read, with the failure kept: the wizard says why a list is missing instead of silently
	 * offering the one model the instance declares.
	 */
	async probeModels(providerId: string): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		const entry = this.provider(providerId);
		try {
			const live = await this.runtime.listModels(providerId, this.ctxOf());
			const models = live.length ? live : entry ? this.catalogModels(entry) : [];
			return { ids: models.map((model) => model.id), models };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const models = entry ? this.catalogModels(entry) : [];
			return { ids: models.map((model) => model.id), models, error: message };
		}
	}

	/** The wizard's probe of an endpoint before its instance is saved. `key` is used once, never stored. */
	async probeProvider(instance: ProviderEntry, key?: string): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		try {
			const live = await this.runtime.listModelsOf(instance, this.ctxOf(), key || undefined);
			const models = live.length ? live : this.catalogModels(instance, false);
			return { ids: models.map((model) => model.id), models };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const models = this.catalogModels(instance, false);
			return { ids: models.map((model) => model.id), models, error: message };
		}
	}

	/** The user-level key for an endpoint, or ''. */
	private async userSecretFor(base: string): Promise<string> {
		return (await this.ctx.host.secret(providerSecretKey(base))) ?? '';
	}

	/** The current workspace's key for an endpoint, or ''. */
	private async workspaceSecretFor(base: string): Promise<string> {
		const workspace = this.ctx.host.workspace();
		return workspace ? ((await this.ctx.host.secret(workspaceProviderSecretKey(workspace, base))) ?? '') : '';
	}

	/** The effective stored key for an endpoint in a scope; workspace falls back to user. */
	async storedKeyFor(base: string, scope: SettingsScope = 'user'): Promise<string> {
		const user = await this.userSecretFor(base);
		if (scope !== 'workspace') {
			return user;
		}
		return (await this.workspaceSecretFor(base)) || user;
	}

	/**
	 * Store a key for an endpoint in a scope. In bridge mode the local extension owns the
	 * SecretStorage and prompts locally; the `key` argument is deliberately ignored so a
	 * remote extension cannot accidentally persist a secret remotely.
	 */
	async setSecret(providerId: string, key: string, base?: string, scope: SettingsScope = 'user'): Promise<void> {
		const entry = this.provider(providerId);
		const endpoint = base ?? entry?.base;
		const workspaceId = scope === 'workspace' && this.ctx.host.workspace()
			? workspaceProviderSecretKey(this.ctx.host.workspace(), endpoint)
			: '';
		const id = workspaceId || providerSecretKey(endpoint);
		if (key) {
			await this.ctx.host.setSecret(id, key);
		} else {
			await this.ctx.host.deleteSecret(id);
		}
		this.runtime.invalidateCatalog();
		this.keyLogged.clear();
		this.ctx.emit('llm/keys-changed');
	}

	/** Forget the key in a scope, then report the source that remains (workspace → user). */
	async forgetSecret(providerId: string, scope: SettingsScope): Promise<void> {
		await this.setSecret(providerId, '', undefined, scope);
	}

	/** The key of an instance and where it came from, for the menu and the once-per-instance log. */
	async resolveKey(policyModel: string): Promise<string> {
		const resolved = await this.resolveCallFor(policyModel);
		this.noteKey(resolved.provider.providerId, resolved.provider.keySource, resolved.provider.key);
		return resolved.provider.key ?? '';
	}

	/** Whether the model the policy names has a key; the UI asks before switching to a dead row. */
	async keyReady(policyModel: string): Promise<boolean> {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localChoices.some((choice) => choice.id === effective && !choice.needsKey);
		}
		try {
			const entry = this.providerFor(effective);
			if (!entry) {
				return false;
			}
			return (await this.keyInfo(entry.id)).source !== 'none';
		} catch {
			return false;
		}
	}

	/**
	 * Where an instance's key comes from — and what it could come from. `source` is the effective
	 * one (what a turn will use, honoring the endpoint's `keySource` preference); `stored`/`env`
	 * say which sources are available so the UI can offer the choice when both are.
	 */
	async keyInfo(providerId: string): Promise<ProviderKeyInfo> {
		const entry = this.provider(providerId);
		if (!entry) {
			return { source: 'none', stored: false, storedScope: 'none', env: false, preferred: 'keychain' };
		}
		let error: string | undefined;
		const resolved = await this.resolveCall(providerId).catch((reason: unknown) => {
			error = reason instanceof Error ? reason.message : String(reason);
			return undefined;
		});
		const workspaceStored = entry.origin === 'workspace'
			? Boolean((await this.workspaceSecretFor(entry.base)).trim())
			: false;
		const userStored = Boolean((await this.userSecretFor(entry.base)).trim());
		const envName = resolved?.provider.keyEnvNames.find((name) => this.ctx.host.env(name)?.trim());
		return {
			source: resolved?.provider.keySource ?? 'none',
			envName,
			stored: workspaceStored || userStored,
			storedScope: workspaceStored ? 'workspace' : userStored ? 'user' : 'none',
			env: Boolean(envName),
			preferred: entry.keySource === 'env' ? 'env' : 'keychain',
			error,
		};
	}

	provider(id: string): ProviderEntry | undefined {
		return providersOf(this.ctx.settings.get()).find((entry) => entry.id === id);
	}

	/** Whether a model id names a configured instance; `auto` needs at least one provider. */
	known(policyModel: string): boolean {
		const wanted = policyModel.trim();
		if (!wanted || wanted === 'auto') {
			return providersOf(this.ctx.settings.get()).length > 0 || this.localChoices.length > 0;
		}
		const ref = parseModelRef(wanted);
		if (ref.scope === 'local') {
			return this.localChoices.some((choice) => choice.id === wanted || choice.id.startsWith(`local/${ref.providerId}:`));
		}
		return Boolean(this.provider(ref.providerId ?? ''));
	}

	/** The concrete model a chat's model id resolves to; the tokenizer keys off this. */
	modelName(policyModel: string): string {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localProfiles[effective]?.model ?? ref.model ?? '';
		}
		try {
			return this.preview(effective).model;
		} catch {
			return '';
		}
	}

	/** The merged facts (window, prices, thinking) behind a chat's model id. */
	modelInfo(policyModel: string): ModelInfo | undefined {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localProfiles[effective]?.info;
		}
		try {
			const { model, entry } = this.preview(effective);
			// One merge, in the runtime: entry override > endpoint catalog > curated table.
			return this.runtime.modelInfo(entry, model);
		} catch {
			return undefined;
		}
	}

	/**
	 * The instance a chat's model id resolves to, falling back to the first the way a turn does for
	 * an id whose instance is gone. Reads settings only: a panel drawing its state must not need a
	 * key to exist yet.
	 */
	providerFor(policyModel: string): ProviderEntry | undefined {
		const wanted = policyModel.trim();
		if (wanted && wanted !== 'auto') {
			const named = this.provider(parseModelRef(wanted).providerId ?? '');
			if (named) {
				return named;
			}
		}
		return providersOf(this.ctx.settings.get())[0];
	}

	providerIdFor(policyModel: string): string {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return ref.providerId ?? '';
		}
		return this.providerFor(effective)?.id ?? '';
	}

	route(kind: 'compaction' | 'softRoute' | 'hook' | 'dangerReview'): string | undefined {
		return this.ctx.settings.get().modelRoutes[kind];
	}

	/** The reply-share sampler a request runs with, from the merged options. */
	maxTokensFor(policyModel: string): number | undefined {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			return this.localProfiles[effective]?.maxTokens;
		}
		try {
			const value = this.preview(effective).wire.options.maxTokens;
			return typeof value === 'number' ? value : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * What a pick becomes for this model: the level actually sent, whether a summary was asked
	 * for, and the ladder the menu may offer. One resolver, one answer — the menu, the pill and
	 * the request all read from here.
	 */
	thinkingFor(policyModel: string, pick: string): ThinkingView {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			// A local profile carries the ladder its host declared; without one, the shared ranking.
			const profile = this.localProfiles[effective];
			const ladder = profile?.thinking?.efforts?.length ? [...profile.thinking.efforts] : [...EFFORT_ORDER];
			const encoding = {
				efforts: ladder,
				canDisable: profile?.thinking?.canDisable ?? false,
				canDisplay: profile?.thinking?.canDisplay ?? false,
			};
			return {
				// A local host takes the pick as given; `toggle` keeps Off honest instead of clamping it.
				...resolveThinking({ pick, model: { supported: true, efforts: ladder, toggle: true }, encoding }),
				efforts: ladder,
				canDisable: encoding.canDisable,
				canDisplay: encoding.canDisplay,
				...(profile?.thinking?.defaultEffort ? { defaultEffort: profile.thinking.defaultEffort } : {}),
			};
		}
		try {
			return this.runtime.thinkingFor(this.refFor(effective), pick);
		} catch {
			// An unreachable provider has no ladder to offer; the pick still reads back as chosen.
			return { mode: 'provider', display: false, efforts: [], canDisable: false, canDisplay: false };
		}
	}

	/** What one completion cost, or null when the model has no price — the UI shows "—". */
	costFor(policyModel: string, usage: UsageRecord): number | null {
		return costFor(usage, this.modelInfo(policyModel)?.pricing);
	}

	/** What to call a selection: the endpoint's display name when we have seen it, else its id. */
	describe(policyModel: string): string {
		const effective = this.effectiveModel(policyModel);
		const ref = parseModelRef(effective);
		if (ref.scope === 'local') {
			const profile = this.localProfiles[effective];
			const choice = this.localChoices.find((row) => row.id === effective);
			return `Local · ${choice?.label ?? profile?.model ?? ref.providerId ?? effective}`;
		}
		try {
			const { model, entry } = this.preview(effective);
			if (!model) {
				return 'no model — add a provider';
			}
			return this.labels.get(formatModelId(entry.id, model)) ?? this.runtime.modelInfo(entry, model)?.label ?? model;
		} catch {
			const wanted = policyModel.trim();
			if (!wanted || wanted === 'auto') {
				return 'no model — add a provider';
			}
			return `missing provider: ${parseModelRef(wanted).providerId ?? wanted}`;
		}
	}

	/**
	 * A local provider edit arrived from the other extension host: re-read only the local catalog,
	 * forced past the local host's model-list cache. Remote endpoints keep their caches.
	 */
	invalidateLocalCatalog(): void {
		void this.refreshLocalCatalog(true, true);
	}

	invalidateCatalog(providerId?: string): void {
		this.runtime.invalidateCatalog(providerId);
		// Local rows survive an invalidation; the refresh below either replaces them or marks them
		// stale. Clearing here is what used to turn a transient bridge failure into "no providers".
		this.ctx.emit('model/catalog-changed');
		void this.refreshLocalCatalog(true, true);
	}

	private preview(policyModel: string) {
		return this.runtime.previewCall(this.refFor(policyModel));
	}

	private async resolveCall(providerId: string, ctx?: InvocationContext) {
		return this.runtime.resolveCall({ providerId }, ctx);
	}

	private async resolveCallFor(policyModel: string) {
		return this.runtime.resolveCall(this.refFor(policyModel));
	}

	private refFor(policyModel: string) {
		const wanted = policyModel.trim();
		if (!wanted || wanted === 'auto') {
			return {};
		}
		// A missing provider is surfaced by the runtime; never substitute another one.
		return parseModelRef(wanted);
	}

	private ctxOf(): InvocationContext {
		return {
			conversationId: 'model-menu',
			turnId: 'model-menu:0',
			requestId: `menu-${Date.now().toString(36)}`,
			signal: AbortSignal.timeout(8_000),
		};
	}

	/** One line per instance saying where its key came from, and a fingerprint to tell keys apart. */
	private noteKey(providerId: string, source: string, key?: string): void {
		if (this.keyLogged.has(providerId)) {
			return;
		}
		this.keyLogged.add(providerId);
		const fingerprint = key ? ` sha256:${createHash('sha256').update(key).digest('hex').slice(0, 10)}` : '';
		this.ctx.log.message(`key ${providerId}: ${source}${fingerprint}`);
	}
}

/** `instance` or `instance:model`, the form `comonad.model` and the menu use. */
export function formatModelId(providerId: string, model?: string): string {
	return model ? `${providerId}:${model}` : providerId;
}

export const modelPlugin = Model;
