// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Test seams for @comonad/model: a fake protocol whose per-call behavior a test scripts,
 * and (from the replay suite) recorded-stream transports. Host tests register the fake
 * through the same `registerProtocol` seam real protocols use.
 */
import type {
	ProviderDefinition,
	OptionSchema,
	OptionValues,
	ProtocolDefinition,
	ProtocolImpl,
	ProviderEntry,
	ResolvedProvider,
} from '../config/schema';
import { OPENAI_CHAT_OPTIONS } from '../protocols/openai-chat/wire';
import type {
	FinishReason,
	InvocationContext,
	Message,
	ModelInfo,
	ProviderStreamEvent,
	ToolCall,
	ToolDeclaration,
	UsageRecord,
} from '../types';

export { RecordingTransport, formatSse } from '../replay/record';
export { ReplayTransport } from '../replay/replay-transport';
export type { FixtureEnvelope } from '../replay/replay-transport';

export interface FakeCall {
	model: string;
	messages: Message[];
	tools: ToolDeclaration[];
	options: OptionValues;
	ctx: InvocationContext;
}

export interface FakeOutcome {
	message?: Message;
	toolCalls?: ToolCall[];
	usage?: UsageRecord;
	finish?: FinishReason;
}

export interface FakeProtocolOptions {
	id?: string;
	optionsSchema?: OptionSchema;
	/**
	 * Per-call behavior. The handler owns emission: emit events through `emit` as the call
	 * streams, then return (or throw). Without a handler the call answers "ok" and stops.
	 */
	handler?(call: FakeCall, emit: (event: ProviderStreamEvent) => void): Promise<FakeOutcome>;
	/** Receives the invocation context and the resolved provider, so a test can answer per endpoint. */
	listModels?(ctx: InvocationContext, provider: ResolvedProvider): Promise<readonly (string | ModelInfo)[]>;
}

export interface FakeProtocol {
	definition: ProtocolDefinition;
	/** Every chat the runtime routed here, in order. */
	calls: FakeCall[];
}

export const FAKE_OPTIONS_SCHEMA: OptionSchema = {
	temperature: { type: 'number' },
	topP: { type: 'number' },
	maxTokens: { type: 'number' },
	reasoningEffort: { type: 'string' },
	includeUsage: { type: 'boolean' },
};

/** A protocol definition whose chat behavior a test scripts call by call. */
export function makeFakeProtocol(options: FakeProtocolOptions = {}): FakeProtocol {
	const calls: FakeCall[] = [];
	const definition: ProtocolDefinition = {
		apiVersion: 1,
		id: options.id ?? 'fake-chat',
		defaults: {
			chatPath: '/chat/completions',
			modelsPath: '/models',
			headers: {},
			optionsSchema: options.optionsSchema ?? OPENAI_CHAT_OPTIONS,
			thinking: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], canDisable: true, canDisplay: true },
		},
		create(_transport: unknown, provider: ResolvedProvider): ProtocolImpl {
			return {
				async chat(request, emit) {
					const call: FakeCall = {
						model: request.model,
						messages: request.messages,
						tools: request.tools,
						options: request.options,
						ctx: request.ctx,
					};
					calls.push(call);
					if (options.handler) {
						const outcome = await options.handler(call, emit);
						return {
							message: outcome.message ?? { role: 'assistant', content: '' },
							toolCalls: outcome.toolCalls ?? [],
							usage: outcome.usage,
							finish: outcome.finish ?? 'stop',
						};
					}
					const message: Message = { role: 'assistant', content: 'ok' };
					emit({ type: 'text', text: 'ok' });
					emit({ type: 'finish', reason: 'stop' });
					return { message, toolCalls: [], finish: 'stop' };
				},
				async listModels(ctx) {
					const rows = options.listModels ? await options.listModels(ctx, provider) : ['fake-small', 'fake-large'];
					return rows.map((row) => (typeof row === 'string' ? { id: row } : row));
				},
			};
		},
	};
	return { definition, calls };
}

/** A provider definition riding the fake protocol, with only the fields a test cares about filled in. */
export function makeFakeProvider(overrides: Partial<ProviderDefinition> = {}): ProviderDefinition {
	return {
		apiVersion: 1,
		id: 'fake',
		baseURL: 'https://fake.example',
		wires: { 'chat-completions': { protocol: 'fake-chat', headers: {}, options: {} } },
		defaultWire: 'chat-completions',
		...overrides,
	};
}

/** An entry riding the fake provider definition. */
export function makeFakeEntry(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
	return {
		id: 'fake',
		provider: 'fake',
		base: 'https://fake.example',
		model: 'fake-small',
		keyEnv: 'FAKE_KEY',
		...overrides,
	};
}
