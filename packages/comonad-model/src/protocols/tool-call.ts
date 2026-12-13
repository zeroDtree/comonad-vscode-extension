// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The trust boundary's first line: a tool call is model output, so its identity and its
 * arguments are checked before anything upstream treats them as facts. Protocols mark a
 * bad call instead of throwing — one malformed call must not kill an otherwise useful
 * stream — and the host turns the mark into a rejection the model can retry.
 */
import type { ToolCall } from '../types';

/** Arguments as a JSON object, or the reason they are not one. Empty text is not `{}`. */
export function parseArguments(raw: string): { value?: Record<string, unknown>; error?: string } {
	const text = raw.trim();
	if (!text) {
		return { error: 'empty arguments' };
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return { error: error instanceof Error ? error.message : 'invalid JSON' };
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return { error: 'arguments are not a JSON object' };
	}
	return { value: value as Record<string, unknown> };
}

/** A call that cannot run, annotated rather than thrown. */
export function validateToolCall(call: ToolCall): ToolCall {
	if (!call.id.trim()) {
		return { ...call, invalid: 'tool call has no id' };
	}
	if (!call.name.trim()) {
		return { ...call, invalid: 'tool call has no name' };
	}
	const parsed = parseArguments(call.arguments);
	if (!parsed.value) {
		return { ...call, invalid: `arguments are not a JSON object: ${parsed.error}` };
	}
	return call;
}
