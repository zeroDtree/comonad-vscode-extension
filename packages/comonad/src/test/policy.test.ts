// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { asDangerPolicy, asStoredWorkMode, asWorkMode, capabilitiesOf, dangerReviewable, evaluatePolicy, type PolicyInput } from '../lib/policy';
import { DEFAULT_SANDBOX_MODE } from '../lib/sandbox';
import type { SessionPolicy, ToolCall, ToolSpec } from '../lib/types';

const readTool: ToolSpec = {
	name: 'read_file',
	description: '',
	parameters: { type: 'object', properties: {} },
	capability: 'ro',
	needsNetwork: false,
	needsWorkspace: true,
	execute: async () => '',
};

const writeTool: ToolSpec = { ...readTool, name: 'write_file', capability: 'rw' };
const shellTool: ToolSpec = { ...readTool, name: 'run_shell', capability: 'shell_rw' };

const lookup = (name: string): ToolSpec | undefined =>
	[readTool, writeTool, shellTool].find((tool) => tool.name === name);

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

const call = (id: string, name: string): ToolCall => ({ id, name, arguments: '{}' });
const shellCall = (command: string): ToolCall => ({ id: 's1', name: 'run_shell', arguments: JSON.stringify({ command }) });

const rules = { allow: [], ask: [], deny: [] };

const input = (patch: Partial<PolicyInput> = {}): PolicyInput => ({
	calls: [call('c1', 'read_file')],
	lookup,
	policy: policy(),
	rules,
	env: { sandbox: 'bwrap' },
	toolsEnabled: true,
	toolEnabled: () => true,
	...patch,
});

suite('Tool policy', () => {
	test('allow, confirm and reject are the only outcomes', () => {
		assert.strictEqual(evaluatePolicy(input()).outcome, 'allow');
		assert.strictEqual(
			evaluatePolicy(input({ policy: policy({ approval: 'manual' }) })).outcome,
			'confirm',
		);
		assert.strictEqual(
			evaluatePolicy(input({ policy: policy({ approval: 'universal_reject' }) })).outcome,
			'reject',
		);
	});

	test('each call keeps its own decision and a matching trace', () => {
		const result = evaluatePolicy(
			input({
				calls: [call('c1', 'read_file'), call('c2', 'write_file')],
				policy: policy({ approval: 'whitelist_accept' }),
			}),
		);
		assert.strictEqual(result.outcome, 'confirm');
		assert.deepStrictEqual(
			result.calls.map((entry) => [entry.callId, entry.decision]),
			[
				['c1', 'allow'],
				['c2', 'confirm'],
			],
		);
		assert.ok(result.calls.every((entry) => entry.traces.length > 0));
	});

	test('a rejection anywhere rejects the batch', () => {
		const result = evaluatePolicy(
			input({
				calls: [call('c1', 'read_file'), call('c2', 'write_file')],
				policy: policy({ workMode: 'ro' }),
			}),
		);
		assert.strictEqual(result.outcome, 'reject');
		assert.deepStrictEqual(
			result.calls.map((entry) => entry.decision),
			['allow', 'reject'],
		);
	});

	test('turn-level switches reject before any per-call layer runs', () => {
		const off = evaluatePolicy(input({ toolsEnabled: false }));
		assert.strictEqual(off.outcome, 'reject');
		assert.strictEqual(off.calls[0]?.traces.at(-1)?.matchedRule, 'tools-switch');

		const disabled = evaluatePolicy(input({ toolEnabled: () => false }));
		assert.strictEqual(disabled.outcome, 'reject');
		assert.strictEqual(disabled.calls[0]?.traces.at(-1)?.matchedRule, 'tool-switch');
	});

	test('a delegated agent cannot call a tool outside its grant', () => {
		const result = evaluatePolicy(
			input({
				calls: [call('c1', 'write_file')],
				delegated: (tool) => tool.name === 'read_file',
			}),
		);
		assert.strictEqual(result.outcome, 'reject');
		assert.strictEqual(result.calls[0]?.traces.at(-1)?.matchedRule, 'subagent');
	});

	test('a turn that offered a list rejects a call outside it', () => {
		// The offered set is what this turn actually handed the model: a call it never saw is refused
		// even when the session policy would allow the tool.
		assert.strictEqual(
			evaluatePolicy(input({ calls: [call('c1', 'read_file')], offered: new Set(['read_file']) })).outcome,
			'allow',
			'a call the turn offered still passes the gate',
		);
		const rejected = evaluatePolicy(input({ calls: [call('c1', 'write_file')], offered: new Set(['read_file']) }));
		assert.strictEqual(rejected.outcome, 'reject');
		assert.strictEqual(rejected.calls[0]?.decision, 'reject');
		assert.strictEqual(rejected.calls[0]?.traces.at(-1)?.matchedRule, 'offered');
		assert.match(rejected.reason, /not offered/);
	});

	test('a turn authorization is narrower than its declaration', () => {
		assert.strictEqual(
			evaluatePolicy(input({ calls: [call('c1', 'read_file')], allowed: new Set(['read_file']) })).outcome,
			'allow',
		);
		const rejected = evaluatePolicy(input({ calls: [call('c1', 'write_file')], allowed: new Set(['read_file']) }));
		assert.strictEqual(rejected.outcome, 'reject');
		assert.strictEqual(rejected.calls[0]?.decision, 'reject');
		assert.strictEqual(rejected.calls[0]?.traces.at(-1)?.matchedRule, 'turn');
		assert.match(rejected.reason, /not allowed in this turn/);

		const empty = evaluatePolicy(input({ calls: [call('c1', 'read_file')], allowed: new Set() }));
		assert.strictEqual(empty.outcome, 'reject');
		assert.strictEqual(empty.calls[0]?.decision, 'reject');
	});

	test('a dangerous command follows the dangerous-command policy', () => {
		const base = { workMode: 'aw' as const, approval: 'universal_accept' as const };
		const ask = evaluatePolicy(input({ calls: [shellCall('rm -rf /tmp/x')], policy: policy({ ...base, dangerousCommands: 'ask' }) }));
		assert.strictEqual(ask.outcome, 'confirm');
		assert.strictEqual(ask.calls[0]?.dangerous, true);
		assert.strictEqual(ask.escalated, true);
		assert.strictEqual(ask.calls[0]?.traces.at(-1)?.matchedRule, 'universal_accept:dangerous');
		assert.match(ask.reason, /outside the session's own files/);

		const allow = evaluatePolicy(input({ calls: [shellCall('rm -rf /tmp/x')], policy: policy({ ...base, dangerousCommands: 'allow' }) }));
		assert.strictEqual(allow.outcome, 'allow');
		assert.strictEqual(allow.calls[0]?.dangerous, true);
		assert.strictEqual(allow.calls[0]?.traces.at(-1)?.matchedRule, 'universal_accept:dangerous-allowed');

		const review = evaluatePolicy(input({ calls: [shellCall('rm -rf /tmp/x')], policy: policy({ ...base, dangerousCommands: 'llm_review' }) }));
		assert.strictEqual(review.outcome, 'confirm');
		assert.strictEqual(review.calls[0]?.dangerous, true);

		// A manual policy asks before the danger check, so the setting cannot auto-approve there.
		const manual = evaluatePolicy(input({ calls: [shellCall('rm -rf /tmp/x')], policy: policy({ workMode: 'aw', approval: 'manual', dangerousCommands: 'allow' }) }));
		assert.strictEqual(manual.outcome, 'confirm');
		assert.strictEqual(manual.calls[0]?.dangerous, undefined);

		// A user's ask rule is an explicit stop: the danger policy never sees the call.
		const asked = evaluatePolicy(
			input({
				calls: [shellCall('rm -rf /tmp/x')],
				policy: policy({ ...base, dangerousCommands: 'allow' }),
				rules: { allow: [], ask: [{ tool: 'run_shell' }], deny: [] },
			}),
		);
		assert.strictEqual(asked.outcome, 'confirm');
		assert.strictEqual(asked.calls[0]?.dangerous, undefined);

		assert.strictEqual(asDangerPolicy('llm_review'), 'llm_review');
		assert.strictEqual(asDangerPolicy('nonsense'), 'ask');
	});

	test('the reviewer is eligible only when every confirmation is a danger confirmation', () => {
		const call = (decision: 'allow' | 'confirm' | 'reject', dangerous?: true) => ({
			callId: 'c1',
			decision,
			...(dangerous ? { dangerous } : {}),
			traces: [],
		});
		assert.strictEqual(dangerReviewable({ calls: [call('confirm', true)] }), true);
		assert.strictEqual(dangerReviewable({ calls: [call('allow'), call('confirm', true)] }), true);
		assert.strictEqual(dangerReviewable({ calls: [call('confirm')] }), false, 'an ask rule is not reviewable');
		assert.strictEqual(dangerReviewable({ calls: [call('allow', true)] }), false, 'an allow never needs review');
		assert.strictEqual(dangerReviewable({ calls: [] }), false);
	});

	test('a delegated confirmation is denied without asking', () => {
		const result = evaluatePolicy(
			input({
				policy: policy({ approval: 'manual' }),
				delegated: () => true,
			}),
		);
		assert.strictEqual(result.outcome, 'reject');
		assert.strictEqual(result.calls[0]?.decision, 'reject');
		assert.strictEqual(result.calls[0]?.traces.at(-1)?.layer, 'response');
		assert.match(result.reason, /subagent approval response policy denies/);
	});

	test('an unknown stored mode falls back to read-only', () => {
		assert.strictEqual(asStoredWorkMode('pl'), 'ro');
		assert.strictEqual(asStoredWorkMode('bogus'), 'ro');
		assert.strictEqual(asStoredWorkMode(undefined), 'sw');
		assert.strictEqual(asStoredWorkMode('plan'), 'plan');
		assert.strictEqual(asWorkMode('bogus', 'sw'), 'sw', 'a patch keeps its caller fallback');
	});

	test('the mode caps explicit capabilities', () => {
		const readOnly = policy({ workMode: 'ro', capabilities: ['ro', 'rw'] });
		assert.deepStrictEqual([...capabilitiesOf(readOnly)].sort(), ['ro']);
	});

	test('an explicit rw cannot escape a read-only mode at the gate', () => {
		const result = evaluatePolicy(
			input({
				calls: [call('c1', 'write_file')],
				policy: policy({ workMode: 'ro', capabilities: ['ro', 'rw'] }),
			}),
		);
		assert.strictEqual(result.outcome, 'reject');
		assert.match(result.reason, /not allowed in mode ro/);
	});
});
