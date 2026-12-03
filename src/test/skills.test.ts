// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
	formatBytes,
	formatSkill,
	formatSkillList,
	formatSkillSearch,
	formatSkillSummary,
	listResources,
	modelSkills,
	parseSkill,
	previewDescription,
	resolveSkill,
	searchSkills,
	SKILL_DESCRIPTION_MAX,
	SKILL_DESCRIPTION_PREVIEW,
	SKILL_FILE_MAX_BYTES,
	SKILL_FOOTER,
	SKILL_INDEX_MAX_CHARS,
	SKILL_NAME_MAX,
	SKILL_RESOURCE_DEPTH,
	SKILL_RESOURCE_LIMIT,
	SKILL_SOURCES,
	SKILL_TRIGGER_RULES,
	skillId,
	skillIndexLines,
	skillRoots,
	userSkills,
	validateName,
	type Skill,
	type SkillSource,
} from '../lib/skills';

interface BuildOptions {
	source?: SkillSource;
	scope?: 'workspace' | 'user';
	description?: string;
	frontmatter?: string;
	body?: string;
}

/** A skill built through the real parser, rooted at `/skills/<name>` so the name matches. */
function build(name: string, options: BuildOptions = {}): Skill {
	const root = `/skills/${name}`;
	const description = options.description ?? `${name} does the thing.`;
	const extra = options.frontmatter ?? '';
	const body = options.body ?? `# ${name}\n`;
	const text = `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}`;
	const parsed = parseSkill({
		text,
		file: `${root}/SKILL.md`,
		root,
		source: options.source ?? 'comonad',
		scope: options.scope ?? 'workspace',
	});
	assert.ok(parsed.ok, `expected ${JSON.stringify(name)} to parse`);
	return parsed.skill;
}

function parseText(text: string, name = 'demo'): Skill {
	const result = parseSkill({
		text,
		file: `/skills/${name}/SKILL.md`,
		root: `/skills/${name}`,
		source: 'comonad',
		scope: 'workspace',
	});
	assert.ok(result.ok, 'expected the skill to parse');
	return result.skill;
}

function issueOf(text: string, name = 'demo'): string {
	const result = parseSkill({
		text,
		file: `/skills/${name}/SKILL.md`,
		root: `/skills/${name}`,
		source: 'comonad',
		scope: 'workspace',
	});
	assert.ok(!result.ok, 'expected a parse issue');
	return result.issue.message;
}

suite('Skill roots', () => {
	const workspace = '/work/project';
	const home = '/home/me';

	test('a trusted workspace lists the four project roots before the four user roots', () => {
		const project = resolve(workspace);
		const user = resolve(home);
		assert.deepStrictEqual(
			skillRoots(workspace, home, true).map((root) => `${root.scope}:${root.source}:${root.path}`),
			[
				`workspace:comonad:${join(project, '.comonad', 'skills')}`,
				`workspace:claude:${join(project, '.claude', 'skills')}`,
				`workspace:codex:${join(project, '.agents', 'skills')}`,
				`workspace:copilot:${join(project, '.github', 'skills')}`,
				`user:comonad:${join(user, '.comonad', 'skills')}`,
				`user:claude:${join(user, '.claude', 'skills')}`,
				`user:codex:${join(user, '.agents', 'skills')}`,
				`user:copilot:${join(user, '.copilot', 'skills')}`,
			],
		);
		assert.deepStrictEqual(SKILL_SOURCES, ['comonad', 'claude', 'codex', 'copilot']);
	});

	test('an untrusted workspace keeps only the user roots', () => {
		const roots = skillRoots(workspace, home, false);
		assert.strictEqual(roots.length, 4);
		assert.deepStrictEqual(
			roots.map((root) => root.scope),
			['user', 'user', 'user', 'user'],
		);
		assert.deepStrictEqual(
			roots.map((root) => root.source),
			['comonad', 'claude', 'codex', 'copilot'],
		);
	});

	test('no workspace folder still discovers the user roots', () => {
		assert.deepStrictEqual(
			skillRoots('   ', home, true).map((root) => root.path),
			[
				join(resolve(home), '.comonad', 'skills'),
				join(resolve(home), '.claude', 'skills'),
				join(resolve(home), '.agents', 'skills'),
				join(resolve(home), '.copilot', 'skills'),
			],
		);
	});
});

suite('Skill parsing', () => {
	test('a folded block scalar becomes one description', () => {
		const skill = parseText(
			'---\nname: demo\ndescription: >\n  Extract text and tables\n  from PDFs.\nlicense: MIT\n---\n\n# Demo\n',
		);
		assert.strictEqual(skill.description, 'Extract text and tables from PDFs.');
		assert.strictEqual(skill.license, 'MIT');
		assert.strictEqual(skill.body, '# Demo');
		assert.strictEqual(skill.id, 'comonad:demo');
		assert.strictEqual(skill.path, '/skills/demo/SKILL.md');
		assert.strictEqual(skill.root, resolve('/skills/demo'));
	});

	test('the hash is the sha256 of the whole file text', () => {
		const text = '---\nname: demo\ndescription: Works.\n---\n\nBody.\n';
		const skill = parseText(text);
		assert.strictEqual(skill.hash, createHash('sha256').update(text, 'utf8').digest('hex'));
		assert.strictEqual(skill.hash.length, 64);
	});

	test('unknown fields are kept in raw and never fail the parse', () => {
		const skill = parseText(
			'---\nname: demo\ndescription: Works.\nx-team: docs\nx-empty: {}\n---\n\nBody.\n',
		);
		assert.strictEqual(skill.raw['x-team'], 'docs');
		assert.deepStrictEqual(skill.raw['x-empty'], {});
		assert.strictEqual(skill.raw['name'], 'demo');
	});

	test('a CRLF frontmatter is accepted', () => {
		const skill = parseText('---\r\nname: demo\r\ndescription: Works.\r\n---\r\n\r\n# Demo\r\n');
		assert.strictEqual(skill.description, 'Works.');
		assert.strictEqual(skill.body, '# Demo');
	});

	test('the name is required, bounded and slug-shaped', () => {
		assert.match(issueOf('---\ndescription: Works.\n---\n'), /name is required/);
		assert.match(issueOf('---\nname: Demo\ndescription: Works.\n---\n'), /lowercase letters, digits/);
		assert.match(issueOf('---\nname: pdf_processing\ndescription: Works.\n---\n'), /lowercase letters, digits/);
		assert.match(issueOf('---\nname: pdf--processing\ndescription: Works.\n---\n'), /lowercase letters, digits/);
		assert.match(issueOf('---\nname: -pdf\ndescription: Works.\n---\n'), /lowercase letters, digits/);
		const long = 'a'.repeat(SKILL_NAME_MAX + 1);
		assert.match(issueOf(`---\nname: ${long}\ndescription: Works.\n---\n`, long), /longer than 64 characters/);
		assert.strictEqual(validateName('pdf-processing'), undefined);
		assert.strictEqual(validateName('pdf-2'), undefined);
		assert.ok(validateName(''));
	});

	test('the name must equal the skill directory name', () => {
		assert.match(
			issueOf('---\nname: other\ndescription: Works.\n---\n', 'demo'),
			/must equal the skill directory name "demo"/,
		);
	});

	test('the description is required and bounded', () => {
		assert.match(issueOf('---\nname: demo\n---\n'), /description is required/);
		assert.match(issueOf('---\nname: demo\ndescription: ""\n---\n'), /description is required/);
		const long = 'x'.repeat(SKILL_DESCRIPTION_MAX + 1);
		assert.match(issueOf(`---\nname: demo\ndescription: ${long}\n---\n`), /longer than 1024 characters/);
	});

	test('missing, malformed and non-mapping frontmatter are issues', () => {
		assert.match(issueOf('# just markdown\n'), /must start with YAML frontmatter between --- fences/);
		assert.match(issueOf('---\n- one\n- two\n---\n'), /frontmatter must be a YAML mapping/);
		assert.match(issueOf('---\nname: [\n---\n'), /invalid YAML frontmatter/);
	});

	test('a SKILL.md over the byte cap is refused before parsing', () => {
		const text = `---\nname: demo\ndescription: Works.\n---\n\n${'a'.repeat(SKILL_FILE_MAX_BYTES)}`;
		assert.match(issueOf(text), /larger than 256 KB/);
	});

	test('the flags default to user-invocable and model-invocable', () => {
		const skill = build('demo');
		assert.strictEqual(skill.userInvocable, true);
		assert.strictEqual(skill.disableModelInvocation, false);
		assert.strictEqual(skill.license, undefined);
		assert.strictEqual(skill.allowedTools, undefined);
		assert.strictEqual(skill.metadata, undefined);
	});

	test('explicit flags and optional fields are exposed', () => {
		const skill = parseText(
			[
				'---',
				'name: demo',
				'description: Works.',
				'user-invocable: false',
				'disable-model-invocation: true',
				'allowed-tools: [read_file, run_shell]',
				'argument-hint: "[file]"',
				'compatibility: claude',
				'context: fork',
				'metadata:',
				'  owner: docs',
				'---',
				'',
				'Body.',
				'',
			].join('\n'),
		);
		assert.strictEqual(skill.userInvocable, false);
		assert.strictEqual(skill.disableModelInvocation, true);
		assert.deepStrictEqual(skill.allowedTools, ['read_file', 'run_shell']);
		assert.strictEqual(skill.argumentHint, '[file]');
		assert.strictEqual(skill.compatibility, 'claude');
		assert.strictEqual(skill.context, 'fork');
		assert.deepStrictEqual(skill.metadata, { owner: 'docs' });
	});

	test('a comma-separated allowed-tools string is also a list', () => {
		const skill = build('demo', { frontmatter: 'allowed-tools: read_file, run_shell\n' });
		assert.deepStrictEqual(skill.allowedTools, ['read_file', 'run_shell']);
	});
});

suite('Skill identity', () => {
	test('a canonical id is source:name', () => {
		assert.strictEqual(skillId('claude', 'pdf-processing'), 'claude:pdf-processing');
	});

	test('a source-qualified ref picks that source and ignores case', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' })];
		const resolution = resolveSkill(skills, 'CLAUDE:Demo');
		assert.strictEqual(resolution.skill?.source, 'claude');
		assert.deepStrictEqual(resolution.candidates, []);
	});

	test('a bare name is resolved only when it is unique', () => {
		const skills = [build('alpha'), build('beta', { source: 'claude' })];
		assert.strictEqual(resolveSkill(skills, 'beta').skill?.id, 'claude:beta');
		assert.strictEqual(resolveSkill(skills, ' alpha ').skill?.id, 'comonad:alpha');
	});

	test('a bare name shared by two sources returns candidates instead of guessing', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' })];
		const resolution = resolveSkill(skills, 'demo');
		assert.strictEqual(resolution.skill, undefined);
		assert.deepStrictEqual(
			resolution.candidates.map((skill) => skill.id),
			['comonad:demo', 'claude:demo'],
		);
	});

	test('an unknown ref resolves to nothing', () => {
		const skills = [build('demo')];
		assert.deepStrictEqual(resolveSkill(skills, 'nope'), { candidates: [] });
		assert.deepStrictEqual(resolveSkill(skills, 'codex:demo'), { candidates: [] });
		assert.deepStrictEqual(resolveSkill(skills, 'unknown:demo'), { candidates: [] });
		assert.deepStrictEqual(resolveSkill(skills, '   '), { candidates: [] });
	});
});

suite('Skill search and filters', () => {
	const skills = [
		build('pdf-processing', { description: 'Extract text from PDFs.' }),
		build('figures', { description: 'Draw charts.' }),
		build('forms', { source: 'claude', description: 'Fill a PDF form.' }),
	];

	test('search is a case-insensitive substring over name and description', () => {
		assert.deepStrictEqual(
			searchSkills(skills, 'PDF').map((skill) => skill.id),
			['comonad:pdf-processing', 'claude:forms'],
		);
		assert.deepStrictEqual(
			searchSkills(skills, 'CHARTS').map((skill) => skill.id),
			['comonad:figures'],
		);
		assert.deepStrictEqual(searchSkills(skills, 'nothing'), []);
	});

	test('search honours the limit and an empty query lists the head', () => {
		assert.deepStrictEqual(
			searchSkills(skills, 'p', 1).map((skill) => skill.id),
			['comonad:pdf-processing'],
		);
		assert.strictEqual(searchSkills(skills, '').length, 3);
		assert.deepStrictEqual(searchSkills(skills, 'p', 0), []);
	});

	test('user and model filters use their own flags', () => {
		const userHidden = build('user-hidden', { frontmatter: 'user-invocable: false\n' });
		const modelHidden = build('model-hidden', { frontmatter: 'disable-model-invocation: true\n' });
		assert.deepStrictEqual(
			userSkills([...skills, userHidden, modelHidden]).map((skill) => skill.name),
			['pdf-processing', 'figures', 'forms', 'model-hidden'],
		);
		assert.deepStrictEqual(
			modelSkills([...skills, userHidden, modelHidden]).map((skill) => skill.name),
			['pdf-processing', 'figures', 'forms', 'user-hidden'],
		);
	});
});

suite('Skill index', () => {
	const RULES_SUFFIX = `\n\n${SKILL_TRIGGER_RULES}`;
	/** The fixed trigger rules sit after the index and outside its budget. */
	function indexOnly(text: string): string {
		assert.ok(text.endsWith(RULES_SUFFIX), 'the trigger rules follow the index after a blank line');
		return text.slice(0, -RULES_SUFFIX.length);
	}

	test('no model-invocable skill means no block at all', () => {
		assert.strictEqual(skillIndexLines([]), '');
		assert.strictEqual(SKILL_INDEX_MAX_CHARS, 4000);
		assert.strictEqual(skillIndexLines([build('hidden', { frontmatter: 'disable-model-invocation: true\n' })]), '');
		assert.strictEqual(skillIndexLines([build('demo')], 0), '');
	});

	test('one line per skill, qualifying a name that two sources share', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' }), build('figures')];
		const lines = indexOnly(skillIndexLines(skills)).split('\n');
		assert.deepStrictEqual(
			lines.map((line) => line.split(' — ')[0]),
			['- comonad:demo', '- claude:demo', '- figures'],
		);
		assert.strictEqual(lines[2], '- figures — figures does the thing.');
	});

	test('the preview folds whitespace and stops at 240 characters', () => {
		assert.strictEqual(previewDescription('  one\n  two\tthree  '), 'one two three');
		const long = 'word '.repeat(100).trim();
		const line = indexOnly(skillIndexLines([build('demo', { description: long })]));
		const preview = line.slice('- demo — '.length);
		assert.strictEqual(preview.length, SKILL_DESCRIPTION_PREVIEW);
		assert.ok(preview.endsWith('…'));
		assert.strictEqual(line.split('\n').length, 1);
	});

	test('over budget it degrades to one complete names line plus a search hint', () => {
		const skills = ['alpha', 'beta', 'gamma', 'delta'].map((name) =>
			build(name, { description: 'x'.repeat(100) }),
		);
		const budget = 150;
		const text = indexOnly(skillIndexLines(skills, budget));
		const lines = text.split('\n');
		assert.strictEqual(lines.length, 2, 'names line and hint only');
		assert.match(lines[0]!, /^- alpha, beta, gamma, delta$/);
		assert.match(lines[1]!, /^- Too many skills to list in full/);
		assert.ok(!text.includes('x'.repeat(20)), 'no partial description line survives');
		for (const line of lines) {
			assert.ok(line.length <= budget, `${line} fits the budget`);
		}
	});

	test('a budget that fits keeps the descriptions', () => {
		const skills = [build('alpha'), build('beta')];
		const text = indexOnly(skillIndexLines(skills, SKILL_INDEX_MAX_CHARS));
		assert.deepStrictEqual(text.split('\n'), [
			'- alpha — alpha does the thing.',
			'- beta — beta does the thing.',
		]);
	});

	test('the trigger rules follow the index and sit outside its budget', () => {
		const full = indexOnly(skillIndexLines([build('demo')]));
		const text = skillIndexLines([build('demo')], full.length);
		assert.strictEqual(indexOnly(text), full, 'the budget covers the index alone');
		assert.strictEqual(text, `${full}\n\n${SKILL_TRIGGER_RULES}`);
		assert.ok(SKILL_TRIGGER_RULES.includes('picked from the `$` completion'), 'the pick is the only trigger');
		assert.ok(SKILL_TRIGGER_RULES.includes('not a request'), 'a prose name is not a trigger');
		assert.ok(SKILL_TRIGGER_RULES.includes('`skill` tool'), 'a description match still loads through the tool');
		assert.ok(!SKILL_TRIGGER_RULES.includes('names a skill in plain text'), 'prose naming never triggers');
	});
});

suite('Skill formatting', () => {
	const skill = build('demo', { description: 'Extract text.', frontmatter: 'license: MIT\n' });
	const resources = [
		{ path: 'references/FORMS.md', bytes: 12600, kind: 'reference' as const },
		{ path: 'scripts/extract.py', bytes: 3174, kind: 'script' as const },
	];

	test('a load shows identity, hash, resources, the body and the footer', () => {
		const text = formatSkill(skill, resources);
		assert.match(text, /^# Skill: comonad:demo$/m);
		assert.match(text, /^Source: comonad · workspace · \/skills\/demo\/SKILL\.md$/m);
		assert.ok(text.includes(`Hash: sha256:${skill.hash}`));
		assert.match(text, /^License: MIT$/m);
		assert.match(text, /^Resources \(read only when needed; relative to \/skills\/demo\):$/m);
		assert.match(text, /^- references\/FORMS\.md \(12\.3 KB\)$/m);
		assert.match(text, /^- scripts\/extract\.py \(3\.1 KB\)$/m);
		assert.match(text, /^# demo$/m);
		assert.ok(text.includes('\n---\n'));
		assert.ok(text.endsWith(SKILL_FOOTER), 'the fixed guidance footer is last');
	});

	test('a load without resources says so', () => {
		const text = formatSkill(skill, []);
		assert.match(text, /^Resources: none\.$/m);
		assert.ok(text.endsWith(SKILL_FOOTER));
	});

	test('a summary carries the metadata and usage but never the body', () => {
		const text = formatSkillSummary(skill);
		assert.match(text, /^Pick \$comonad:demo in the composer and send a task\.$/m);
		assert.ok(!text.includes('# demo'));
		assert.ok(text.endsWith(SKILL_FOOTER));
		const long = 'word '.repeat(100).trim();
		const full = formatSkillSummary(build('long', { description: long }));
		assert.ok(full.includes(`Description: ${long}`), 'the load shows the whole description');
	});

	test('a summary warns when a flag changes who may load the skill', () => {
		const hidden = build('hidden', {
			frontmatter: 'disable-model-invocation: true\nuser-invocable: false\n',
		});
		const text = formatSkillSummary(hidden);
		assert.match(
			text,
			/^Model invocation: disabled; the model cannot load it\. A user pick \$comonad:hidden still runs it\.$/m,
		);
		assert.match(text, /^User invocation: disabled/m);
	});

	test('a list names each skill and its scope', () => {
		assert.match(formatSkillList([]), /^No skills available\./);
		const text = formatSkillList([skill, build('hidden', { frontmatter: 'disable-model-invocation: true\n' })]);
		assert.match(text, /^Skills \(2\)/);
		assert.match(text, /^The user runs a skill by picking \$name from the `\$` completion in the composer\.$/m);
		assert.match(text, /^- comonad:demo \(workspace\) — Extract text\.$/m);
		assert.match(text, /^- comonad:hidden \(workspace, model-disabled\)/m);
		assert.ok(text.endsWith(SKILL_FOOTER));
	});

	test('a search reports its matches, or says there are none', () => {
		const hit = formatSkillSearch([skill], 'extract');
		assert.match(hit, /^Matches for "extract" \(1\):$/m);
		assert.match(hit, /comonad:demo/);
		const miss = formatSkillSearch([skill], 'nope');
		assert.match(miss, /^No skills match "nope"\./);
		assert.ok(miss.endsWith(SKILL_FOOTER));
	});

	test('sizes are human readable', () => {
		assert.strictEqual(formatBytes(0), '0 B');
		assert.strictEqual(formatBytes(512), '512 B');
		assert.strictEqual(formatBytes(1024), '1.0 KB');
		assert.strictEqual(formatBytes(12600), '12.3 KB');
		assert.strictEqual(formatBytes(2 * 1024 * 1024), '2.0 MB');
	});
});

suite('Skill resources', () => {
	let root: string;
	let outer: string;

	setup(() => {
		root = mkdtempSync(join(tmpdir(), 'comonad-skill-'));
		outer = mkdtempSync(join(tmpdir(), 'comonad-skill-outside-'));
	});

	teardown(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(outer, { recursive: true, force: true });
	});

	function write(path: string, content: string): void {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, 'utf8');
	}

	test('the manifest walks two levels, sorts by path and classifies kinds', async () => {
		write('SKILL.md', '# Demo');
		write('notes.md', 'notes');
		write('helper.sh', 'echo hi');
		write('references/FORMS.md', 'form');
		write('references/deep/more.md', 'more');
		write('references/deep/deeper/too-deep.md', 'too deep');
		write('scripts/extract.py', 'print(1)');
		write('assets/logo.png', 'png');
		write('.private.md', 'hidden');
		write('.git/config', 'git');
		write('node_modules/pkg/index.js', 'module');
		const resources = await listResources(root);
		assert.deepStrictEqual(
			resources.map((resource) => resource.path),
			[
				'assets/logo.png',
				'helper.sh',
				'notes.md',
				'references/FORMS.md',
				'references/deep/more.md',
				'scripts/extract.py',
			],
		);
		const kind = (path: string): string | undefined =>
			resources.find((resource) => resource.path === path)?.kind;
		assert.strictEqual(kind('references/FORMS.md'), 'reference');
		assert.strictEqual(kind('references/deep/more.md'), 'reference');
		assert.strictEqual(kind('scripts/extract.py'), 'script');
		assert.strictEqual(kind('helper.sh'), 'script');
		assert.strictEqual(kind('assets/logo.png'), 'asset');
		assert.strictEqual(kind('notes.md'), 'other');
		assert.strictEqual(resources.find((resource) => resource.path === 'notes.md')?.bytes, 5);
		assert.strictEqual(SKILL_RESOURCE_DEPTH, 2);
	});

	test('symlinks are neither listed nor followed', async () => {
		write('SKILL.md', '# Demo');
		write('notes.md', 'notes');
		write('real/nested.md', 'nested');
		writeFileSync(join(outer, 'secret.md'), 'secret', 'utf8');
		try {
			symlinkSync(join(root, 'notes.md'), join(root, 'link.md'));
			symlinkSync(join(outer), join(root, 'linked'));
			symlinkSync(join(root, 'real'), join(root, 'linked-dir'));
		} catch {
			return;
		}
		const resources = await listResources(root);
		assert.deepStrictEqual(
			resources.map((resource) => resource.path),
			['notes.md', 'real/nested.md'],
		);
	});

	test('the manifest stops at the resource limit', async () => {
		for (let index = 0; index < SKILL_RESOURCE_LIMIT + 5; index += 1) {
			write(`references/file-${String(index).padStart(3, '0')}.md`, 'x');
		}
		const resources = await listResources(root);
		assert.strictEqual(resources.length, SKILL_RESOURCE_LIMIT);
	});

	test('a missing root has no resources', async () => {
		assert.deepStrictEqual(await listResources(join(root, 'nope')), []);
	});
});
