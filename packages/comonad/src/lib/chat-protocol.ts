// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Chat webview message vocabulary shared by the extension host and the guest script.
 * Payload fields stay open where the host already treats them as records.
 */

export type ChatGuestMessage =
	| { type: 'ready' }
	| { type: 'resync' }
	| { type: 'quiet-dismiss'; sessionId?: string; id?: string }
	| { type: 'focusState'; focused?: boolean }
	| { type: 'send'; text?: string; references?: unknown; referenceSpans?: unknown; attachments?: unknown }
	| { type: 'attachment'; id?: string }
	| { type: 'stop'; sessionId?: string }
	| { type: 'stopTasks'; tasks?: unknown; sessionId?: string; all?: boolean }
	| { type: 'resumeTask'; id?: string; sessionId?: string }
	| { type: 'approve'; id?: string; decision?: string }
	| { type: 'answer'; id?: string; answers?: unknown; manual?: unknown }
	| { type: 'newSession' }
	| { type: 'resetTodos'; sessionId?: string }
	| { type: 'switchSession'; id?: string }
	| { type: 'renameSession'; id?: string }
	| { type: 'deleteSession'; id?: string }
	| { type: 'forkSession'; id?: string }
	| { type: 'reconnectLocal' }
	| { type: 'setHistoryScope'; scope?: string }
	| { type: 'openSubagent'; id?: string }
	| { type: 'closeSubagent' }
	| { type: 'openTaskGraph' }
	| { type: 'closeTaskGraph' }
	| { type: 'search'; query?: string }
	| { type: 'loadOlder'; before?: number; sessionId?: string }
	| { type: 'rebuildSummary'; sessionId?: string }
	| { type: 'mentionQuery'; id?: string; kind?: string; query?: string }
	| { type: 'openSettings' }
	| { type: 'configureModel' }
	| { type: 'resume' }
	| { type: 'openUrl'; url?: string }
	| { type: 'openReference'; reference?: unknown; path?: string; kind?: string; start?: number; end?: number; sessionId?: string }
	| { type: 'openPastedText'; id?: string; sessionId?: string; turn?: number; index?: number }
	| { type: 'copy'; text?: string }
	| { type: 'fork'; turn?: number }
	| { type: 'regenerate'; turn?: number }
	| { type: 'editPrompt'; turn?: number; text?: string; restoreFiles?: boolean; references?: unknown; referenceSpans?: unknown }
	| { type: 'deleteMessages'; sessionId?: string; turn?: number }
	| { type: 'generate'; trigger?: string; text?: string }
	| { type: 'setSwipe'; turn?: number; index?: number }
	| { type: 'setMode'; mode?: string }
	| { type: 'previewPlan'; name?: string; relative?: string; sessionId?: string; model?: string; mode?: string }
	| { type: 'buildPlan'; name?: string; relative?: string; sessionId?: string; model?: string; mode?: string }
	| { type: 'setApproval'; approval?: string }
	| { type: 'setSandboxMode'; sandboxMode?: string }
	| { type: 'setReasoningEffort'; effort?: string }
	| { type: 'setContextWindow'; window?: number }
	| { type: 'setModel'; model?: string }
	| { type: 'review' }
	| { type: 'keepAll' }
	| { type: 'undoAll' }
	| { type: 'openFile'; path?: string };

export type ChatHostMessage = {
	type: string;
	[key: string]: any;
};

export function isChatGuestMessage(value: unknown): value is ChatGuestMessage {
	return Boolean(value) && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}
