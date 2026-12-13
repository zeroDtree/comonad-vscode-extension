// SPDX-License-Identifier: AGPL-3.0-only
/**
 * OpenCode Go: one account, several API families. Its catalog names the family each model
 * speaks (`claude-*` → `messages`, `deepseek-*` → `chat-completions`), so the wire follows
 * the model, not the vendor: chat and models live at independent paths, and the Messages
 * wire shares the same origin and key. Every request also carries the session header from
 * the invocation context. The origin defaults to opencode.ai and stays per-connection (an
 * instance may point `base` elsewhere); only the paths are the vendor's.
 */
import type { ProviderDefinition } from '../../config/schema';

export const opencodeGoProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'opencode-go',
	keyEnv: 'OPENCODE_API_KEY',
	baseURL: 'https://opencode.ai',
	familyOrder: ['chat-completions', 'messages'],
	routeFromCatalog: true,
	defaultWire: 'chat-completions',
	wires: {
		'chat-completions': {
			protocol: 'openai-chat',
			chatPath: '/inference/go/openai/v1/chat/completions',
			modelsPath: '/inference/go/v1/models',
			options: { includeUsage: true, topEffort: 'max' },
		},
		messages: {
			protocol: 'anthropic-messages',
			chatPath: '/inference/go/anthropic/v1/messages',
			modelsPath: '/inference/go/v1/models',
			// The gateway authenticates with the same OpenCode key, as a bearer token; the
			// Messages protocol's default `x-api-key` header would not be recognized.
			auth: { kind: 'bearer' },
			headers: { 'anthropic-version': '2026-10-21' },
			options: { promptCaching: 'auto', promptCacheTtl: '5m', topEffort: 'max' },
		},
	},
	headerHooks: [
		(headers, ctx) => {
			const session = ctx.attributes?.sessionId ?? ctx.conversationId;
			if (session !== undefined && session !== '') {
				headers['x-opencode-session'] = String(session);
			}
		},
	],
};
