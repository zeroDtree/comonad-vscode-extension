// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Xiaomi MiMo: OpenAI-compatible chat. Thinking is a boolean-style `thinking` object,
 * not an effort ladder, so the shared `reasoning_effort` field is removed before the
 * request leaves. The Token Plan uses a different org-specific base; an instance can
 * override `base` without changing this definition.
 */
import type { ProviderDefinition } from '../../config/schema';

function mimoReasoning(body: Record<string, unknown>): void {
	delete body.reasoning_effort;
}

export const mimoProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'mimo',
	keyEnv: 'MIMO_API_KEY',
	baseURL: 'https://api.xiaomimimo.com/v1',
	wires: {
		'chat-completions': { protocol: 'openai-chat', options: { thinkingOff: 'thinking' } },
	},
	defaultWire: 'chat-completions',
	modelCatalog: [
		{ id: 'mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', contextWindow: 1_048_576, maxOutput: 131_072 },
		{ id: 'mimo-v2.6-flash', label: 'MiMo-V2.6-Flash', contextWindow: 1_048_576, maxOutput: 131_072 },
		{ id: 'mimo-v2.6-pro-ultraspeed', label: 'MiMo-V2.6-Pro-UltraSpeed', contextWindow: 1_048_576, maxOutput: 131_072 },
	],
	modelRules: { skip: 'asr|tts|embedding' },
	requestHooks: [(body) => mimoReasoning(body)],
};
