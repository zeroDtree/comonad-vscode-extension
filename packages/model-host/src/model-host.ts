// SPDX-License-Identifier: AGPL-3.0-only
import {
	HttpTransport,
	ModelError,
	ModelRuntime,
	costFor,
	definitionIdOf,
	parseModelRef,
	type ChatOptions,
	type ChatRequest,
	type ChatResult,
	type InvocationContext,
	type KeyProvider,
	type ModelInfo,
	type ProviderDefinition,
	type ProviderEntry,
	type ProtocolDefinition,
	type Transport,
	type UsageRecord,
} from '@comonad/model';
import type {
	ModelCatalogResult,
	ModelChoiceWire,
	ModelProfileWire,
	ModelSetupChoiceWire,
} from '@comonad/protocol';
import { MODEL_DEFINITIONS, MODEL_PROTOCOLS, providerLabel } from './definitions';

/** The ladder a menu may offer for one model, with the endpoint's own default when it names one. */
function thinkingWire(view: {
	efforts: readonly string[];
	canDisable: boolean;
	canDisplay: boolean;
	defaultEffort?: string;
}): { efforts: string[]; canDisable: boolean; canDisplay: boolean; defaultEffort?: string } {
	return {
		efforts: [...view.efforts],
		canDisable: view.canDisable,
		canDisplay: view.canDisplay,
		...(view.defaultEffort ? { defaultEffort: view.defaultEffort } : {}),
	};
}

export interface ModelHostOptions {
	definitions?: ProviderDefinition[];
	protocols?: ProtocolDefinition[];
	entries(): ProviderEntry[];
	keys: KeyProvider;
	transport?: Transport;
	log?(line: string): void;
}

export interface CompleteCall {
	model: string;
	system: string;
	prompt: string;
	ctx: InvocationContext;
	options?: ChatOptions;
	timeoutMs?: number;
	rejectReasoningOnly?: boolean;
	onUsage?(usage: UsageRecord): void;
}

export interface QuietCall extends CompleteCall {
	maxTokens: number;
	thinkingMaxTokens: number;
}

const DEFAULT_CONTEXT: InvocationContext = {
	conversationId: 'model-host',
	turnId: 'model-host:0',
	requestId: 'model-host',
	signal: AbortSignal.timeout(8_000),
};

/**
 * The portable half of the old Model service. Both the remote extension and
 * comonad-local instantiate this with their own settings, keys and transport.
 * It never reads VS Code state or SecretStorage.
 */
export class ModelHost {
	private readonly runtime: ModelRuntime;
	private readonly definitions = new Map<string, ProviderDefinition>();
	private readonly labels = new Map<string, string>();
	private readonly quietThinking = new Set<string>();

	constructor(private readonly options: ModelHostOptions) {
		const definitions = options.definitions ?? MODEL_DEFINITIONS;
		const protocols = options.protocols ?? MODEL_PROTOCOLS;
		for (const definition of definitions) {
			this.definitions.set(definition.id, definition);
		}
		this.runtime = new ModelRuntime({
			transport: options.transport ?? new HttpTransport(),
			keys: options.keys,
			entries: options.entries,
			log: (line) => this.options.log?.(line),
		});
		for (const protocol of protocols) {
			this.runtime.registerProtocol(protocol);
		}
		for (const definition of definitions) {
			this.runtime.registerDefinition(definition);
		}
	}

	private ensureProvider(): void {
		if (!this.options.entries().length) {
			throw new ModelError('invalid_request', 'No provider is configured — open Comonad Local model settings.');
		}
	}

	async catalog(options: { refresh?: boolean } = {}): Promise<ModelCatalogResult> {
		const choices = await this.availableModels(options);
		const profiles = this.profiles();
		for (const choice of choices) {
			try {
				const preview = this.preview(choice.id);
				const info = preview.wire.models.get(preview.model);
				profiles[choice.id] = {
					providerId: preview.entry.id,
					providerLabel: providerLabel(definitionIdOf(preview.entry)),
					base: preview.entry.base,
					model: preview.model,
					...(info ? { info } : {}),
					...(typeof preview.wire.options.maxTokens === 'number' ? { maxTokens: preview.wire.options.maxTokens } : {}),
					thinking: thinkingWire(this.runtime.thinkingFor({ providerId: preview.entry.id, model: preview.model }, 'auto')),
					needsKey: choice.needsKey,
				};
			} catch {
				// A row whose provider cannot preview still remains visible with its basic fields.
			}
		}
		return {
			choices,
			setup: this.setupChoices(),
			profiles,
		};
	}

	async availableModels(options: { refresh?: boolean } = {}): Promise<ModelChoiceWire[]> {
		this.ensureProvider();
		const entries = this.options.entries();
		const first = entries[0];
		if (!first) {
			return [];
		}
		const counts = new Map<string, number>();
		for (const entry of entries) {
			const key = definitionIdOf(entry);
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const choices: ModelChoiceWire[] = [];
		let position = 0;
		for (const entry of entries) {
			const ctx = this.ctxOf(`menu-${position++}`);
			let resolved;
			try {
				resolved = await this.runtime.resolveCall({ providerId: entry.id }, ctx);
			} catch {
				continue;
			}
			const hasKey = resolved.provider.keySource !== 'none';
			const where = hasKey ? '' : ' · no key';
			const hint = (counts.get(definitionIdOf(entry)) ?? 0) > 1 ? `${entry.id} · ` : '';
			let listed: ModelInfo[] = [];
			let failed = false;
			try {
				if (options.refresh) {
					this.runtime.invalidateCatalog(entry.id);
				}
				listed = await this.runtime.listModels(entry.id, ctx);
			} catch {
				failed = true;
			}
			const models = listed.length ? listed : this.catalogModels(entry);
			for (const info of models) {
				// A model whose family this provider does not speak is not offered: sending it
				// would hit a wire that cannot serve it.
				const route = this.runtime.routeOf(entry, info);
				if (!route) {
					continue;
				}
				const label = info.label?.trim() || info.id;
				const ref = `${entry.id}:${info.id}`;
				this.labels.set(ref, label);
				choices.push({
					id: ref,
					label,
					modelId: info.id,
					description: `${hint}${info.id} · ${entry.base}${failed ? ' · models not listed' : ''}${where}`,
					needsKey: !hasKey,
					definitionId: definitionIdOf(entry),
					providerLabel: providerLabel(definitionIdOf(entry)),
					default: entry.model === info.id,
					family: route.wireKey,
				});
			}
		}
		return choices;
	}

	setupChoices(): ModelSetupChoiceWire[] {
		const configured = this.options.entries();
		const rows: ModelSetupChoiceWire[] = [];
		for (const definition of this.definitions.values()) {
			if (definition.id === 'custom') {
				continue;
			}
			if (configured.some((entry) => definitionIdOf(entry) === definition.id)) {
				continue;
			}
			const base = definition.baseURL?.trim();
			if (!base) {
				continue;
			}
			const label = providerLabel(definition.id);
			const models = definition.modelCatalog?.map((model) => model.id) ?? [];
			if (models.length) {
				for (const model of models) {
					rows.push({
						id: `__setup:${definition.id}:${model}`,
						providerId: definition.id,
						providerLabel: label,
						label: model,
						description: `Set up ${label} — ${base}`,
					});
				}
			} else {
				rows.push({
					id: `__setup:${definition.id}`,
					providerId: definition.id,
					providerLabel: label,
					label: `Set up ${label}…`,
					description: base,
				});
			}
		}
		return rows;
	}

	profiles(): Record<string, ModelProfileWire> {
		const profiles: Record<string, ModelProfileWire> = {};
		for (const entry of this.options.entries()) {
			let preview;
			try {
				preview = this.runtime.previewCall({ providerId: entry.id });
			} catch {
				continue;
			}
			const info = this.runtime.modelInfo(entry, preview.model) ?? preview.wire.models.get(preview.model);
			const profile: ModelProfileWire = {
				providerId: entry.id,
				providerLabel: providerLabel(definitionIdOf(entry)),
				base: entry.base,
				model: preview.model,
				...(info ? { info } : {}),
				...(typeof preview.wire.options.maxTokens === 'number' ? { maxTokens: preview.wire.options.maxTokens } : {}),
				thinking: thinkingWire(this.runtime.thinkingFor({ providerId: entry.id, model: preview.model }, 'auto')),
				needsKey: false,
				family: preview.wireKey,
			};
			profiles[`${entry.id}:${preview.model}`] = profile;
		}
		return profiles;
	}

	chat(request: ChatRequest): Promise<ChatResult> {
		this.ensureProvider();
		return this.runtime.chat(request);
	}

	complete(call: CompleteCall): Promise<string> {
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

	async completeQuiet(call: QuietCall): Promise<string> {
		this.ensureProvider();
		const { wire, model, entry } = this.preview(call.model);
		const ref = `${entry.id}:${model}`;
		const declared = typeof wire.options.thinkingOff === 'string' ? wire.options.thinkingOff : '';
		const key = `${ref}|${declared}|${wire.baseURL}`;
		const ceiling = this.modelInfo(call.model)?.maxOutput ?? call.thinkingMaxTokens;
		const escalated = Math.max(call.maxTokens, Math.min(call.thinkingMaxTokens, ceiling));
		const attempt = (effort: string, maxTokens: number): Promise<string> =>
			this.complete({
				model: call.model,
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
			this.options.log?.(`quiet completion (${ref}): reasoning only; retrying at low with ${escalated} tokens`);
			return attempt('low', escalated);
		}
	}

	async choose(
		model: string,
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
				const text = await this.complete({ model, system, prompt: 'Choose the next node.', ctx, onUsage });
				const match = text.match(/\{[\s\S]*?\}/);
				if (match) {
					const parsed = JSON.parse(match[0]) as { id?: string };
					if (parsed.id && ids.includes(parsed.id)) {
						return parsed.id;
					}
				}
			} catch (error) {
				ctx.signal.throwIfAborted();
				this.options.log?.(`choose failed: ${error instanceof Error ? error.message : String(error)}`);
				break;
			}
			ctx.signal.throwIfAborted();
		}
		ctx.signal.throwIfAborted();
		return ids[0]!;
	}

	async probe(providerId: string): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		const entry = this.options.entries().find((row) => row.id === providerId);
		if (!entry) {
			return { ids: [], models: [], error: `unknown provider "${providerId}"` };
		}
		return this.probeEntry(entry);
	}

	async probeEntry(entry: ProviderEntry): Promise<{ ids: string[]; models: ModelInfo[]; error?: string }> {
		try {
			const models = await this.runtime.listModelsOf(entry, this.ctxOf(`probe-${entry.id}`));
			return { ids: models.map((model) => model.id), models };
		} catch (error) {
			return {
				ids: [],
				models: this.catalogModels(entry),
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	modelInfo(ref: string): ModelInfo | undefined {
		try {
			const preview = this.preview(ref);
			// One merge, in the runtime: entry override > endpoint catalog > curated table.
			return this.runtime.modelInfo(preview.entry, preview.model);
		} catch {
			return undefined;
		}
	}

	effortFor(ref: string, effort: string): string {
		try {
			const view = this.runtime.thinkingFor(parseModelRef(ref), effort);
			return view.mode === 'level' ? view.level ?? effort : effort;
		} catch {
			return effort;
		}
	}

	costFor(ref: string, usage: UsageRecord): number | null {
		return costFor(usage, this.modelInfo(ref)?.pricing);
	}

	describe(ref: string): string {
		try {
			const preview = this.preview(ref);
			return this.labels.get(`${preview.entry.id}:${preview.model}`) ?? this.modelInfo(ref)?.label ?? preview.model;
		} catch {
			return ref;
		}
	}

	invalidateCatalog(providerId?: string): void {
		this.runtime.invalidateCatalog(providerId);
	}

	private preview(ref: string) {
		return this.runtime.previewCall(parseModelRef(ref));
	}

	private catalogModels(entry: ProviderEntry, includeDeclared = true): ModelInfo[] {
		const definition = this.definitions.get(definitionIdOf(entry));
		const models = (definition?.modelCatalog ?? []).map((model) => ({ ...model }));
		if (includeDeclared && entry.model && !models.some((model) => model.id === entry.model)) {
			models.push({ id: entry.model });
		}
		return models;
	}

	private ctxOf(requestId: string): InvocationContext {
		return {
			...DEFAULT_CONTEXT,
			requestId,
			signal: AbortSignal.timeout(8_000),
		};
	}
}


