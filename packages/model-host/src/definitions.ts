// SPDX-License-Identifier: AGPL-3.0-only
import {
	anthropicMessagesProtocol,
	anthropicProvider,
	customProvider,
	deepseekProvider,
	geminiProtocol,
	glmProvider,
	googleProvider,
	kimiProvider,
	mimoProvider,
	openaiChatProtocol,
	openaiProvider,
	opencodeGoProvider,
	openrouterProvider,
	qwenProvider,
	type ProtocolDefinition,
	type ProviderDefinition,
} from '@comonad/model';

export const MODEL_PROTOCOLS: ProtocolDefinition[] = [
	openaiChatProtocol,
	anthropicMessagesProtocol,
	geminiProtocol,
];

export const MODEL_DEFINITIONS: ProviderDefinition[] = [
	deepseekProvider,
	openaiProvider,
	opencodeGoProvider,
	googleProvider,
	anthropicProvider,
	glmProvider,
	kimiProvider,
	mimoProvider,
	openrouterProvider,
	qwenProvider,
	customProvider,
];

const LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	custom: 'Custom',
	deepseek: 'DeepSeek',
	glm: 'GLM',
	google: 'Google',
	kimi: 'Kimi',
	mimo: 'MiMo',
	openai: 'OpenAI',
	'opencode-go': 'OpenCode Go',
	openrouter: 'OpenRouter',
	qwen: 'Qwen',
};

export function providerLabel(id: string): string {
	const known = LABELS[id];
	if (known) {
		return known;
	}
	if (!id) {
		return '';
	}
	const humanized = id.replace(/-/g, ' ');
	return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}
