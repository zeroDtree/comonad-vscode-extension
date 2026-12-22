// SPDX-License-Identifier: AGPL-3.0-only
/**
 * GLM / Zhipu: OpenAI-compatible chat at the V4 endpoints. Its thinking models can be
 * always-on, so the request hook normalizes the shared effort ladder to the values the
 * current models accept. The platform does not publish a stable model-list endpoint, so
 * the catalog is the fallback when `/models` cannot answer.
 */
import type { ProviderDefinition } from '../../config/schema';

function glmReasoning(body: Record<string, unknown>): void {
	const model = typeof body.model === 'string' ? body.model : '';
	const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined;
	if (effort === 'medium') {
		body.reasoning_effort = 'high';
	} else if (effort === 'xhigh') {
		body.reasoning_effort = 'max';
	}
	// GLM-5.3/5.4 always think; `thinking: disabled` is rejected. An explicit Off becomes
	// the shallowest supported level; Auto leaves the provider default alone.
	if (model.startsWith('glm-5.3') || model.startsWith('glm-5.4')) {
		const disabled =
			body.thinking !== null &&
			typeof body.thinking === 'object' &&
			(body.thinking as { type?: unknown }).type === 'disabled';
		delete body.thinking;
		if (!body.reasoning_effort || body.reasoning_effort === 'none') {
			if (disabled) {
				body.reasoning_effort = 'low';
			}
		}
	}
}

export const glmProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'glm',
	keyEnv: ['ZAI_API_KEY', 'ZHIPUAI_API_KEY', 'GLM_API_KEY'],
	baseURL: 'https://open.bigmodel.cn/api/paas/v4',
	wires: {
		'chat-completions': { protocol: 'openai-chat', options: { thinkingOff: 'thinking' } },
	},
	defaultWire: 'chat-completions',
	modelCatalog: [
		{ id: 'glm-5.4', label: 'GLM-5.4', contextWindow: 1_048_576, maxOutput: 131_072 },
		{ id: 'glm-5.3', label: 'GLM-5.3', contextWindow: 1_048_576, maxOutput: 131_072 },
		{ id: 'glm-5.3-flash', label: 'GLM-5.3 Flash', contextWindow: 1_048_576, maxOutput: 131_072 },
	],
	requestHooks: [(body) => glmReasoning(body)],
};
