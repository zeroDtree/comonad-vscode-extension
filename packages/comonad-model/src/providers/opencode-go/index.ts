// SPDX-License-Identifier: AGPL-3.0-only
/**
 * OpenCode Go: speaks openai-chat at its own paths — chat and models live at independent
 * locations, not a `/models` suffix of the chat URL — and stamps every request with the
 * session header from the invocation context. The origin defaults to opencode.ai and stays
 * per-connection (an instance may point `base` elsewhere); only the paths are the vendor's.
 */
import type { ProviderDefinition } from '../../config/schema';

export const opencodeGoProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'opencode-go',
	protocol: 'openai-chat',
	keyEnv: 'OPENCODE_API_KEY',
	defaults: {
		baseURL: 'https://opencode.ai',
		chatPath: '/inference/go/openai/v1/chat/completions',
		modelsPath: '/inference/go/v1/models',
		options: { includeUsage: true },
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
