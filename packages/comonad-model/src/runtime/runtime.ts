// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Model Runtime: resolve · stream · retry · fallback · usage · cost.
 *
 * `stream` is one attempt over one resolved provider — the conformance primitive.
 * `chat` is the pipeline around it: resolve, retry with the pre-stream guard, walk the
 * fallback chain while nothing has been shown, and report every hop as a `notice` on
 * the event stream. Semantic retries that rewrite the transcript stay with the host.
 */
import { assertApiVersion } from '../api-version';
import { ModelError } from '../errors';
import { mergeWire, wireKeyFor, wireOf } from '../config/merge';
import { factDivergence, mergeFacts } from '../config/facts';
import { resolveThinking, thinkingLadder, type ResolvedThinking, type ThinkingView } from '../config/thinking';
import { definitionIdOf } from '../config/schema';
import { resolveProvider } from '../config/resolve';
import type {
	ProviderDefinition,
	KeyProvider,
	OptionValues,
	ProtocolDefinition,
	ProtocolImpl,
	ProviderEntry,
	ResolvedProvider,
	ResolvedWire,
} from '../config/schema';
import type { Transport } from '../transport/transport';
import type {
	AttemptRecord,
	ChatOptions,
	ChatRequest,
	ChatResult,
	InvocationContext,
	ModelInfo,
	ProviderStreamEvent,
	RuntimeStreamEvent,
	ThinkingCapability,
	UsageRecord,
} from '../types';
import { ModelCatalog } from './catalog';
import { fallbackChain } from './fallback';
import { planRetry, sleep } from './retry';

export type ModelScope = 'local' | 'remote';

/** `auto` picks the first provider; `[scope/]id[:model]` names one. */
export interface ModelRef {
	/** Absent on legacy/unqualified refs; the host defaults those to remote. */
	scope?: ModelScope;
	providerId?: string;
	model?: string;
}

export function parseModelRef(ref: string): ModelRef {
	let trimmed = ref.trim();
	let scope: ModelScope | undefined;
	const slash = trimmed.indexOf('/');
	if (slash > 0) {
		const candidate = trimmed.slice(0, slash);
		if (candidate === 'local' || candidate === 'remote') {
			scope = candidate;
			trimmed = trimmed.slice(slash + 1);
		}
	}
	if (!trimmed || trimmed === 'auto') {
		return scope ? { scope } : {};
	}
	const colon = trimmed.indexOf(':');
	if (colon === -1) {
		return { ...(scope ? { scope } : {}), providerId: trimmed };
	}
	return { ...(scope ? { scope } : {}), providerId: trimmed.slice(0, colon), model: trimmed.slice(colon + 1) || undefined };
}

/** Format the public scoped form; remote refs keep their historical unscoped spelling. */
export function formatModelRef(scope: ModelScope | undefined, providerId: string, model?: string): string {
	const id = model ? `${providerId}:${model}` : providerId;
	return scope === 'local' ? `local/${id}` : id;
}

export interface ModelRuntimeDeps {
	transport: Transport;
	keys: KeyProvider;
	/** The configured providers, in menu order; the first one is `auto`. */
	entries: () => ProviderEntry[];
	catalogTtlMs?: number;
	/** One line per resolved call (`wire=… protocol=…`); never contains key material. */
	log?(line: string): void;
}

export interface ResolvedCall {
	provider: ResolvedProvider;
	impl: ProtocolImpl;
	model: string;
	/** The model's declared thinking, when the catalog names one. */
	thinking?: ThinkingCapability;
}

export interface CompleteRequest {
	model: string;
	system: string;
	prompt: string;
	ctx: InvocationContext;
	options?: ChatOptions;
	/** The call gets this long before its own signal fires; absent waits on the context alone. */
	timeoutMs?: number;
	/** Throw instead of returning '' when the model spent the reply reasoning and emitted no text. */
	rejectReasoningOnly?: boolean;
	onUsage?(usage: UsageRecord): void;
}

export interface Disposable {
	dispose(): void;
}

/** A route without credentials: what the menus need to decide whether a model is runnable. */
export interface ModelRoute {
	wireKey: string;
	protocolId: string;
}

export class ModelRuntime {
	private readonly protocols = new Map<string, ProtocolDefinition>();
	private readonly definitions = new Map<string, ProviderDefinition>();
	private readonly catalog: ModelCatalog;

	constructor(private readonly deps: ModelRuntimeDeps) {
		this.catalog = new ModelCatalog(deps.catalogTtlMs);
	}

	/** Registers a wire protocol. The definition's apiVersion is checked against this build. */
	registerProtocol(def: ProtocolDefinition): Disposable {
		assertApiVersion(def.apiVersion, `protocol "${def.id}"`);
		this.protocols.set(def.id, def);
		return { dispose: () => this.protocols.delete(def.id) };
	}

	/** Registers a provider definition. The definition's apiVersion is checked against this build. */
	registerDefinition(def: ProviderDefinition): Disposable {
		assertApiVersion(def.apiVersion, `provider "${def.id}"`);
		if (!def.wires || typeof def.wires !== 'object' || !def.defaultWire) {
			throw new ModelError(
				'invalid_request',
				`provider "${def.id}" uses the retired protocol/defaults shape; declare "baseURL" and "wires" instead`,
			);
		}
		if (!def.wires[def.defaultWire]) {
			throw new ModelError('invalid_request', `provider "${def.id}" names no default wire "${def.defaultWire}"`);
		}
		this.definitions.set(def.id, def);
		return { dispose: () => this.definitions.delete(def.id) };
	}

	/** One attempt over one provider: the conformance primitive and the retry engine's body. */
	async stream(request: ChatRequest): Promise<ChatResult> {
		const call = await this.resolveCall(parseModelRef(request.model), request.ctx);
		const result = await this.attemptOne(call, request);
		return {
			...result,
			attempts: [{ requestId: request.ctx.requestId, providerId: call.provider.providerId, ok: true }],
		};
	}

	/** The full pipeline: resolve → retry → fallback → usage, notices on the event stream. */
	async chat(request: ChatRequest): Promise<ChatResult> {
		const parsed = parseModelRef(request.model);
		const start = await this.resolveCall(parsed, request.ctx);
		const attempts: AttemptRecord[] = [];
		let visible = 0;
		const counting: ChatRequest = {
			...request,
			onEvent: (event: RuntimeStreamEvent) => {
				if (event.type === 'text' || event.type === 'reasoning' || event.type === 'tool-call') {
					visible += 1;
				}
				request.onEvent?.(event);
			},
		};
		const chain = fallbackChain(start.provider.providerId, start.provider.fallback);
		let lastError: unknown;
		let hop: ResolvedCall;
		for (const [index, providerId] of chain.entries()) {
			try {
				hop = index === 0 ? start : await this.resolveCall({ providerId, model: parsed.model }, request.ctx);
			} catch (error) {
				lastError = error;
				continue;
			}
			if (index > 0) {
				request.onEvent?.({
					type: 'notice',
					kind: 'fallback',
					message: `falling back to provider "${providerId}"`,
				});
			}
			for (let attempt = 1; ; attempt += 1) {
				try {
					const result = await this.attemptOne(hop, counting);
					attempts.push({ requestId: request.ctx.requestId, providerId, ok: true });
					return { ...result, attempts };
				} catch (error) {
					attempts.push({ requestId: request.ctx.requestId, providerId, ok: false });
					lastError = error;
					const plan = planRetry(error, attempt, hop.provider.retry, visible > 0);
					if (!plan.retry) {
						// Once the stream showed output nothing is safe to retry or fall back to:
						// the consumer would see the answer twice.
						if (visible > 0) {
							throw error;
						}
						break;
					}
					request.onEvent?.({
						type: 'notice',
						kind: 'retry',
						message: `retrying ${providerId}: ${plan.reason}`,
						attempt,
					});
					await sleep(plan.delayMs ?? 0, request.ctx.signal);
				}
			}
		}
		throw lastError ?? new ModelError('invalid_request', `no provider for "${request.model}"`);
	}

	/** One-shot text: a stopped or timed-out call throws rather than returning a partial. */
	async complete(request: CompleteRequest): Promise<string> {
		const timeout = request.timeoutMs === undefined ? undefined : AbortSignal.timeout(request.timeoutMs);
		const signal = timeout ? AbortSignal.any([request.ctx.signal, timeout]) : request.ctx.signal;
		const ctx: InvocationContext = { ...request.ctx, signal };
		const result = await this.chat({
			model: request.model,
			messages: [
				{ role: 'system', content: request.system },
				{ role: 'user', content: request.prompt },
			],
			tools: [],
			ctx,
			options: request.options,
		});
		if (signal.aborted) {
			// The caller's signal means "stopped"; the deadline means "timed out". The two are
			// different errors everywhere above this line, so they stay different here.
			if (request.ctx.signal.aborted) {
				throw request.ctx.signal.reason ?? new ModelError('aborted', 'the request was stopped');
			}
			throw new ModelError('timeout', `the model call exceeded ${request.timeoutMs}ms`, { phase: 'progress' });
		}
		if (result.usage) {
			request.onUsage?.(result.usage);
		}
		const text = result.message.content.trim();
		// A provider that cannot turn thinking off may spend the whole reply reasoning. Returning ''
		// would make that look like an empty answer; name the evidence while usage is still counted.
		if (!text && request.rejectReasoningOnly && result.message.reasoning?.trim()) {
			const spent = typeof result.usage?.output === 'number' ? `${result.usage.output} output tokens` : '';
			const detail = [spent, result.finish === 'length' ? 'finish: length' : ''].filter(Boolean).join(', ');
			throw new ModelError(
				'empty_response',
				`the model produced reasoning but no text${detail ? ` (${detail})` : ''}; this endpoint did not honor reasoningEffort "none"`,
			);
		}
		return text;
	}

	/** The shaped, fact-merged models a provider offers, cached briefly. The catalog is account-level. */
	async listModels(modelRef: string, ctx: InvocationContext): Promise<ModelInfo[]> {
		const { entry, definition } = this.locate(parseModelRef(modelRef));
		return this.fetchCatalog(entry, definition, ctx);
	}

	/**
	 * The models an entry's provider offers, without it being configured anywhere — what a
	 * configure wizard probes before it saves. `keyOverride` is used for this call only.
	 */
	async listModelsOf(
		entry: ProviderEntry,
		ctx: InvocationContext,
		keyOverride?: string,
	): Promise<ModelInfo[]> {
		const definition = this.definitions.get(definitionIdOf(entry));
		if (!definition) {
			throw new ModelError('invalid_request', `provider "${entry.id}" names unknown definition "${definitionIdOf(entry)}"`);
		}
		const keys: KeyProvider =
			keyOverride === undefined
				? this.deps.keys
				: { keyFor: async () => keyOverride, env: () => undefined };
		const call = await this.resolveOn(entry, definition, definition.defaultWire, keys);
		return this.catalog.list(`${entry.id}#probe`, call.provider, () => call.impl.listModels(ctx));
	}

	invalidateCatalog(providerId?: string): void {
		this.catalog.invalidate(providerId);
	}

	/**
	 * What this build believes about one model, with the layers folded: an entry's explicit
	 * override beats the endpoint's own catalog, which beats the vendor's curated table. Absent
	 * fields say nothing — a gateway that mentions only `supported` does not erase a ladder.
	 */
	modelInfo(entry: ProviderEntry, model: string): ModelInfo | undefined {
		const definition = this.definitions.get(definitionIdOf(entry));
		const curated = definition?.modelCatalog?.find((row) => row.id === model);
		return mergeFacts(model, curated, this.gatewayInfo(entry, model), entry.models?.[model]);
	}

	/** The endpoint's own row for one model, and only that: the signal that the catalog is warm. */
	private gatewayInfo(entry: ProviderEntry, model: string): ModelInfo | undefined {
		return this.catalog.peek(entry.id)?.find((row) => row.id === model);
	}

	/**
	 * Which wire an entry would use for a model, from catalog facts when they are cached.
	 * `undefined` means unroutable: the definition declares no wire for any family the model
	 * speaks, so the menu hides it and a direct call refuses with the same explanation.
	 */
	routeOf(entry: ProviderEntry, info?: ModelInfo): ModelRoute | undefined {
		const definition = this.definitions.get(definitionIdOf(entry));
		if (!definition) {
			return undefined;
		}
		const wireKey = wireKeyFor(entry, definition, info);
		const wire = wireKey ? definition.wires[wireKey] : undefined;
		if (!wireKey || !wire || !this.protocols.has(wire.protocol)) {
			return undefined;
		}
		return { wireKey, protocolId: wire.protocol };
	}

	/** Resolves a model ref to a runnable call, and refuses a model no wire can serve. */
	async resolveCall(ref: ModelRef, ctx?: InvocationContext): Promise<ResolvedCall> {
		const { entry, definition, model } = this.locate(ref);
		let info = this.modelInfo(entry, model);
		let wireKey = wireKeyFor(entry, definition, info);
		// A gateway with several wires can only be routed from its catalog. Fetch it once when
		// the cache is cold; a failed listing degrades to the definition's default wire, never
		// to a blocked call. Curated facts never count as a warm cache: they say nothing about
		// which family *this* gateway serves.
		if (definition.routeFromCatalog && !entry.wire && !this.gatewayInfo(entry, model) && Object.keys(definition.wires).length > 1) {
			try {
				await this.fetchCatalog(entry, definition, ctx ?? ephemeralContext());
				info = this.modelInfo(entry, model);
				wireKey = wireKeyFor(entry, definition, info);
			} catch (error) {
				// A stopped turn must not be turned into a routing fallback.
				if (ctx?.signal.aborted) {
					throw error;
				}
				this.deps.log?.(`${entry.id}: catalog fetch failed (${errorMessage(error)}); using wire "${definition.defaultWire}"`);
			}
		}
		if (!wireKey) {
			const families = info?.families?.length ? info.families.join(', ') : 'no declared family';
			throw new ModelError(
				'invalid_request',
				`model "${model}" speaks ${families}; provider "${entry.id}" declares no such wire`,
			);
		}
		const call = await this.resolveOn(entry, definition, wireKey, this.deps.keys);
		this.deps.log?.(`model call ${entry.id}:${model} wire=${wireKey} protocol=${call.provider.protocolId}`);
		return { ...call, model, ...(info?.thinking ? { thinking: info.thinking } : {}) };
	}

	/**
	 * The merged wire and concrete model for a ref, without touching credentials. Sync: the
	 * host's thinking ladder and context-window reads must not wait on a key lookup. An
	 * unroutable model previews on the default wire; `resolveCall` is what refuses it.
	 */
	previewCall(ref: ModelRef): {
		wire: ResolvedWire;
		wireKey: string;
		model: string;
		entry: ProviderEntry;
		definition: ProviderDefinition;
		protocol: ProtocolDefinition;
		thinking?: ThinkingCapability;
	} {
		const { entry, definition, model } = this.locate(ref);
		const info = this.modelInfo(entry, model);
		const wireKey = wireKeyFor(entry, definition, info) ?? definition.defaultWire;
		const wire = wireOf(definition, wireKey);
		const protocol = this.protocols.get(wire.protocol);
		if (!protocol) {
			throw new ModelError('invalid_request', `provider "${entry.id}" wire "${wireKey}" names unknown protocol "${wire.protocol}"`);
		}
			const merged = mergeWire(protocol, definition, wire, wireKey, entry);
	return {
		wire: merged,
		wireKey,
		model,
		entry,
		definition,
		protocol,
		...(info?.thinking ? { thinking: info.thinking } : {}),
	};;
	}

	/**
	 * What a pick becomes for this model and wire: the trimmed level, whether to ask for a
	 * summary, and what the pick was changed to. The host renders the trim; nothing else guesses.
	 */
	thinkingFor(ref: ModelRef, pick: string): ThinkingView {
		const preview = this.previewCall(ref);
		const encoding = preview.wire.thinking;
		return {
			...resolveThinking({ pick, model: preview.thinking, encoding }),
			efforts: thinkingLadder(preview.thinking, encoding),
			canDisable: encoding.canDisable && preview.thinking?.toggle !== false,
			canDisplay: encoding.canDisplay && preview.thinking?.display !== false,
			...(preview.thinking?.defaultEffort ? { defaultEffort: preview.thinking.defaultEffort } : {}),
		};
	}

	/** One attempt. Failures throw; an aborted stream returns its partial with finish `aborted`. */
	private async attemptOne(call: ResolvedCall, request: ChatRequest): Promise<ChatResult> {
		const options: OptionValues = { ...call.provider.options, ...(request.options as OptionValues | undefined) };
		const userSignal = request.ctx.signal;
		const controller = new AbortController();
		const forward = () => controller.abort(userSignal.reason);
		const listening = !userSignal.aborted;
		if (listening) {
			userSignal.addEventListener('abort', forward, { once: true });
		} else {
			forward();
		}
		let phase: 'progress' | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const arm = () => {
			if (timer) {
				clearTimeout(timer);
			}
			timer = setTimeout(() => {
				phase = 'progress';
				controller.abort();
			}, call.provider.timeouts.progressMs);
		};
		arm();
		const emit = (event: ProviderStreamEvent) => {
			// A deadline is a failure, not a finish: do not let the protocol's abort-shaped
			// partial masquerade as a stopped turn.
			if (phase && event.type === 'finish') {
				return;
			}
			arm();
			request.onEvent?.(event);
		};
		const progressTimeout = (): ModelError =>
			new ModelError('timeout', `the model produced no events for ${call.provider.timeouts.progressMs}ms`, {
				phase: 'progress',
			});
		const run = async () => {
			try {
				return await call.impl.chat(
					{
						model: call.model,
						messages: request.messages,
						tools: request.tools,
						options,
						thinking: resolveThinking({
							pick: typeof options.reasoningEffort === 'string' ? options.reasoningEffort : 'auto',
							model: call.thinking,
							encoding: call.provider.thinking,
						}),
						ctx: { ...request.ctx, signal: controller.signal },
					},
					emit,
				);
			} catch (error) {
				// A protocol that propagates its abort instead of returning a partial still owes
				// the caller the real cause: the deadline fired.
				throw phase ? progressTimeout() : error;
			}
		};
		try {
			const outcome = await run();
			if (phase) {
				throw progressTimeout();
			}
			if (userSignal.aborted) {
				// A stop returns what the reader already saw; the host keeps it as a partial.
				return { ...outcome, attempts: [] };
			}
			const hasText = Boolean(outcome.message.content.trim());
			const hasCalls = outcome.toolCalls.length > 0;
			// A refusal is an answer: the endpoint deliberately produced no text.
			if (!hasText && !hasCalls && outcome.finish !== 'content_filter') {
				const spent = typeof outcome.usage?.output === 'number' ? `${outcome.usage.output} output tokens` : '';
				const detail = [spent, outcome.finish === 'length' ? 'finish: length' : ''].filter(Boolean).join(', ');
				// The endpoint was told to stop thinking; saying so turns "empty answer" into a
				// diagnosis the caller can act on (switch model, raise the output budget).
				const ignored =
					options.reasoningEffort === 'none' ? '; this endpoint did not honor reasoningEffort "none"' : '';
				throw new ModelError(
					'empty_response',
					outcome.message.reasoning?.trim()
						? `the model produced reasoning but no text or tool calls${detail ? ` (${detail})` : ''}; the output budget was spent thinking${ignored}`
						: `the model completed without text or tool calls${detail ? ` (${detail})` : ''}`,
				);
			}
			return {
				message: outcome.message,
				toolCalls: outcome.toolCalls,
				usage: outcome.usage,
				finish: outcome.finish,
				attempts: [],
			};
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
			if (listening) {
				userSignal.removeEventListener('abort', forward);
			}
		}
	}

	/** Fetches and caches the account-level catalog under the entry's own id. */
	private async fetchCatalog(entry: ProviderEntry, definition: ProviderDefinition, ctx: InvocationContext): Promise<ModelInfo[]> {
		const call = await this.resolveOn(entry, definition, definition.defaultWire, this.deps.keys);
		const rows = await this.catalog.list(entry.id, call.provider, () => call.impl.listModels(ctx));
		// A curated table that has drifted from the endpoint is otherwise invisible. The endpoint
		// wins either way; this line is the only place the disagreement can be seen.
		for (const row of rows) {
			const curated = definition.modelCatalog?.find((model) => model.id === row.id);
			for (const line of factDivergence(row.id, curated, row)) {
				this.deps.log?.(line);
			}
		}
		return rows;
	}

	/** Resolves one entry on one wire, with a specific key source. */
	private async resolveOn(
		entry: ProviderEntry,
		definition: ProviderDefinition,
		wireKey: string,
		keys: KeyProvider,
	): Promise<{ provider: ResolvedProvider; impl: ProtocolImpl }> {
		const wire = wireOf(definition, wireKey);
		const protocol = this.protocols.get(wire.protocol);
		if (!protocol) {
			throw new ModelError('invalid_request', `provider "${entry.id}" wire "${wireKey}" names unknown protocol "${wire.protocol}"`);
		}
		const provider = await resolveProvider(protocol, definition, wire, wireKey, entry, keys);
		return { provider, impl: protocol.create(this.deps.transport, provider) };
	}

	/** The entry, definition and concrete model a ref names. No routing, no credentials. */
	private locate(ref: ModelRef): { entry: ProviderEntry; definition: ProviderDefinition; model: string } {
		const entries = this.deps.entries();
		const entry = ref.providerId ? entries.find((row) => row.id === ref.providerId) : entries[0];
		if (!entry) {
			throw new ModelError('invalid_request', `unknown provider "${ref.providerId ?? ''}"`);
		}
		const definition = this.definitions.get(definitionIdOf(entry));
		if (!definition) {
			throw new ModelError('invalid_request', `provider "${entry.id}" names unknown definition "${definitionIdOf(entry)}"`);
		}
		const model = ref.model ?? entry.model;
		if (!model) {
			throw new ModelError('invalid_request', `provider "${entry.id}" names no model`);
		}
		return { entry, definition, model };
	}
}

/** A context for routing-time catalog fetches the caller did not supply one for. */
function ephemeralContext(): InvocationContext {
	return {
		conversationId: 'model-route',
		turnId: 'model-route',
		requestId: 'model-route',
		signal: AbortSignal.timeout(15_000),
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
