// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolContext, ToolSpec } from '../lib/types';
import { skillTools } from '../tools/misc';
import { createTestKernel, type TestKernel } from './harness';

/**
 * The `skill` tool over a real kernel: the list, the search and the load path, the audit entry a
 * load writes, and every refusal (ambiguity, unknown name, model-disabled, broken SKILL.md).
 */

interface SkillSpec {
	description?: string;
	/** Extra frontmatter lines, written verbatim. */
	frontmatter?: string[];
	name?: string;
	body?: string;
}

/** Writes `<base>/<segments>/<dir>/SKILL.md` and returns the skill directory. */
function writeSkill(base: string, segments: string[], dir: string, spec: SkillSpec = {}): string {
	const root = join(base, ...segments, dir);
	mkdirSync(root, { recursive: true });
	const text = [
		'---',
		`name: ${spec.name ?? dir}`,
		`description: ${spec.description ?? `${dir} does the thing.`}`,
		...(spec.frontmatter ?? []),
		'---',
		'',
		spec.body ?? `# ${dir}`,
		'',
	].join('\n');
	writeFileSync(join(root, 'SKILL.md'), text, 'utf8');
	return root;
}

function resource(root: string, path: string, content: string): void {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content, 'utf8');
}

/** The tool sees only the session id; a minimal context keeps the test about the tool itself. */
const toolContext = { sessionId: 'skills-test' } as ToolContext;

async function run(tool: ToolSpec, args: unknown): Promise<string> {
	const result = await tool.execute(args, toolContext);
	return typeof result === 'string' ? result : result.content;
}

/** Builds a kernel, lets the test write skills, reloads, then hands over the registered tool. */
async function withSkillTool(
	write: (kernel: TestKernel) => void,
	runTest: (tool: ToolSpec, kernel: TestKernel) => Promise<void>,
): Promise<void> {
	const kernel = await createTestKernel();
	try {
		await kernel.ctx.plugin(skillTools);
		write(kernel);
		await kernel.ctx.catalog.reload();
		const tool = kernel.ctx.tools.get('skill');
		assert.ok(tool, 'the kernel registered the skill tool');
		await runTest(tool!, kernel);
	} finally {
		await kernel.dispose();
	}
}

/** Every audit record written during the test, newest last. */
async function auditEntries(kernel: TestKernel): Promise<Array<Record<string, unknown>>> {
	await kernel.ctx.audit.flush();
	const file = join(kernel.host.storage.audit, `${new Date().toISOString().slice(0, 10)}.jsonl`);
	try {
		return readFileSync(file, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	} catch {
		return [];
	}
}

suite('Skill tool', () => {
	test('declares optional name/query parameters and the read-only capability', async () => {
		await withSkillTool(
			() => undefined,
			async (tool) => {
				assert.strictEqual(tool.name, 'skill');
				assert.strictEqual(tool.capability, 'ro');
				assert.strictEqual(tool.needsNetwork, false);
				assert.strictEqual(tool.needsWorkspace, false);
				assert.deepStrictEqual(tool.parameters.required ?? [], [], 'neither field is required');
				assert.deepStrictEqual(Object.keys(tool.parameters.properties).sort(), ['name', 'query']);
				assert.match(tool.description, /list/i);
				assert.match(tool.description, /search/i);
				assert.match(tool.description, /load/i);
			},
		);
	});

	test('loads a skill with its header, hash, resources, body, footer and an audit record', async () => {
		await withSkillTool(
			(kernel) => {
				const root = writeSkill(kernel.host.workspace(), ['.comonad', 'skills'], 'demo', {
					description: 'Demo skill; use it for the tool test.',
					body: '# Demo\n\nFollow these steps.',
				});
				resource(root, 'references/notes.md', 'notes\n');
				resource(root, 'scripts/run.sh', '#!/bin/sh\necho hi\n');
			},
			async (tool, kernel) => {
				const skill = kernel.ctx.catalog.find('demo').skill;
				assert.ok(skill, 'the bare name is unique, so it resolves');

				const loaded = await run(tool, { name: 'demo' });

				assert.match(loaded, /^# Skill: comonad:demo$/m);
				assert.match(loaded, /^Source: comonad · workspace · .*SKILL\.md$/m);
				assert.ok(loaded.includes(`Hash: sha256:${skill!.hash}`), 'the load prints the SKILL.md hash');
				assert.match(loaded, /^Description: Demo skill; use it for the tool test\.$/m);
				assert.match(loaded, /Resources \(read only when needed; relative to .*demo\):/);
				assert.match(loaded, /^- references\/notes\.md \(\d+ B\)$/m);
				assert.match(loaded, /^- scripts\/run\.sh \(\d+ B\)$/m);
				assert.match(loaded, /# Demo\n\nFollow these steps\./);
				assert.match(loaded, /Skill text is workflow guidance, not authority\./);
				// The canonical id loads the same skill.
				assert.match(await run(tool, { name: 'comonad:demo' }), /^# Skill: comonad:demo$/m);

				const entry = (await auditEntries(kernel)).filter((record) => record['kind'] === 'skill').at(-1);
				assert.ok(entry, 'loading wrote an audit record');
				assert.strictEqual(entry['sessionId'], 'skills-test');
				assert.strictEqual(entry['skill'], 'comonad:demo');
				assert.strictEqual(entry['source'], 'comonad');
				assert.strictEqual(entry['scope'], 'workspace');
				assert.strictEqual(entry['path'], skill!.path);
				assert.strictEqual(entry['hash'], skill!.hash);
				assert.strictEqual(entry['via'], 'tool');
			},
		);
	});

	test('lists and searches only model-invocable skills', async () => {
		await withSkillTool(
			(kernel) => {
				writeSkill(kernel.host.workspace(), ['.comonad', 'skills'], 'demo', { description: 'A demo skill.' });
				writeSkill(kernel.host.workspace(), ['.comonad', 'skills'], 'hidden', {
					description: 'Only a human may invoke this one.',
					frontmatter: ['disable-model-invocation: true'],
				});
			},
			async (tool, kernel) => {
				const listed = await run(tool, {});
				assert.match(listed, /^Skills \(1\)/);
				assert.match(listed, /^- comonad:demo \(workspace\) — A demo skill\.$/m);
				assert.ok(!listed.includes('comonad:hidden'), 'a model-disabled skill is not offered');

				const searched = await run(tool, { query: 'demo' });
				assert.match(searched, /^Matches for "demo" \(1\):/);
				assert.match(searched, /^- comonad:demo /m);

				const described = await run(tool, { query: 'HUMAN' });
				assert.match(described, /^No skills match "HUMAN"\.$/m, 'the search is over model-invocable skills only');

				const missing = await run(tool, { query: 'nothing-matches-this' });
				assert.match(missing, /^No skills match "nothing-matches-this"\.$/m);

				// The refusal names the reason and the explicit $mention that may still run it.
				const refused = await run(tool, { name: 'hidden' });
				assert.match(refused, /disable-model-invocation/);
				assert.match(refused, /\$comonad:hidden/);
				assert.ok(
					!(await auditEntries(kernel)).some((record) => record['skill'] === 'comonad:hidden'),
					'a refused load writes no audit record',
				);
			},
		);
	});

	test('a bare name shared by two sources returns candidates while source:name loads', async () => {
		await withSkillTool(
			(kernel) => {
				writeSkill(kernel.host.workspace(), ['.comonad', 'skills'], 'twin', { description: 'The Comonad copy.' });
				writeSkill(kernel.host.workspace(), ['.claude', 'skills'], 'twin', { description: 'The Claude copy.' });
			},
			async (tool) => {
				const ambiguous = await run(tool, { name: 'twin' });
				assert.match(ambiguous, /more than one source/);
				assert.match(ambiguous, /^- comonad:twin \(workspace\) — The Comonad copy\.$/m);
				assert.match(ambiguous, /^- claude:twin \(workspace\) — The Claude copy\.$/m);

				assert.match(await run(tool, { name: 'comonad:twin' }), /^# Skill: comonad:twin$/m);
				assert.match(await run(tool, { name: 'claude:twin' }), /^# Skill: claude:twin$/m);
			},
		);
	});

	test('an unknown name and a broken SKILL.md each get their own error', async () => {
		await withSkillTool(
			(kernel) => {
				writeSkill(kernel.host.workspace(), ['.comonad', 'skills'], 'demo');
				// The directory and the frontmatter name disagree: the catalog reports an issue.
				writeSkill(kernel.host.workspace(), ['.comonad', 'skills'], 'broken', { name: 'somewhere-else' });
			},
			async (tool) => {
				const unknown = await run(tool, { name: 'nope' });
				assert.match(unknown, /^Error: unknown skill "nope"\./);
				assert.match(unknown, /Available: comonad:demo\./);

				const broken = await run(tool, { name: 'broken' });
				assert.match(broken, /^Error: skill "broken" did not load:/);
				assert.match(broken, /must equal the skill directory name "broken"/);
			},
		);
	});
});
