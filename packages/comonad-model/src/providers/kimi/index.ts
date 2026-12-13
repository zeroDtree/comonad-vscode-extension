// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Kimi / Moonshot: OpenAI-compatible chat with its own thinking controls. K3 accepts the
 * shared `reasoning_effort` ladder but always thinks; K2.7 Code only accepts thinking
 * enabled; K2.6 still supports turning it off through the `thinking` object.
 */
import type { ProviderDefinition } from '../../config/schema';

function kimiReasoning(body: Record<string, unknown>): void {
	const model = typeof body.model === 'string' ? body.model : '';
	const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined;
	if (model.startsWith('kimi-k3')) {
		// K3 is always in thinking mode. Its ladder is low/high/max; Auto keeps the
		// provider default, while an explicit Off becomes the shallowest level.
		const disabled =
			body.thinking !== null &&
			typeof body.thinking === 'object' &&
			(body.thinking as { type?: unknown }).type === 'disabled';
		delete body.thinking;
		if (effort === 'medium') {
			body.reasoning_effort = 'high';
		} else if (effort === 'xhigh') {
			body.reasoning_effort = 'max';
		} else if (disabled || effort === 'none') {
			body.reasoning_effort = 'low';
		} else if (effort) {
			body.reasoning_effort = effort;
		}
		return;
	}
	if (model.startsWith('kimi-k2.7-code')) {
		// K2.7 Code only supports thinking enabled; it has no effort ladder.
		delete body.reasoning_effort;
		body.thinking = { type: 'enabled' };
		return;
	}
	if (model.startsWith('kimi-k2.6')) {
		// K2.6 switches through `thinking`; a reasoning-effort field is not part of its wire.
		delete body.reasoning_effort;
	}
}

export const kimiProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'kimi',
	keyEnv: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
	baseURL: 'https://api.moonshot.cn/v1',
	wires: {
		'chat-completions': {
			protocol: 'openai-chat',
			options: { thinkingOff: 'thinking', includeUsage: true },
		},
	},
	defaultWire: 'chat-completions',
	modelCatalog: [
		{ id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', contextWindow: 1_048_576 },
		{ id: 'kimi-k3.1-pro-highspeed', label: 'Kimi K3.1 Pro Highspeed', contextWindow: 1_048_576 },
		{ id: 'kimi-k3', label: 'Kimi K3', contextWindow: 1_048_576 },
	],
	requestHooks: [(body) => kimiReasoning(body)],
};
