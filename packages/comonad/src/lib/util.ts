// SPDX-License-Identifier: AGPL-3.0-only
import type { Message, TodoItem, ToolCall } from './types';

/** Tiny shared helpers. Pure module. */

export function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Renders a todo list for prompts and tool output. */
export function formatTodos(items: TodoItem[]): string {
	if (items.length === 0) {
		return '(todo list cleared)';
	}
	const mark = (status: TodoItem['status']) => (status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : '[ ]');
	return items.map((item) => `${mark(item.status)} ${item.text}`).join('\n');
}

/** Bounds for a todo list read from a model call or a hand-edited transcript. */
const MAX_TODOS = 50;
const MAX_TODO_TEXT = 200;

/**
 * Normalizes a todo list from untrusted input: the tool arguments of a model call, or a transcript
 * read back from disk. `undefined` means "not a usable list"; `[]` is the valid empty list a
 * `todo_write` uses to clear itself. A non-empty input whose every entry was dropped is unusable
 * too, so it cannot silently clear the list the chat still shows.
 */
export function sanitizeTodos(value: unknown): TodoItem[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const items: TodoItem[] = [];
	for (const entry of value) {
		if (items.length >= MAX_TODOS) {
			break;
		}
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const record = entry as { text?: unknown; status?: unknown };
		const text = typeof record.text === 'string' ? record.text.replace(/\s+/g, ' ').trim() : '';
		if (!text) {
			continue;
		}
		const status =
			record.status === 'completed' || record.status === 'in_progress' ? record.status : 'pending';
		items.push({
			text: text.length > MAX_TODO_TEXT ? `${text.slice(0, MAX_TODO_TEXT)}…` : text,
			status,
		});
	}
	return items.length || value.length === 0 ? items : undefined;
}

/**
 * The todo list a transcript ends with: the last `todo_write` call that actually ran. A call with
 * no result (still running, or cut off by a reload), an error result, or a stopped result proved
 * nothing and is skipped in favour of the previous one. The transcript is what a reload still has,
 * so this is how the footer list comes back after the extension host restarts.
 */
export function todosFromTranscript(transcript: readonly Message[], from = 0): TodoItem[] | undefined {
	// `from` is an explicit list reset boundary: only calls at or after it may define the list.
	const start = Math.max(0, Math.min(from, transcript.length));
	// Match results to the call in the batch immediately before them, not by id alone: providers
	// that omit ids get `call_0`, `call_1`… again in every round, so a global id map would let a
	// later round's result answer an earlier round's call.
	const results = new Map<ToolCall, string>();
	let batch: ToolCall[] = [];
	for (let index = start; index < transcript.length; index += 1) {
		const message = transcript[index]!;
		if (message.role === 'assistant') {
			batch = message.toolCalls ?? [];
			continue;
		}
		if (message.role === 'user') {
			batch = [];
			continue;
		}
		if (message.role === 'tool' && message.toolCallId) {
			const call = batch.find((candidate) => candidate.id === message.toolCallId);
			if (call) {
				results.set(call, message.content ?? '');
			}
		}
	}
	for (let index = transcript.length - 1; index >= start; index -= 1) {
		const message = transcript[index];
		if (message.role !== 'assistant' || !message.toolCalls?.length) {
			continue;
		}
		for (let callIndex = message.toolCalls.length - 1; callIndex >= 0; callIndex -= 1) {
			const call = message.toolCalls[callIndex];
			if (call.name !== 'todo_write' || !call.id) {
				continue;
			}
			const result = results.get(call);
			if (result === undefined || result.startsWith('Error:') || result.startsWith('Stopped by the user.')) {
				continue;
			}
			try {
				const parsed = JSON.parse(call.arguments) as { items?: unknown };
				const items = sanitizeTodos(parsed?.items);
				if (items) {
					return items;
				}
			} catch {
				// A hand-edited or truncated call proves nothing; keep looking for an earlier one.
			}
		}
	}
	return undefined;
}

/** Clips text to `limit` characters, trimming carriage returns first. */
export function clip(text: string, limit: number): string {
	const clean = text.replaceAll('\r', '').trim();
	return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

export function safeParse(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return {};
	}
}

export function lastAssistant<T extends { role: string }>(messages: readonly T[]): T | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role === 'assistant') {
			return message;
		}
	}
	return undefined;
}

/**
 * The index of the assistant's last full reply: a message with text and no tool call hanging off it.
 * A turn that ended in a call has no reply of its own, so this is what a swipe or a continue means by
 * "the last thing the model said".
 */
export function lastReplyIndex(messages: readonly Message[]): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message && message.role === 'assistant' && !message.toolCalls?.length && message.content.trim()) {
			return index;
		}
	}
	return -1;
}

/** Human label for a tool call's most telling argument, used in previews. */
export function preview(args: string, limit = 120): string {
	const parsed = safeParse(args) as Record<string, unknown>;
	const value = parsed.command ?? parsed.path ?? parsed.url ?? parsed.query ?? parsed.prompt ?? args;
	return clip(typeof value === 'string' ? value : args, limit);
}
