// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { customProvider } from '../src/providers/custom';
import { deepseekProvider } from '../src/providers/deepseek';
import { glmProvider } from '../src/providers/glm';
import { SKIP_SIGNATURE, demandsSignature, googleSignatures } from '../src/providers/google';
import { kimiProvider } from '../src/providers/kimi';
import { mimoProvider } from '../src/providers/mimo';
import { openaiProvider } from '../src/providers/openai';
import { opencodeGoProvider } from '../src/providers/opencode-go';
import { openrouterProvider } from '../src/providers/openrouter';
import { qwenProvider } from '../src/providers/qwen';
import type { InvocationContext } from '../src/types';

const ctx: InvocationContext = {
	conversationId: 's1',
	turnId: 's1:1',
	requestId: 'r1',
	signal: new AbortController().signal,
	attributes: { sessionId: 'sess-42', kind: 'chat' },
};

suite('provider request hooks', () => {
	test('OpenAI stamps the session id as the prompt cache key', () => {
		const body: Record<string, unknown> = {};
		openaiProvider.requestHooks?.[0]?.(body, undefined as never, ctx);
		assert.strictEqual(body.prompt_cache_key, 's1');
	});
});

suite('google signatures', () => {
	test('Gemini 3 and later demand one; 2.5 does not', () => {
		assert.ok(demandsSignature('gemini-3.8-flash'));
		assert.ok(demandsSignature('models/gemini-4-pro'));
		assert.ok(!demandsSignature('gemini-2.5-pro'));
		assert.ok(!demandsSignature('deepseek-chat'));
	});

	test('a history call without a signature gets the bypass', () => {
		const body = {
			model: 'gemini-3.8-flash',
			messages: [
				{ role: 'user', content: 'go' },
				{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
			],
		};
		googleSignatures(body, undefined as never, ctx);
		const calls = (body.messages[1] as { tool_calls: { extra_content?: unknown }[] }).tool_calls;
		assert.deepStrictEqual(calls[0]?.extra_content, SKIP_SIGNATURE);
	});

	test('a signature the call already carries is left alone', () => {
		const own = { google: { thought_signature: 'mine' } };
		const body = {
			model: 'gemini-3.8-flash',
			messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 't', arguments: '{}' }, extra_content: own }] }],
		};
		googleSignatures(body, undefined as never, ctx);
		const calls = (body.messages[0] as { tool_calls: { extra_content?: unknown }[] }).tool_calls;
		assert.strictEqual(calls[0]?.extra_content, own);
	});

	test('a model that never demanded one keeps its calls bare', () => {
		const body = {
			model: 'gemini-2.5-flash',
			messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 't', arguments: '{}' } }] }],
		};
		googleSignatures(body, undefined as never, ctx);
		const calls = (body.messages[0] as { tool_calls: { extra_content?: unknown }[] }).tool_calls;
		assert.strictEqual(calls[0]?.extra_content, undefined);
	});
});

suite('opencode-go session header', () => {
	test('the header carries the invocation session', () => {
		const headers: Record<string, string> = {};
		opencodeGoProvider.headerHooks?.[0]?.(headers, ctx);
		assert.strictEqual(headers['x-opencode-session'], 'sess-42');
	});

	test('a detached call falls back to the conversation', () => {
		const headers: Record<string, string> = {};
		opencodeGoProvider.headerHooks?.[0]?.(headers, { ...ctx, attributes: undefined });
		assert.strictEqual(headers['x-opencode-session'], 's1');
	});
});

suite('vendor data', () => {
	test('deepseek switches thinking off through its own field and prices its models', () => {
		assert.deepStrictEqual(deepseekProvider.wires['chat-completions']?.options?.thinkingOff, 'thinking');
		assert.strictEqual(deepseekProvider.modelCatalog?.length, 2);
		assert.strictEqual(deepseekProvider.modelCatalog?.[0]?.pricing?.cachedInPerM, 0.006);
	});

	test('the custom vendor contributes wires but no defaults', () => {
		assert.deepStrictEqual(Object.keys(customProvider.wires).sort(), ['chat-completions', 'generate-content', 'messages']);
		assert.strictEqual(customProvider.defaultWire, 'chat-completions');
		assert.strictEqual(customProvider.baseURL, undefined);
	});

	test('opencode-go ships the console origin and its key env', () => {
		assert.strictEqual(opencodeGoProvider.baseURL, 'https://opencode.ai');
		assert.strictEqual(opencodeGoProvider.keyEnv, 'OPENCODE_API_KEY');
	});

	test('opencode-go speaks both families from one origin', () => {
		assert.deepStrictEqual(Object.keys(opencodeGoProvider.wires).sort(), ['chat-completions', 'messages']);
		assert.strictEqual(opencodeGoProvider.wires.messages?.protocol, 'anthropic-messages');
		assert.strictEqual(opencodeGoProvider.wires.messages?.chatPath, '/inference/go/anthropic/v1/messages');
		assert.strictEqual(opencodeGoProvider.wires['chat-completions']?.protocol, 'openai-chat');
		assert.strictEqual(opencodeGoProvider.defaultWire, 'chat-completions');
	});

	test('the new OpenAI-compatible providers carry their origins and key envs', () => {
		assert.strictEqual(glmProvider.baseURL, 'https://open.bigmodel.cn/api/paas/v4');
		assert.deepStrictEqual(glmProvider.keyEnv, ['ZAI_API_KEY', 'ZHIPUAI_API_KEY', 'GLM_API_KEY']);
		assert.strictEqual(kimiProvider.baseURL, 'https://api.moonshot.cn/v1');
		assert.deepStrictEqual(kimiProvider.keyEnv, ['MOONSHOT_API_KEY', 'KIMI_API_KEY']);
		assert.strictEqual(mimoProvider.baseURL, 'https://api.xiaomimimo.com/v1');
		assert.strictEqual(mimoProvider.keyEnv, 'MIMO_API_KEY');
		assert.strictEqual(openrouterProvider.baseURL, 'https://openrouter.ai/api/v1');
		assert.strictEqual(openrouterProvider.wires['chat-completions']?.headers?.['X-OpenRouter-Title'], 'Comonad');
		assert.strictEqual(qwenProvider.baseURL, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
		assert.strictEqual(qwenProvider.keyEnv, 'DASHSCOPE_API_KEY');
	});

	test('GLM normalizes its always-on thinking models', () => {
		const hook = glmProvider.requestHooks?.[0]!;
		const medium: Record<string, unknown> = {
			model: 'glm-5.3',
			reasoning_effort: 'medium',
			thinking: { type: 'disabled' },
		};
		hook(medium, undefined as never, ctx);
		assert.strictEqual(medium.reasoning_effort, 'high');
		assert.ok(!('thinking' in medium));
		const off: Record<string, unknown> = { model: 'glm-5.4', thinking: { type: 'disabled' } };
		hook(off, undefined as never, ctx);
		assert.strictEqual(off.reasoning_effort, 'low');
		const older: Record<string, unknown> = { model: 'glm-5.2', thinking: { type: 'disabled' } };
		hook(older, undefined as never, ctx);
		assert.deepStrictEqual(older.thinking, { type: 'disabled' }, 'older GLM can still turn thinking off');
	});

	test('Kimi separates K3 effort from K2 thinking', () => {
		const hook = kimiProvider.requestHooks?.[0]!;
		const k3: Record<string, unknown> = {
			model: 'kimi-k3.1-pro',
			reasoning_effort: 'medium',
			thinking: { type: 'disabled' },
		};
		hook(k3, undefined as never, ctx);
		assert.strictEqual(k3.reasoning_effort, 'high');
		assert.ok(!('thinking' in k3));
		const k3Auto: Record<string, unknown> = { model: 'kimi-k3' };
		hook(k3Auto, undefined as never, ctx);
		assert.ok(!('reasoning_effort' in k3Auto), 'Auto keeps the provider default');
		const k27: Record<string, unknown> = {
			model: 'kimi-k2.7-code',
			reasoning_effort: 'low',
			thinking: { type: 'disabled' },
		};
		hook(k27, undefined as never, ctx);
		assert.ok(!('reasoning_effort' in k27));
		assert.deepStrictEqual(k27.thinking, { type: 'enabled' });
		const k26: Record<string, unknown> = { model: 'kimi-k2.6', reasoning_effort: 'low', thinking: { type: 'disabled' } };
		hook(k26, undefined as never, ctx);
		assert.ok(!('reasoning_effort' in k26));
		assert.deepStrictEqual(k26.thinking, { type: 'disabled' });
	});

	test('MiMo drops the effort ladder and keeps its thinking switch', () => {
		const hook = mimoProvider.requestHooks?.[0]!;
		const body: Record<string, unknown> = { model: 'mimo-v2.6-pro', reasoning_effort: 'high', thinking: { type: 'disabled' } };
		hook(body, undefined as never, ctx);
		assert.ok(!('reasoning_effort' in body));
		assert.deepStrictEqual(body.thinking, { type: 'disabled' });
	});

	test('Qwen maps effort to enable_thinking, except Omni', () => {
		const hook = qwenProvider.requestHooks?.[0]!;
		const high: Record<string, unknown> = { model: 'qwen4-max', reasoning_effort: 'high' };
		hook(high, undefined as never, ctx);
		assert.strictEqual(high.enable_thinking, true);
		assert.ok(!('reasoning_effort' in high));
		const off: Record<string, unknown> = { model: 'qwen3.8-flash', thinking: { type: 'disabled' } };
		hook(off, undefined as never, ctx);
		assert.strictEqual(off.enable_thinking, false);
		const omni: Record<string, unknown> = { model: 'qwen3.8-omni-flash', reasoning_effort: 'high' };
		hook(omni, undefined as never, ctx);
		assert.strictEqual(omni.reasoning_effort, 'high');
		assert.ok(!('enable_thinking' in omni));
	});

	test('openai is the reference vendor; google carries its rules as data', () => {
		assert.strictEqual(openaiProvider.baseURL, 'https://api.openai.com/v1');
		assert.ok(openaiProvider.modelRules === undefined);
		assert.strictEqual(deepseekProvider.modelRules === undefined, true);
	});
});
