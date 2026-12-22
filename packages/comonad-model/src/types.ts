// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The frozen vocabulary of @comonad/model: invocation context, usage and pricing,
 * the conversation message model, and the layered stream events.
 *
 * Additive, optional fields may grow this surface; removals and semantic changes
 * bump MODEL_API_VERSION.
 */

/**
 * Who is calling, and why. Every model request carries one: it is the only
 * cancellation channel into the transport, and the correlation identity that
 * survives retries and fallbacks.
 */
export interface InvocationContext {
	/** The chat this call belongs to; detached callers use a stable synthetic id. */
	conversationId: string;
	/** `` `${conversationId}:${turn}` `` — one per user-visible turn. */
	turnId: string;
	/** Caller-minted per logical model call. A runtime retry keeps the id and counts attempts. */
	requestId: string;
	signal: AbortSignal;
	/**
	 * Free-form call metadata: `kind` (`chat` | `compaction` | `soft-route` | `hook`), `surface`,
	 * `agentName`. Vendors read it from header hooks (e.g. OpenCode Go's session header).
	 */
	attributes?: Record<string, string | number | boolean>;
}

/**
 * Token accounting for one request. `input` is the whole prompt the model saw, a superset
 * of `cached` (served from the provider's prompt cache) and `cacheWrite` (written into the
 * cache this request): fresh input is `input − cached − cacheWrite`. A cache field left
 * undefined means the provider reported no such statistic; 0 is a report of zero.
 */
export interface UsageRecord {
	input: number;
	output: number;
	/** Prompt-cache hits, cheaper than fresh input. Presence = "this provider reports cache". */
	cached?: number;
	/** Tokens written into the prompt cache this request (Anthropic-style cache creation). */
	cacheWrite?: number;
}

/**
 * Model prices in USD per million tokens. Any field may be absent: a model the catalog
 * never priced has no `pricing` at all and stays null-cost rather than pretending to be free.
 */
export interface Pricing {
	inPerM?: number;
	/** Absent falls back to the input price. */
	cachedInPerM?: number;
	/** Absent falls back to the input price. */
	cacheWritePerM?: number;
	outPerM?: number;
}

/**
 * Thinking depth, as the endpoint spells it. Words are the distribution's, not ours: the
 * catalog declares `minimal` at the shallow end and `max` at the deep one, and an endpoint
 * may name a rung we have never seen. `EFFORT_ORDER` is a ranking, never an allowlist.
 */
export type EffortLevel = string;

/**
 * What one model accepts, read from the catalog's `capabilities.reasoning`. Absent means the
 * endpoint published nothing, which is not the same as "cannot think": a model without facts
 * keeps the provider default.
 */
export interface ThinkingCapability {
	supported: boolean;
	/** The endpoint can turn thinking off entirely, or the ladder itself lists `none`. */
	toggle?: boolean;
	/** The ladder this model accepts, ascending, in the endpoint's own words. */
	efforts?: readonly EffortLevel[];
	/** The level the endpoint runs when the pick is `auto`. */
	defaultEffort?: EffortLevel;
	/** The endpoint can return a summary of its thinking. */
	display?: boolean;
	/** Which `thinking.type` values this model accepts. Absent = the wire's own default shape. */
	modes?: { adaptive?: boolean; enabled?: boolean };
	/** The endpoint's hard thinking-token cap, when it publishes one. */
	budgetMax?: number;
}

/** What a provider knows about one model: catalog facts merged by model id. */
export interface ModelInfo {
	id: string;
	label?: string;
	contextWindow?: number;
	maxOutput?: number;
	pricing?: Pricing;
	/**
	 * The API families the endpoint says this model speaks, in the endpoint's own order
	 * (`chat-completions`, `messages`, `responses`, …). A gateway publishes one catalog for
	 * several wires; this is the field that says which wire a model belongs to.
	 */
	families?: string[];
	/** The family the endpoint recommends when a model offers several. */
	recommendedFamily?: string;
	/** The thinking this model accepts, when the catalog names it. */
	thinking?: ThinkingCapability;
}

/**
 * The thinking levels a chat can ask for. `auto` leaves the provider default alone; `none` turns
 * thinking off where the model allows it; `max` is the deepest level the endpoint offers.
 */
export type ReasoningEffort = 'auto' | 'none' | EffortLevel;

export interface JsonSchema {
	type: 'object';
	properties: Record<string, unknown>;
	required?: string[];
	additionalProperties?: boolean;
}

/** The wire-relevant shape of a tool: what the model is shown. Host tool specs extend it. */
export interface ToolDeclaration {
	name: string;
	description: string;
	parameters: JsonSchema;
}

export interface ToolCall {
	id: string;
	name: string;
	arguments: string;
	/**
	 * What an endpoint wants sent back *with* this call, verbatim. Google's OpenAI-compatible layer
	 * puts the thought signature of its thinking models in `extra_content.google.thought_signature`, and
	 * Gemini 3 refuses the next request without it; no other endpoint reads the field at all.
	 */
	extraContent?: Record<string, unknown>;
	/**
	 * Why this call cannot run: a missing name, arguments that are not a JSON object, or a shape the
	 * offered tool does not accept. A call is model output, not a fact; the host marks it here before
	 * it can reach the transcript, so a malformed call is rejected and retried instead of persisted
	 * and replayed. Never serialized on the wire.
	 */
	invalid?: string;
}

/**
 * One tool-call stream update, carrying the call's accumulated state so far (the same
 * semantics every consumer of a per-delta callback has always seen).
 */
export interface ToolCallDelta {
	id: string;
	name: string;
	arguments: string;
}

/** The image formats the readers and the OpenAI-compatible wire understand. */
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/**
 * An image attached to a message. The bytes live in the content-addressed attachment store, named
 * `<sha256>.<ext>`; only that metadata is persisted. `dataUrl` is filled on a request copy and never
 * written down.
 */
export interface ImagePart {
	id: string;
	mime: ImageMime;
	name?: string;
	width?: number;
	height?: number;
	dataUrl?: string;
}

/** A line range for text, or a page range for a document. */
export interface SourceRange {
	start: number;
	end: number;
	unit: 'line' | 'page';
}

/**
 * What the user picked from the mention picker. Only explicit picks become references; prose is
 * never parsed. The request is the stable identity of one reference, separate from what resolving
 * it produced (a symbol's line range, the pages of a PDF the budgets allowed).
 */
export interface ReferenceRequest {
	kind: 'file' | 'folder' | 'symbol' | 'skill';
	/**
	 * Workspace-relative, or absolute for a native selection. When `kind` is `skill`, `path` is a
	 * skill ref — `name` or `source:name` — not a filesystem path.
	 */
	path: string;
	/** 1-based; lines for text, pages for a document. Absent for folders and symbols. */
	range?: { start: number; end: number };
	/** Required when `kind` is `symbol`. */
	symbol?: string;
}

/**
 * One notation in a prompt, with the offsets that place it there: `content.slice(start, end)` is
 * `formatReference(request)` as the composer wrote it. The offsets are display state, so they are
 * recorded with the message rather than re-derived from the text — a pasted `@` is never a pick.
 */
export interface ReferenceSpan {
	/** Offset of the notation's first character in {@link Message.content}. */
	start: number;
	/** Offset one past the notation's last character. */
	end: number;
	request: ReferenceRequest;
}

/** Where one attachment came from: the request, plus what the resolver actually read. */
export interface AttachmentSource {
	path?: string;
	range?: SourceRange;
	symbol?: string;
	hash?: string;
	/** The explicit pick this part belongs to; several parts may share one request. */
	request?: ReferenceRequest;
}

/** Text resolved from a reference. `origin` decides whether an edit re-resolves it. */
export interface TextAttachment {
	kind: 'text';
	origin: 'user' | 'reference';
	form: 'file' | 'folder' | 'symbol' | 'source' | 'note' | 'error';
	/** A display name for a composer paste; resolved references leave it empty. */
	name?: string;
	source: AttachmentSource;
	text: string;
	truncated?: boolean;
}

/** An image attachment: composer input (`user`), an `@` reference, or a tool result. */
export interface ImageAttachment extends ImagePart {
	kind: 'image';
	origin: 'user' | 'reference' | 'tool';
	source?: AttachmentSource;
}

/** PDF bytes with the text extracted for the selected pages. */
export interface DocumentAttachment {
	kind: 'document';
	origin: 'user' | 'reference';
	id: string;
	mime: 'application/pdf';
	name?: string;
	pageCount?: number;
	pages?: SourceRange;
	text?: string;
	textUnavailable?: boolean;
	truncated?: boolean;
	source?: AttachmentSource;
}

export type AttachmentPart = TextAttachment | ImageAttachment | DocumentAttachment;

/** What produced one swipe. */
export interface SwipeInfo {
	send_date?: string;
	gen_started?: number | null;
	gen_finished?: number | null;
	extra?: { gen_id?: number; api?: string; model?: string };
}

/** One line of a runtime notice: a worker that settled, and what it did. */
export interface PromptNoticeItem {
	/** The task id, as the board shows it. */
	id: string;
	/** The role that ran it (`explorer`, `tester`, …). */
	role: string;
	/** The task title. */
	title: string;
	/** How it settled: accepted / rejected / paused / blocked / cancelled / interrupted. */
	kind: string;
	/** The worker's summary, or the reason when there is no summary. */
	detail?: string;
	/** A paused task the orchestrator can resume. */
	resumable?: boolean;
}

/**
 * A runtime-authored prompt's card: the same facts its text carries, structured, so a redraw can
 * fold a long wake-up notice into a head the reader can ignore. It is never sent to the model.
 */
export interface PromptNotice {
	title: string;
	/** `kind` → how many tasks settled that way, in first-seen order. */
	counts: Record<string, number>;
	items: PromptNoticeItem[];
	/** Items the card left out, when the inbox is longer than one card should carry. */
	more?: number;
}

export interface Message {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string;
	/** Typed context the message carries: resolved references, prompt images, or tool images. */
	attachments?: AttachmentPart[];
	/**
	 * The pill notations in `content` and the picks they stand for. A prompt is prose with picks
	 * written inline, so this is what keeps a message's chips structured after the text is stored.
	 */
	referenceSpans?: ReferenceSpan[];
	reasoning?: string;
	/**
	 * The endpoint's encrypted copy of the thinking behind `reasoning`. Opaque, endpoint-private,
	 * and replayed verbatim: an Anthropic turn that follows a tool result must carry the signed
	 * thinking block back, or the model loses the reasoning it already paid for. Protocols that do
	 * not sign their thinking ignore it.
	 */
	reasoningSignature?: string;
	toolCalls?: ToolCall[];
	toolCallId?: string;
	/** When the message was recorded; the UI groups messages into turns with it. */
	at?: number;
	/** When the request that produced this message was sent, so the step can report its duration. */
	startedAt?: number;
	/** A derived model-context summary; it never lives in the canonical transcript. */
	summarized?: true;
	/** A reply that continues the one before it (`/continue`) rather than answering a new prompt. */
	continued?: true;
	/** Runtime-authored prompt (a background-task update), not typed by the user. */
	synthetic?: true;
	/** Who authored a prompt: the user, or the runtime. Older messages default to `user`. */
	origin?: 'user' | 'runtime';
	/** What a runtime-authored prompt should draw instead of a wall of text: its card. */
	notice?: PromptNotice;
	/**
	 * Every variant of this reply: `content` is the active one, so the wire format and the scan read
	 * the same text the reader sees. Absent until something is swiped.
	 */
	swipes?: string[];
	swipeId?: number;
	/** One record per variant (only the fields a transcript can know). */
	swipeInfo?: SwipeInfo[];
}

/** How a model request ended. */
export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'aborted';

/**
 * What the model produced, reported by a protocol implementation. Carries content only —
 * runtime behavior (retries, fallbacks) is a `notice` on the runtime stream, never one of these.
 */
export type ProviderStreamEvent =
	| { type: 'text'; text: string }
	| { type: 'reasoning'; text: string }
	| { type: 'tool-call'; call: ToolCallDelta }
	| { type: 'usage'; usage: UsageRecord }
	| { type: 'finish'; reason: FinishReason };

/** Everything a consumer of the model runtime sees on a stream. */
export type RuntimeStreamEvent =
	| ProviderStreamEvent
	| { type: 'notice'; kind: 'retry' | 'fallback' | 'degraded'; message: string; attempt?: number };

/** Sampler overrides a caller sets; they win over the provider instance's own options. */
export interface ChatOptions {
	/**
	 * The wire-level thinking level. Known menu values are the {@link ReasoningEffort} ladder plus
	 * the wire-only `xhigh`; a vendor may rank anything its endpoint accepts.
	 */
	reasoningEffort?: string;
	temperature?: number;
	topP?: number;
	maxTokens?: number;
}

export interface ChatRequest {
	/** `providerId[:model]`, or `auto` for the first configured instance. */
	model: string;
	messages: Message[];
	tools: ToolDeclaration[];
	ctx: InvocationContext;
	options?: ChatOptions;
	onEvent?(event: RuntimeStreamEvent): void;
}

/** One runtime attempt inside a logical call, for diagnostics and cost attribution. */
export interface AttemptRecord {
	requestId: string;
	providerId: string;
	ok: boolean;
}

export interface ChatResult {
	/** The assistant message the model produced. */
	message: Message;
	/** Assembled, complete calls only; fragments dropped by an abort never appear here. */
	toolCalls: ToolCall[];
	usage?: UsageRecord;
	finish: FinishReason;
	attempts: AttemptRecord[];
}
