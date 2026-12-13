// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The trust boundary: a tool call is model output. These tests pin the three places that
 * must agree — the protocol marks a malformed call, the policy refuses it, the executor
 * validates again — so a bad call can never run or poison the transcript.
 */
import * as assert from 'node:assert';
import { toAnthropicMessages, toOpenAiMessages, validateToolCall } from '@comonad/model';
import { issueAuthorization } from '../lib/authorization';
import { evaluatePolicy, type PolicyInput } from '../lib/policy';
import { DEFAULT_SANDBOX_MODE } from '../lib/sandbox';
import { validateToolArguments } from '../lib/tool-schema';
import { objectSchema, type SessionPolicy, type ToolCall, type ToolContext, type ToolSpec } from '../lib/types';
import { createTestKernel } from './harness';

const readTool: ToolSpec = {
	name: 'grep_files',
	description: '',
	parameters: objectSchema(
		{
			pattern: { type: 'string' },
			path: { type: 'string' },
			max: { type: 'integer', minimum: 1 },
		},
		['pattern'],
	),
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: true,
	execute: async () => 'ran',
};

const policy = (patch: Partial<SessionPolicy> = {}): SessionPolicy => ({
	workMode: 'sw',
	approval: 'universal_accept',
	dangerousCommands: 'ask',
	approvalResponse: 'ask',
	network: false,
	sandboxMode: DEFAULT_SANDBOX_MODE,
	workingDirectory: '/tmp/workspace',
	commandTimeout: 60,
	commandTimeoutOverride: false,
	denyReadPaths: [],
	model: 'auto',
	...patch,
});

const input = (calls: ToolCall[], patch: Partial<PolicyInput> = {}): PolicyInput => ({
	calls,
	lookup: (name) => (name === readTool.name ? readTool : undefined),
	policy: policy(),
	rules: { allow: [], ask: [], deny: [] },
	env: { sandbox: 'bwrap' },
	toolsEnabled: true,
	toolEnabled: () => true,
	...patch,
});

const call = (id: string, args: string, extra: Partial<ToolCall> = {}): ToolCall => ({
	id,
	name: 'grep_files',
	arguments: args,
	...extra,
});

suite('tool schema validation', () => {
	test('a missing required field names the field', () => {
		const check = validateToolArguments(readTool.parameters, {});
		assert.strictEqual(check.ok, false);
		assert.match(check.ok ? '' : check.reason, /pattern is required/);
	});

	test('a wrong type and a violated bound are reported', () => {
		const wrong = validateToolArguments(readTool.parameters, { pattern: 42 });
		assert.strictEqual(wrong.ok, false);
		assert.match(wrong.ok ? '' : wrong.reason, /pattern must be string/);
		const bounded = validateToolArguments(readTool.parameters, { pattern: 'x', max: 0 });
		assert.strictEqual(bounded.ok, false);
		assert.match(bounded.ok ? '' : bounded.reason, /max must be >= 1/);
	});

	test('a valid call passes', () => {
		assert.deepStrictEqual(validateToolArguments(readTool.parameters, { pattern: 'needle', path: 'src' }), { ok: true });
	});

	test('an undeclared property is refused when additionalProperties is false', () => {
		const check = validateToolArguments(readTool.parameters, { pattern: 'x', nope: true });
		assert.strictEqual(check.ok, false);
		assert.match(check.ok ? '' : check.reason, /nope is not a declared property/);
	});

	test('nested objects and arrays are walked', () => {
		const schema = objectSchema(
			{
				edits: {
					type: 'array',
					items: objectSchema({ path: { type: 'string' } }, ['path']),
				},
			},
			['edits'],
		);
		const check = validateToolArguments(schema, { edits: [{ path: 'a' }, {}] });
		assert.strictEqual(check.ok, false);
		assert.match(check.ok ? '' : check.reason, /edits\[1\]\.path is required/);
	});
});

suite('protocol validation', () => {
	test('empty arguments are malformed, not {}', () => {
		const marked = validateToolCall({ id: 'c1', name: 'grep_files', arguments: '' });
		assert.match(marked.invalid ?? '', /empty arguments/);
	});

	test('non-object arguments are malformed', () => {
		assert.match(validateToolCall({ id: 'c1', name: 'grep_files', arguments: '[1]' }).invalid ?? '', /not a JSON object/);
		assert.match(validateToolCall({ id: 'c1', name: 'grep_files', arguments: '{oops' }).invalid ?? '', /JSON/);
	});

	test('a well-formed call carries no mark', () => {
		assert.strictEqual(validateToolCall({ id: 'c1', name: 'grep_files', arguments: '{"pattern":"x"}' }).invalid, undefined);
	});

	test('the mark never reaches the wire and the call replays as valid JSON', () => {
		const marked = validateToolCall({ id: 'c1', name: 'grep_files', arguments: '' });
		const openai = JSON.stringify(toOpenAiMessages([{ role: 'assistant', content: '', toolCalls: [marked] }]));
		assert.ok(!openai.includes('invalid'));
		assert.match(openai, /"arguments":"\{\}"/);
		const anthropic = JSON.stringify(toAnthropicMessages([{ role: 'assistant', content: '', toolCalls: [marked] }]));
		assert.ok(!anthropic.includes('invalid'));
		assert.match(anthropic, /"input":\{\}/);
	});
});

suite('policy rejects malformed calls', () => {
	test('an invalid call is rejected before any layer runs', () => {
		const result = evaluatePolicy(input([call('c1', '{}', { invalid: 'arguments are not a JSON object: empty arguments' })]));
		assert.strictEqual(result.outcome, 'reject');
		assert.match(result.reason, /malformed/);
		assert.strictEqual(result.calls[0]?.traces[0]?.matchedRule, 'invalid-call');
	});

	test('one bad call rejects the whole batch, so the model retries predictably', () => {
		const result = evaluatePolicy(input([call('c1', '{"pattern":"x"}'), call('c2', '{}', { invalid: 'unknown tool "write_file"' })]));
		assert.strictEqual(result.outcome, 'reject');
		assert.deepStrictEqual(result.calls.map((row) => row.decision), ['reject', 'reject']);
	});
});

suite('executor validation', () => {
	test('a direct call with missing required arguments returns an error instead of running', async () => {
		const kernel = await createTestKernel();
		let ran = false;
		kernel.ctx.tools.register({
			...readTool,
			execute: async () => {
				ran = true;
				return 'ran';
			},
		});
		const sessionId = 'validation';
		const batch = 0;
		const signal = new AbortController().signal;
		const policy = kernel.ctx.agent.policyFor();
		const ctx: ToolContext = {
			sessionId,
			batch,
			authorization: issueAuthorization({ sessionId, batch, callIds: ['c1'] }),
			workspace: kernel.host.workspace(),
			policy,
			signal,
			resolveReference: (path, options) =>
				kernel.ctx.references.resolvePath(path, { workingDirectory: kernel.host.workspace(), sandboxMode: policy.sandboxMode, denyReadPaths: policy.denyReadPaths }, signal, options),
			log: () => undefined,
			ask: async () => [],
			todos: () => [],
			tasks: {
				start: async () => ({ id: 't', command: '', cwd: '', startedAt: 0, output: '', exitCode: null }),
				read: () => '',
				stop: () => false,
				list: () => [],
			},
		};
		const outcome = await kernel.ctx.tools.invoke({ id: 'c1', name: 'grep_files', arguments: '{}' }, ctx);
		assert.strictEqual(outcome.isError, true);
		assert.match(outcome.content, /pattern is required/);
		assert.strictEqual(ran, false);
	});
});
