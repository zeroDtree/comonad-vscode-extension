// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import type { PromptBlock } from './blocks';
import type { Message, ToolSpec } from './types';

/** A stable, privacy-preserving fingerprint of one request's cacheable prefix. */
export interface CacheFingerprint {
	system: string;
	tools: string;
	blocks: { id: string; hash: string }[];
	messages: { hash: string; role: string }[];
}

function digest(value: string): string {
	return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** The parts of a message that reach the wire; `at` is local bookkeeping and must not count. */
function messageProjection(message: Message): string {
	return JSON.stringify({
		role: message.role,
		content: message.content,
		reasoning: message.reasoning,
		toolCallId: message.toolCallId,
		toolCalls: (message.toolCalls ?? []).map((call) => [call.id, call.name, call.arguments]),
		attachments: (message.attachments ?? []).map((part) =>
			part.kind === 'text'
				? ['text', part.source?.path ?? '', part.text]
				: [part.kind, 'id' in part ? part.id : ''],
		),
	});
}

export function cacheFingerprint(input: {
	system: string;
	tools: readonly Pick<ToolSpec, 'name' | 'description' | 'parameters'>[];
	blocks: readonly PromptBlock[];
	messages: readonly Message[];
}): CacheFingerprint {
	return {
		system: digest(input.system),
		tools: digest(JSON.stringify(input.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		})))),
		blocks: input.blocks
			.filter((block) => block.placement !== 'runtime')
			.map((block) => ({ id: block.id, hash: digest(block.text) })),
		messages: input.messages.map((message) => ({ hash: digest(messageProjection(message)), role: message.role })),
	};
}

/**
 * The first difference between two request prefixes, in the order a provider would notice it.
 * A pure extension of the previous prefix is the expected case for a new turn; a 0 cache read
 * there points at the provider, route or TTL, not at the prompt.
 */
export function firstCacheChange(previous: CacheFingerprint, next: CacheFingerprint): string {
	const before = new Map(previous.blocks.map((block) => [block.id, block.hash]));
	for (const block of next.blocks) {
		if (before.get(block.id) !== block.hash) {
			return `system block ${block.id} changed`;
		}
	}
	if (previous.blocks.length !== next.blocks.length) {
		return 'system blocks changed';
	}
	if (previous.system !== next.system) {
		return 'system changed';
	}
	if (previous.tools !== next.tools) {
		return 'tool definitions changed';
	}
	const common = Math.min(previous.messages.length, next.messages.length);
	for (let index = 0; index < common; index += 1) {
		if (previous.messages[index]?.hash !== next.messages[index]?.hash) {
			return `message ${index} (${next.messages[index]?.role ?? 'unknown'}) changed`;
		}
	}
	if (next.messages.length > previous.messages.length) {
		return 'prefix unchanged (+new messages)';
	}
	if (next.messages.length < previous.messages.length) {
		return `messages shortened (${previous.messages.length} -> ${next.messages.length})`;
	}
	return 'prefix unchanged (provider/route/TTL miss)';
}
