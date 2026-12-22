// SPDX-License-Identifier: AGPL-3.0-only
/**
 * @comonad/model — the Comonad Model Runtime.
 *
 * A protocol-driven, vendor-extensible model calling stack:
 *
 *   Model Runtime        resolve · stream · retry · fallback · usage · cost
 *   Vendor Adapters       openai · deepseek · opencode-go · anthropic · google · custom
 *   Protocol Impls       openai-chat · anthropic-messages · gemini
 *   Transport            HTTP · Auth · Headers · SSE · Abort · Origin/Secret security
 *
 * This barrel is the frozen public API surface (MODEL_API_VERSION).
 */
export { MODEL_API_VERSION, assertApiVersion } from './api-version';
export { customProvider } from './providers/custom';
export { deepseekProvider } from './providers/deepseek';
export { glmProvider } from './providers/glm';
export { kimiProvider } from './providers/kimi';
export { mimoProvider } from './providers/mimo';
export { openrouterProvider } from './providers/openrouter';
export { qwenProvider } from './providers/qwen';
export { SKIP_SIGNATURE, demandsSignature, googleProvider, googleSignatures } from './providers/google';
export { openaiProvider } from './providers/openai';
export { opencodeGoProvider } from './providers/opencode-go';
export {
	isDocumentAttachment,
	isImageAttachment,
	isTextAttachment,
	renderAttachments,
	renderReference,
	userText,
} from './messages/render';
export {
	OPENAI_CHAT_OPTIONS,
	ToolSlots,
	chatBody,
	mapFinish,
	openaiChatProtocol,
	retryAfterMsOf,
	toOpenAiMessages,
	usageOf,
} from './protocols/openai-chat';
export type { OpenAiStreamEvent } from './protocols/openai-chat';
export {
	ANTHROPIC_MESSAGES_OPTIONS,
	anthropicMessagesProtocol,
	toAnthropicMessages,
	toAnthropicTools,
} from './protocols/anthropic-messages';
export type { AnthropicStreamEvent } from './protocols/anthropic-messages';
export { GEMINI_OPTIONS, geminiProtocol, toGeminiContents, toGeminiTools } from './protocols/gemini';
export type { GeminiStreamEvent } from './protocols/gemini';
export { anthropicProvider } from './providers/anthropic';
export {
	ModelError,
	classifyHttpRefusal,
	isAbortedError,
	isContextOverflow,
	isImageUnsupported,
	isRetryable,
	isTransportFailure,
	modelHttpError,
	toTransportError,
} from './errors';
export type { ModelErrorCode, ModelErrorOptions } from './errors';
export {
	MERGE_RULES,
	compileModelRules,
	concatHooks,
	mergeHeaders,
	mergeModels,
	mergeRetry,
	mergeTimeouts,
	mergeWire,
	validateOptions,
	wireKeyFor,
	wireOf,
} from './config/merge';
export type { MergeRule, MergeRuleRow } from './config/merge';
export { keyEnvNames, resolveProvider } from './config/resolve';
export { resolveProviderLayers } from './config/provider-layers';
export type { ResolvedProviderLayers } from './config/provider-layers';
export { EFFORT_ORDER, resolveThinking, thinkingLadder } from './config/thinking';
export type { ResolvedThinking, ThinkingInput, ThinkingView } from './config/thinking';
export { DEFAULT_LIVENESS, DEFAULT_RETRY_POLICY, definitionIdOf } from './config/schema';
export type {
	Liveness,
	ProviderDefinition,
	ProviderWire,
	KeyProvider,
	OptionField,
	OptionSchema,
	OptionValues,
	ProtocolDefinition,
	ProtocolImpl,
	ProviderEntry,
	ProviderLayer,
	ProviderMap,
	ProviderOrigin,
	RequestHook,
	ResolvedProvider,
	ResolvedWire,
	RetryPolicy,
	HeaderHook,
	ThinkingEncoding,
} from './config/schema';
export { parseArguments, validateToolCall } from './protocols/tool-call';
export { costFor, isPriced } from './pricing/cost';
export { ModelCatalog, shapeModelIds } from './runtime/catalog';
export { fallbackChain } from './runtime/fallback';
export { chatRequest, modelsRequest } from './runtime/request';
export { backoffMs, planRetry, sleep } from './runtime/retry';
export type { RetryPlan } from './runtime/retry';
export { ModelRuntime, formatModelRef, parseModelRef } from './runtime/runtime';
export type { CompleteRequest, Disposable, ModelRef, ModelRoute, ModelScope, ModelRuntimeDeps, ResolvedCall } from './runtime/runtime';
export { addUsage } from './runtime/usage';
export { RecordingTransport, formatSse } from './replay/record';
export { ReplayTransport } from './replay/replay-transport';
export type { FixtureEnvelope } from './replay/replay-transport';
export { FAKE_OPTIONS_SCHEMA, makeFakeProvider, makeFakeEntry, makeFakeProtocol } from './testing';
export type { FakeCall, FakeOutcome, FakeProtocol, FakeProtocolOptions } from './testing';
export { BEARER, applyAuth, maskSecret, redactSecrets } from './transport/auth';
export { providerSecretKey, workspaceProviderSecretKey } from './credentials';
export type { AuthScheme } from './transport/auth';
export { HttpTransport } from './transport/http';
export { parseSse } from './transport/sse';
export { DEFAULT_SSE_LIMITS, normalizeEndpoint, originOf, resolveSameOrigin } from './transport/security';
export type { SseLimits } from './transport/security';
export type { SseEvent, Transport, TransportRequest, TransportResponse } from './transport/transport';
export type {
	AttachmentPart,
	AttachmentSource,
	AttemptRecord,
	ChatOptions,
	ChatRequest,
	ChatResult,
	DocumentAttachment,
	EffortLevel,
	FinishReason,
	ImageAttachment,
	ImageMime,
	ImagePart,
	InvocationContext,
	JsonSchema,
	Message,
	ModelInfo,
	Pricing,
	PromptNotice,
	PromptNoticeItem,
	ProviderStreamEvent,
	ReasoningEffort,
	ReferenceRequest,
	ReferenceSpan,
	RuntimeStreamEvent,
	SourceRange,
	SwipeInfo,
	TextAttachment,
	ThinkingCapability,
	ToolCall,
	ToolCallDelta,
	ToolDeclaration,
	UsageRecord,
} from './types';
