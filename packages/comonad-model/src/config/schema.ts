// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The declarative layering vocabulary: what a protocol declares, what a provider declares,
 * what a user's provider entry configures — and the merged wire they produce.
 *
 * There is no class inheritance between providers: every field's merge semantics are
 * spelled out in `merge.ts`, and the layers never see each other's internals.
 */
import type { AuthScheme } from '../transport/auth';
import type { Transport } from '../transport/transport';
import type { ResolvedThinking } from './thinking';
import type {
	EffortLevel,
	FinishReason,
	InvocationContext,
	Message,
	ModelInfo,
	ProviderStreamEvent,
	ToolCall,
	ToolDeclaration,
	UsageRecord,
} from '../types';
import type { ModelErrorCode } from '../errors';

/** Wire knobs and samplers, protocol-validated. */
export type OptionValues = Record<string, unknown>;

/** How one option key is validated by a protocol's schema. */
export interface OptionField {
	type: 'string' | 'number' | 'boolean' | 'object' | 'any';
	enum?: readonly string[];
}

/** A protocol's known option keys; anything else is rejected at merge time. */
export type OptionSchema = Record<string, OptionField>;

/** A header mutation that sees the invocation context (e.g. a session header). */
export type HeaderHook = (headers: Record<string, string>, ctx: InvocationContext) => void;

/** A body mutation a provider applies after the protocol built the wire body. */
export type RequestHook = (body: Record<string, unknown>, wire: ResolvedWire, ctx: InvocationContext) => void;

/** When and how a runtime retry may re-attempt a logical call. */
export interface RetryPolicy {
	/** Total attempts per logical call, including the first. */
	maxAttempts: number;
	/** Codes a retry may fix; a `ModelError.retryable` flag can still veto. */
	retryableCodes: readonly ModelErrorCode[];
	baseDelayMs: number;
	maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
	maxAttempts: 2,
	retryableCodes: ['transport', 'timeout', 'rate_limited', 'server'],
	baseDelayMs: 250,
	maxDelayMs: 4_000,
};

/**
 * What one protocol can *express* about thinking, as opposed to what a model accepts.
 * A model's ladder and this ladder are intersected before anything is sent.
 */
export interface ThinkingEncoding {
	/** The ladder this encoding can send, ascending. */
	efforts: readonly EffortLevel[];
	/** This encoding has a real off switch. */
	canDisable: boolean;
	/** This encoding can return thinking text (a summary or the full chain). */
	canDisplay: boolean;
	/** The level to send alongside the off switch, when the endpoint wants one (Anthropic: `high`). */
	offEffort?: EffortLevel;
	/**
	 * This encoding errors on a thinking field the model does not advertise. A model whose catalog
	 * entry says nothing about thinking then gets no thinking field at all — silence, not a 400.
	 */
	requiresFacts?: boolean;
}

/**
 * A wire protocol: how to talk to a family of endpoints. `create()` is the protocol's
 * alone — definitions and entries customize the wire through data and hooks, never by
 * swapping the transport or the conversation encoder.
 */
export interface ProtocolDefinition {
	apiVersion: number;
	id: string;
	defaults: {
		chatPath: string;
		modelsPath: string;
		headers: Record<string, string>;
		auth?: AuthScheme;
		options?: OptionValues;
		optionsSchema: OptionSchema;
		/** Thinking this encoding can express. */
		thinking: ThinkingEncoding;
	};
	headerHooks?: HeaderHook[];
	requestHooks?: RequestHook[];
	create(transport: Transport, provider: ResolvedProvider): ProtocolImpl;
}

/** What a protocol implementation must do; the runtime only ever sees this. */
export interface ProtocolImpl {
	chat(
		request: {
			model: string;
			messages: Message[];
			tools: ToolDeclaration[];
			options: OptionValues;
			/** The pick after the model's ladder and this encoding's reach met. Already trimmed. */
			thinking: ResolvedThinking;
			ctx: InvocationContext;
		},
		emit: (event: ProviderStreamEvent) => void,
	): Promise<{ message: Message; toolCalls: ToolCall[]; usage?: UsageRecord; finish: FinishReason }>;
	listModels(ctx: InvocationContext): Promise<ModelInfo[]>;
}

/**
 * One dialect a provider can speak: the protocol plus how this account reaches it. A gateway
 * that serves several API families from one origin declares one wire per family; the catalog
 * says which family a model belongs to, so the wire is a property of the model, not of the
 * vendor. Options are validated against the wire's own protocol schema, which is what keeps
 * a chat-only knob (`includeUsage`) out of a Messages request.
 */
export interface ProviderWire {
	protocol: string;
	chatPath?: string;
	modelsPath?: string;
	auth?: AuthScheme;
	headers?: Record<string, string>;
	options?: OptionValues;
}

/** A provider definition: everything one vendor does differently, as data and hooks. */
export interface ProviderDefinition {
	apiVersion: number;
	id: string;
	/** Environment variable(s) holding the key; an entry's `keyEnv` replaces this list wholesale. */
	keyEnv?: string | string[];
	/** The account's origin. Every wire is same-origin with it, and the key is scoped by it. */
	baseURL?: string;
	/** Catalog family key → the wire that speaks it (`chat-completions`, `messages`, …). */
	wires: Record<string, ProviderWire>;
	/** The wire for models whose family the catalog does not name. Must exist in `wires`. */
	defaultWire: string;
	/** When a model offers several families, the order to prefer. */
	familyOrder?: readonly string[];
	/**
	 * Whether this endpoint's catalog names model families (an `api` map). Only such a
	 * definition pays for a catalog fetch before routing a cold call; the others route on
	 * `defaultWire`/`entry.wire` and never make an extra request.
	 */
	routeFromCatalog?: boolean;
	/** Catalog filtering rules, kept data-driven (prefix stripping, id skip-list). */
	modelRules?: { prefix?: string; skip?: string };
	/** Shipped model facts (pricing, windows), merged by model id. */
	modelCatalog?: ModelInfo[];
	headerHooks?: HeaderHook[];
	requestHooks?: RequestHook[];
	/** Maps a provider's raw usage payload quirks onto UsageRecord fields. */
	usageMap?(raw: unknown): Partial<UsageRecord>;
}

/** The three liveness clocks. See `transport/http.ts`, `transport/sse.ts` and `runtime/runtime.ts`. */
export interface Liveness {
	/** From send to response headers. */
	connectMs: number;
	/** Between body chunks, while a stream is open. */
	idleMs: number;
	/** Between recognized provider events, while a call is running. */
	progressMs: number;
}

export const DEFAULT_LIVENESS: Liveness = {
	connectMs: 60_000,
	idleMs: 120_000,
	progressMs: 180_000,
};

/** Which settings layer supplied an effective provider. */
export type ProviderOrigin = 'user' | 'workspace';

/** One settings scope's provider overrides; `null` disables the id in that scope. */
export type ProviderLayer = Record<string, ProviderEntry | null>;

/** The effective providers after the user and workspace layers are folded. */
export type ProviderMap = Record<string, ProviderEntry>;

/** One configured provider: the settings JSON shape. Pure data, no hooks. */
export interface ProviderEntry {
	id: string;
	/** The `ProviderDefinition` this entry speaks for. Defaults to the map key (`id`). */
	provider?: string;
	/**
	 * Pins one of the definition's wires (a custom gateway, or a model whose catalog family is
	 * missing). Absent means the catalog family selects it, falling back to `defaultWire`.
	 */
	wire?: string;
	base: string;
	/** The model a bare `providerId` ref runs; `providerId:model` names one explicitly. */
	model?: string;
	/** Overrides the definition's `keyEnv` list; `null` clears an inherited override. */
	keyEnv?: string | string[] | null;
	chatPath?: string;
	modelsPath?: string;
	auth?: AuthScheme;
	headers?: Record<string, string>;
	options?: OptionValues;
	/** Per-model fact overrides, merged over the provider's catalog. */
	models?: Record<string, Partial<ModelInfo>>;
	modelRules?: { prefix?: string; skip?: string };
	retry?: Partial<RetryPolicy>;
	/** Per-clock overrides of DEFAULT_LIVENESS. */
	timeouts?: Partial<Liveness>;
	/** Provider ids to walk when this one fails for good; empty = none. */
	fallback?: string[];
	/** Which credential wins when both a stored key and `keyEnv` hold one. Default: keychain. */
	keySource?: 'keychain' | 'env';
	/** Runtime provenance; never written to a settings file. */
	origin?: ProviderOrigin;
}

/** Which `ProviderDefinition` an entry speaks for: the explicit field, else the map key. */
export function definitionIdOf(entry: Pick<ProviderEntry, 'id' | 'provider'>): string {
	return entry.provider ?? entry.id;
}

/**
 * The merged wire every request runs against: Protocol → Provider → Entry folded by
 * `mergeWire`. Paths stay as configured here; `resolveProvider` locks them to the
 * base origin and fills the key.
 */
export interface ResolvedWire {
	/** The definition's wire key this call resolved to. */
	wire: string;
	baseURL: string;
	chatPath: string;
	modelsPath: string;
	auth: AuthScheme;
	headers: Record<string, string>;
	headerHooks: HeaderHook[];
	requestHooks: RequestHook[];
	options: OptionValues;
	/** The thinking this wire can express, with the wire's display preference already folded in. */
	thinking: ThinkingEncoding;
	models: Map<string, ModelInfo>;
	/** The entry's per-model fact overlay: the highest layer of the fact merge. */
	overrides: Record<string, Partial<ModelInfo>>;
	modelRules: { prefix: string; skip?: RegExp };
	retry: RetryPolicy;
	timeouts: Liveness;
	fallback: string[];
}

/** The runtime's resolved provider: merged wire plus identity and credentials. What a protocol implementation sends against. */
export interface ResolvedProvider extends ResolvedWire {
	providerId: string;
	definitionId: string;
	protocolId: string;
	/** Absolute, origin-locked request URLs. */
	chatURL: string;
	modelsURL: string;
	key?: string;
	keySource: 'stored' | 'env' | 'none';
	keyEnvNames: string[];
}

/** The credential seam: the package never touches SecretStorage or process.env itself. */
export interface KeyProvider {
	/** The stored secret for this endpoint identity, scoped to the provider's settings layer. */
	keyFor(baseURL: string, providerId: string, origin?: ProviderOrigin): Promise<string | undefined>;
	/** An environment variable's value, or undefined when unset. */
	env(name: string): string | undefined;
}
