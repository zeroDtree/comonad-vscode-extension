// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Qwen / Alibaba DashScope, on the OpenAI-compatible endpoint. Thinking is controlled by
 * `enable_thinking` rather than an effort ladder; the hook turns the shared choice into
 * that switch. The classic DashScope origin is the default; a workspace-specific
 * `{WorkspaceId}.{region}.maas.aliyuncs.com` base can be set per instance.
 */
import type { ProviderDefinition } from '../../config/schema';

function qwenReasoning(body: Record<string, unknown>): void {
	const model = typeof body.model === 'string' ? body.model : '';
	const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined;
	const disabled =
		body.thinking !== null &&
		typeof body.thinking === 'object' &&
		(body.thinking as { type?: unknown }).type === 'disabled';
	delete body.reasoning_effort;
	delete body.thinking;
	if (model.includes('omni')) {
		// Qwen Omni accepts the standard effort ladder; Off still maps to its switch.
		if (effort) {
			body.reasoning_effort = effort;
		} else if (disabled) {
			body.enable_thinking = false;
		}
		return;
	}
	if (disabled || effort === 'none') {
		body.enable_thinking = false;
	} else if (effort !== undefined) {
		body.enable_thinking = true;
	}
}

export const qwenProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'qwen',
	keyEnv: 'DASHSCOPE_API_KEY',
	baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
	wires: {
		'chat-completions': {
			protocol: 'openai-chat',
			options: { thinkingOff: 'thinking', includeUsage: true },
		},
	},
	defaultWire: 'chat-completions',
	// The compatible listing also contains embedding, speech, image and video models.
	modelRules: { skip: 'embedding|tts|asr|ocr|image|video|wanx|rerank|caption|audio' },
	requestHooks: [(body) => qwenReasoning(body)],
};
