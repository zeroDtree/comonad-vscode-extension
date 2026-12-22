// SPDX-License-Identifier: AGPL-3.0-only
/**
 * OpenRouter: an OpenAI-compatible gateway over a large public catalog. Its model ids
 * carry slashes and sometimes a colon suffix; the model ref grammar only splits at the
 * provider separator, so those ids survive unchanged. Attribution headers are optional
 * but recommended by OpenRouter.
 */
import type { ProviderDefinition } from '../../config/schema';

export const openrouterProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'openrouter',
	keyEnv: 'OPENROUTER_API_KEY',
	baseURL: 'https://openrouter.ai/api/v1',
	wires: {
		'chat-completions': {
			protocol: 'openai-chat',
			headers: {
				'HTTP-Referer': 'https://github.com/zeroDtree/comonad-vscode-extension',
				'X-OpenRouter-Title': 'Comonad',
			},
		},
	},
	defaultWire: 'chat-completions',
};
