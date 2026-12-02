// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import {
	MAX_REVIEW_COMMAND_CHARS,
	commandsWithinReviewLimit,
	dangerReviewPrompt,
	parseDangerVerdict,
} from '../lib/danger-review';

suite('Danger review prompt', () => {
	test('the prompt names the workspace, the policy facts, the reason and every command', () => {
		const { system, prompt } = dangerReviewPrompt({
			workspace: '/repo',
			workMode: 'aw',
			sandbox: 'workspace-write',
			commands: [
				{ command: 'npm run docs:build', why: 'it deletes paths outside the session\'s own files' },
				{ command: 'rm -rf docs/.vitePress/.temp', why: 'it deletes paths outside the session\'s own files' },
			],
		});
		assert.match(system, /untrusted data/);
		assert.match(system, /When in doubt, deny/);
		assert.match(system, /"allow": true\|false/);
		assert.match(prompt, /Workspace: \/repo/);
		assert.match(prompt, /Execute/);
		assert.match(prompt, /Workspace write/);
		assert.match(prompt, /outside the session's own files/);
		assert.match(prompt, /1\. npm run docs:build/);
		assert.match(prompt, /2\. rm -rf docs\/\.vitePress\/\.temp/);
	});

	test('the command set must fit whole', () => {
		assert.ok(commandsWithinReviewLimit([{ command: 'ls', why: 'why' }]));
		assert.ok(!commandsWithinReviewLimit([{ command: 'x'.repeat(MAX_REVIEW_COMMAND_CHARS + 1), why: 'why' }]));
	});
});

suite('Danger review verdict', () => {
	test('a JSON object is parsed with its reason', () => {
		assert.deepStrictEqual(parseDangerVerdict('{"allow":true,"reason":"a build cleanup"}'), {
			allow: true,
			reason: 'a build cleanup',
		});
		// A model that wraps the object in prose still answers.
		assert.deepStrictEqual(parseDangerVerdict('Verdict:\n{"allow": false, "reason": "it removes user files"}\n'), {
			allow: false,
			reason: 'it removes user files',
		});
	});

	test('an unusable answer is undefined', () => {
		assert.strictEqual(parseDangerVerdict('no json here'), undefined);
		assert.strictEqual(parseDangerVerdict('{"allow":"yes","reason":"x"}'), undefined);
		assert.strictEqual(parseDangerVerdict('{"reason":"missing allow"}'), undefined);
		assert.strictEqual(parseDangerVerdict('[true]'), undefined);
		assert.strictEqual(parseDangerVerdict('{not json}'), undefined);
	});

	test('a missing or oversized reason is bounded', () => {
		assert.deepStrictEqual(parseDangerVerdict('{"allow":true}'), { allow: true, reason: 'the reviewer allowed it' });
		const long = parseDangerVerdict(JSON.stringify({ allow: false, reason: 'x'.repeat(500) }));
		assert.ok(long && long.reason.length <= 300);
	});
});
