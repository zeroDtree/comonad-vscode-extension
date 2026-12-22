// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Custom: the blank openai-chat vendor for a user-defined endpoint. Everything — base URL,
 * key, paths, options — comes from the provider instance; the vendor contributes nothing
 * but the wire it speaks.
 */
import type { ProviderDefinition } from '../../config/schema';

export const customProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'custom',
	// A custom endpoint may speak any wire the build supports; the entry pins one with
	// `wire`, and the catalog family selects it when the endpoint publishes families.
	wires: {
		'chat-completions': { protocol: 'openai-chat' },
		messages: { protocol: 'anthropic-messages' },
		'generate-content': { protocol: 'gemini' },
	},
	defaultWire: 'chat-completions',
	familyOrder: ['chat-completions', 'messages', 'generate-content'],
	// A gateway may publish `api` families; a plain endpoint that does not is unaffected.
	routeFromCatalog: true,
};
