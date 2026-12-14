// SPDX-License-Identifier: AGPL-3.0-only
import type { ContextSnapshot, ContextWindowSource } from './lib/context-card';
import type { ApprovalDecision, ApprovalRequest, AttachmentPart, ImagePart, NoticeDetail, QuestionRequest, ToolCall, TurnRef } from './lib/types';
import type { TaskBoard } from './lib/task-graph';
import type { SessionUsage } from './services/sessions';
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolOutcome } from './services/tools';

/**
 * Typed Cordis events for the whole application. Every cross-module signal is declared
 * here so surfaces and services can subscribe without importing each other.
 */
declare module 'cordis' {
	interface Events {
		/** A turn was accepted and is about to run. */
		'agent/turn-start'(ref: TurnRef, text: string): void;
		'agent/token'(ref: TurnRef, text: string): void;
		'agent/reasoning'(ref: TurnRef, text: string): void;
		'agent/tool-delta'(ref: TurnRef, call: ToolCall): void;
		'agent/tool-start'(ref: TurnRef, call: ToolCall): void;
		'agent/tool-result'(ref: TurnRef, call: ToolCall, output: string, images?: ImagePart[]): void;
		/** The turn's resolved references and prompt attachments, before the first model step. */
		'agent/attachments'(ref: TurnRef, attachments: AttachmentPart[]): void;
		'agent/notice'(ref: TurnRef, text: string, detail?: NoticeDetail): void;
		/**
		 * A model round trip completed and its usage was charged to the chat. A surface repaints its
		 * status line from this snapshot; the live chat is not on disk yet, so reading it back is stale.
		 */
		'agent/usage'(ref: TurnRef, measured: { usage: SessionUsage; turnIndex: number; lastInputTokens?: number; window: number; windowSource: ContextWindowSource; context: ContextSnapshot }): void;
		/**
		 * A chat with no provider measurement yet is about to send a request: its prompt size is a
		 * local estimate, painted with `~` until `agent/usage` reports the exact count. Never for a
		 * child request.
		 */
		'agent/estimate'(ref: TurnRef, estimated: { usage: SessionUsage; turnIndex: number; estimateTokens: number; window: number; windowSource: ContextWindowSource; context: ContextSnapshot }): void;
		'agent/turn-end'(ref: TurnRef, detail?: { trigger?: string; stopped?: boolean }): void;
		/** A subagent created its own conversation; the parent card links to it. */
		'agent/subagent-start'(ref: TurnRef, info: { callId?: string; id: string; name: string; description?: string }): void;
		/** A subagent session gained a step, finished, or failed: an open child view repaints. */
		'subagent/changed'(id: string): void;
		/** The root chat's task graph changed; the board is ready to render. */
		'orchestrator/changed'(sessionId: string, board?: TaskBoard): void;
		/** Durable run queue, active children or inbox changed. */
		'runs/changed'(sessionId: string): void;
		/** A node reached a state worth a UI notice. */
		'runs/notification'(sessionId: string, notification: { nodeId: string; kind: string; summary: string }): void;
		/** A chat was deleted; durable jobs owned by it must stop. */
		'sessions/deleted'(id: string): void;
		/** Waterfall: surfaces answer for their own `surface` id and delegate the rest. */
		'approval/request'(request: ApprovalRequest, next: () => ApprovalDecision | Promise<ApprovalDecision>): ApprovalDecision | Promise<ApprovalDecision>;
		/** Waterfall: a surface renders the question itself; the native host is the default. */
		'question/request'(request: QuestionRequest, next: () => string[] | Promise<string[]>): string[] | Promise<string[]>;
		'sessions/changed'(id?: string): void;
		'settings/changed'(): void;
		/** A settings file changed on disk outside this process; the cache has already been dropped. */
		'settings/file-changed'(): void;
		/** A provider key was stored or cleared: model lists and no-key markers may have changed. */
		'llm/keys-changed'(): void;
		/** The merged local/remote model catalog was refreshed or invalidated. */
		'model/catalog-changed'(): void;
		/** The local half of the catalog changed; remote endpoints are already cached. */
		'model/local-catalog-changed'(): void;
		/** The local host's bridge state or catalog freshness changed; panels repaint their status. */
		'model/local-status-changed'(): void;
		'tasks/changed'(): void;
		'catalog/changed'(): void;
		/** A slash command was registered or withdrawn: the composer's command menu may have changed. */
		'commands/changed'(): void;
		'tools/changed'(): void;
		/**
		 * The tool policy pipeline, named and shaped as the DeepSeek Harness names and shapes it, so a
		 * hook plugin written for the harness works here: refuse a call, wrap its dispatch, reshape its
		 * result, or watch the settled outcome.
		 */
		'tools/pre-execute'(exec: ToolExecution, next: () => PreToolDecision | Promise<PreToolDecision>): PreToolDecision | Promise<PreToolDecision>;
		'tools/execute'(exec: ToolExecution, next: () => ToolOutcome | Promise<ToolOutcome>): ToolOutcome | Promise<ToolOutcome>;
		'tools/post-execute'(
			exec: ToolExecution,
			result: ToolOutcome,
			next: () => PostToolDecision | Promise<PostToolDecision>,
		): PostToolDecision | Promise<PostToolDecision>;
		/** Observation only: the outcome is settled and frozen by the time this runs. */
		'tools/result'(exec: ToolExecution, result: ToolOutcome): void;
		'checkpoints/changed'(): void;
		/** The plugin list was applied again: what is loaded has changed. */
		'plugins/changed'(): void;
	}
}
