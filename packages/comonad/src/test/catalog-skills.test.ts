// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { skillLines } from '../services/catalog';
import { createTestKernel, type TestKernel } from './harness';

/**
 * The catalog's discovery over a real kernel: the eight roots, realpath dedupe, project over
 * user shadowing for one source, issues instead of silent drops, and the trust gate.
 */

interface SkillSpec {
	description?: string;
	/** Overrides the `name:` field, so a directory and its skill can disagree. */
	name?: string;
	body?: string;
}

/** Writes `<base>/<segments>/<dir>/SKILL.md` and returns the SKILL.md path. */
function writeSkill(base: string, segments: string[], dir: string, spec: SkillSpec = {}): string {
	const root = join(base, ...segments, dir);
	const file = join(root, 'SKILL.md');
	mkdirSync(root, { recursive: true });
	const text = [
		'---',
		`name: ${spec.name ?? dir}`,
		`description: ${spec.description ?? `${dir} does the thing.`}`,
		'---',
		'',
		spec.body ?? `# ${dir}`,
		'',
	].join('\n');
	writeFileSync(file, text, 'utf8');
	return file;
}

function ids(kernel: TestKernel): string[] {
	return kernel.ctx.catalog.skills.map((skill) => skill.id);
}

suite('Catalog skills', () => {
	let kernel: TestKernel;

	suiteSetup(async () => {
		kernel = await createTestKernel();
	});
	suiteTeardown(async () => {
		await kernel.dispose();
	});

	test('discovers the four project roots and the four user roots', async () => {
		const workspace = kernel.host.workspace();
		const home = kernel.host.home();
		writeSkill(workspace, ['.comonad', 'skills'], 'project-comonad');
		writeSkill(workspace, ['.claude', 'skills'], 'project-claude');
		writeSkill(workspace, ['.agents', 'skills'], 'project-codex');
		writeSkill(workspace, ['.github', 'skills'], 'project-copilot');
		writeSkill(home, ['.comonad', 'skills'], 'user-comonad');
		writeSkill(home, ['.claude', 'skills'], 'user-claude');
		writeSkill(home, ['.agents', 'skills'], 'user-codex');
		writeSkill(home, ['.copilot', 'skills'], 'user-copilot');

		await kernel.ctx.catalog.reload();

		assert.deepStrictEqual(ids(kernel), [
			'claude:project-claude',
			'codex:project-codex',
			'comonad:project-comonad',
			'copilot:project-copilot',
			'claude:user-claude',
			'codex:user-codex',
			'comonad:user-comonad',
			'copilot:user-copilot',
		]);
		assert.deepStrictEqual(
			kernel.ctx.catalog.skills.map((skill) => `${skill.scope}:${skill.source}`),
			[
				'workspace:claude',
				'workspace:codex',
				'workspace:comonad',
				'workspace:copilot',
				'user:claude',
				'user:codex',
				'user:comonad',
				'user:copilot',
			],
		);
		assert.deepStrictEqual(kernel.ctx.catalog.skillIssues, []);
		// The prompt index is still the plain module's, re-exported for `agent.ts`.
		const lines = skillLines(kernel.ctx.catalog.skills);
		assert.match(lines, /- project-comonad — project-comonad does the thing\./);
		assert.match(lines, /- user-copilot — user-copilot does the thing\./);
	});

	test('a directory reached through two roots is read once', async () => {
		const workspace = kernel.host.workspace();
		const home = kernel.host.home();
		const target = join(workspace, '.comonad', 'skills', 'linked-target');
		writeSkill(workspace, ['.comonad', 'skills'], 'linked-target');
		const link = join(workspace, '.claude', 'skills', 'linked-target');
		mkdirSync(dirname(link), { recursive: true });
		try {
			symlinkSync(target, link, 'dir');
		} catch {
			return;
		}

		await kernel.ctx.catalog.reload();

		assert.deepStrictEqual(
			kernel.ctx.catalog.skills.filter((skill) => skill.name === 'linked-target').map((skill) => skill.id),
			['comonad:linked-target'],
			'the real directory is read once, under the root that found it first',
		);
		assert.deepStrictEqual(
			kernel.ctx.catalog.skillIssues.filter((issue) => issue.path.includes('linked-target')),
			[],
		);
	});

	test('a project skill hides the user skill of the same source, not the other sources', async () => {
		const workspace = kernel.host.workspace();
		const home = kernel.host.home();
		writeSkill(home, ['.comonad', 'skills'], 'twin', { description: 'the user copy.' });
		writeSkill(workspace, ['.comonad', 'skills'], 'twin', { description: 'the project copy.' });
		writeSkill(home, ['.claude', 'skills'], 'twin', { description: 'the claude copy.' });

		await kernel.ctx.catalog.reload();

		const twins = kernel.ctx.catalog.skills.filter((skill) => skill.name === 'twin');
		assert.deepStrictEqual(
			twins.map((skill) => `${skill.id}:${skill.scope}`),
			['comonad:twin:workspace', 'claude:twin:user'],
		);
		assert.strictEqual(twins.find((skill) => skill.source === 'comonad')?.description, 'the project copy.');
		// A bare name that two sources share comes back as candidates; the id itself resolves.
		assert.strictEqual(kernel.ctx.catalog.find('twin').skill, undefined);
		assert.deepStrictEqual(
			kernel.ctx.catalog.find('twin').candidates.map((skill) => skill.id),
			['comonad:twin', 'claude:twin'],
		);
		assert.strictEqual(kernel.ctx.catalog.find('comonad:twin').skill?.scope, 'workspace');
		assert.strictEqual(kernel.ctx.catalog.find('comonad:twin').candidates.length, 0);
		assert.strictEqual(kernel.ctx.catalog.skill('comonad:twin')?.name, 'twin');
	});

	test('a name that disagrees with its directory is an issue, not a skill', async () => {
		const workspace = kernel.host.workspace();
		const file = writeSkill(workspace, ['.comonad', 'skills'], 'mismatched', { name: 'somewhere-else' });

		await kernel.ctx.catalog.reload();

		assert.strictEqual(
			kernel.ctx.catalog.skills.some((skill) => skill.name === 'somewhere-else'),
			false,
		);
		const issue = kernel.ctx.catalog.skillIssues.find((entry) => entry.path === file);
		assert.ok(issue, 'the mismatched SKILL.md is reported');
		assert.match(issue.message, /must equal the skill directory name "mismatched"/);
		assert.strictEqual(issue.scope, 'workspace');
		assert.strictEqual(issue.source, 'comonad');
	});

	test('an untrusted workspace hides every project root and keeps the user roots', async () => {
		const workspace = kernel.host.workspace();
		const home = kernel.host.home();
		writeSkill(workspace, ['.claude', 'skills'], 'untrusted-project');
		writeSkill(home, ['.claude', 'skills'], 'untrusted-user');
		const original = kernel.host.trusted;
		kernel.host.trusted = () => false;
		try {
			await kernel.ctx.catalog.reload();
		} finally {
			kernel.host.trusted = original;
		}

		assert.strictEqual(
			kernel.ctx.catalog.skills.some((skill) => skill.name === 'untrusted-project'),
			false,
			'no project skill survives without trust',
		);
		assert.ok(kernel.ctx.catalog.skills.every((skill) => skill.scope === 'user'));
		assert.ok(kernel.ctx.catalog.skills.some((skill) => skill.name === 'untrusted-user'));
		assert.ok(
			kernel.ctx.catalog.skillIssues.every((issue) => issue.scope === 'user'),
			'a project issue is hidden with its project root',
		);
		assert.strictEqual(kernel.ctx.catalog.find('claude:untrusted-project').skill, undefined);

		// Trust back, and the project copy returns on the next read.
		await kernel.ctx.catalog.reload();
		assert.ok(kernel.ctx.catalog.skills.some((skill) => skill.name === 'untrusted-project'));
	});
});
