// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import type { ReferenceLike } from '../lib/reference-format';
import { parseSkill, SKILL_FOOTER, type Skill, type SkillSource } from '../lib/skills';
import { expandSkillMentions, type SkillMentionLoad } from '../lib/skill-mentions';

/**
 * The pick-driven skill expansion: only a skill pick loads anything, prose `$name` is inert, and
 * the suite pins the injected shape (block, footer, `## Task`), the pick order and deduplication,
 * the user-invocable gate, both ambiguity branches, the stale notice, the idempotence guard, the
 * seam assembly of an already-expanded text, and the no-pick passthrough with zero notices.
 */

interface BuildOptions {
	source?: SkillSource;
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
		scope: 'workspace',
	});
	assert.ok(parsed.ok, `expected ${JSON.stringify(name)} to parse`);
	return parsed.skill;
}

/** One skill pick as the composer sends it; the expansion reads only the request. */
function pick(ref: string): { request: ReferenceLike } {
	return { request: { kind: 'skill', path: ref } };
}

/** A non-skill pick: never a skill load, however it is named. */
function filePick(path: string): { request: ReferenceLike } {
	return { request: { kind: 'file', path } };
}

function loadIds(loads: SkillMentionLoad[]): string[] {
	return loads.map((load) => load.skill.id);
}

suite('Skill pick expansion', () => {
	test('no pick returns the text unchanged, with no loads and no notices', () => {
		const text = 'plain prose $demo $skill $nope and a $PATH variable';
		assert.deepStrictEqual(expandSkillMentions([build('demo')], text, []), { text, loads: [], notices: [] });
		// A file pick beside the prose changes nothing: only a skill pick is a load.
		assert.deepStrictEqual(expandSkillMentions([build('demo')], text, [filePick('a.ts')]), {
			text,
			loads: [],
			notices: [],
		});
	});

	test('one pick injects one block, the footer, ## Task and the original text', () => {
		const skill = build('demo', { body: '# demo\n\nDo the thing.\n' });
		const text = 'run $demo now';
		const expansion = expandSkillMentions([skill], text, [pick('demo')]);
		const block = `<skill name="comonad:demo" path="/skills/demo/SKILL.md">\n# demo\n\nDo the thing.\n</skill>`;
		assert.strictEqual(expansion.text, [block, SKILL_FOOTER, '## Task', text].join('\n\n'));
		assert.deepStrictEqual(
			expansion.loads.map((load) => [load.ref, load.skill.id]),
			[['demo', 'comonad:demo']],
		);
		assert.deepStrictEqual(expansion.notices, []);
	});

	test('an empty body gets the placeholder inside the block', () => {
		const expansion = expandSkillMentions([build('demo', { body: '' })], '$demo', [pick('demo')]);
		assert.ok(expansion.text.includes('\n(the SKILL.md body is empty)\n'));
	});

	test('every pick is loaded in span order', () => {
		const skills = [build('alpha'), build('beta')];
		const text = 'x $beta y $alpha z';
		const expansion = expandSkillMentions(skills, text, [pick('beta'), pick('alpha')]);
		const blocks = expansion.loads.map(
			({ skill }) => `<skill name="${skill.id}" path="${skill.path}">\n${skill.body}\n</skill>`,
		);
		assert.strictEqual(expansion.text, [...blocks, SKILL_FOOTER, '## Task', text].join('\n\n'));
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.ref),
			['beta', 'alpha'],
		);
	});

	test('the same skill is taken once, whichever ref named it', () => {
		const expansion = expandSkillMentions([build('alpha')], '$alpha $comonad:alpha $alpha', [
			pick('alpha'),
			pick('comonad:alpha'),
			pick('alpha'),
		]);
		assert.deepStrictEqual(loadIds(expansion.loads), ['comonad:alpha']);
		assert.strictEqual(expansion.text.split('<skill ').length - 1, 1);
	});

	test('a skill that is not user-invocable is refused with a notice', () => {
		const hidden = build('hidden', { frontmatter: 'user-invocable: false\n' });
		const text = 'run $hidden now';
		const expansion = expandSkillMentions([hidden], text, [pick('hidden')]);
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'Skill $comonad:hidden is not user-invocable (user-invocable: false). ' +
				'The model can still load it when a task needs it.',
		]);
		assert.strictEqual(expansion.text, text);
	});

	test('disable-model-invocation does not block an explicit user pick', () => {
		const hidden = build('hidden', { frontmatter: 'disable-model-invocation: true\n' });
		const expansion = expandSkillMentions([hidden], '$hidden', [pick('hidden')]);
		assert.deepStrictEqual(loadIds(expansion.loads), ['comonad:hidden']);
	});

	test('an ambiguous pick with no user-invocable candidate lists them all', () => {
		const skills = [
			build('demo', { source: 'comonad', frontmatter: 'user-invocable: false\n' }),
			build('demo', { source: 'claude', frontmatter: 'user-invocable: false\n' }),
		];
		const text = 'use $demo';
		const expansion = expandSkillMentions(skills, text, [pick('demo')]);
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'Skill "$demo" matches 2 skills and none of them is user-invocable: $comonad:demo, $claude:demo.',
		]);
		assert.strictEqual(expansion.text, text);
	});

	test('an ambiguous pick with two user-invocable candidates asks for an id', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' })];
		const expansion = expandSkillMentions(skills, 'use $demo', [pick('demo')]);
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'Skill "$demo" matches more than one skill; pick one by id: $comonad:demo, $claude:demo.',
		]);
	});

	test('an ambiguous pick with exactly one user-invocable candidate loads it', () => {
		const skills = [
			build('demo', { source: 'comonad', frontmatter: 'user-invocable: false\n' }),
			build('demo', { source: 'claude' }),
		];
		const expansion = expandSkillMentions(skills, '$demo', [pick('demo')]);
		assert.deepStrictEqual(
			expansion.loads.map((load) => [load.ref, load.skill.id]),
			[['demo', 'claude:demo']],
		);
		assert.deepStrictEqual(expansion.notices, []);
	});

	test('a source:name pick sidesteps ambiguity', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' })];
		const expansion = expandSkillMentions(skills, '$comonad:demo', [pick('comonad:demo')]);
		assert.deepStrictEqual(loadIds(expansion.loads), ['comonad:demo']);
		assert.deepStrictEqual(expansion.notices, []);
	});

	test('a pick that no longer resolves is stale and always notices', () => {
		const text = 'run $nope now';
		const expansion = expandSkillMentions([build('demo')], text, [pick('nope')]);
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, ['Skill "$nope" is no longer available.']);
		assert.strictEqual(expansion.text, text);
		// A pick had a source: a digit-led ref notices too, with no letter-led exemption.
		assert.deepStrictEqual(expandSkillMentions([build('demo')], '$1', [pick('1')]).notices, [
			'Skill "$1" is no longer available.',
		]);
	});

	test('a pick whose block the text already carries is skipped whole', () => {
		const skill = build('demo');
		const block = `<skill name="comonad:demo" path="/skills/demo/SKILL.md">\n${skill.body}\n</skill>`;
		const text = `${block}\n\n${SKILL_FOOTER}\n\n## Task\n\nrun $demo now`;
		const expansion = expandSkillMentions([skill], text, [pick('demo')]);
		assert.deepStrictEqual(expansion, { text, loads: [], notices: [] }, 'no second injection, no load, no notice');
	});

	test('a resend of an expanded prompt never injects a block twice', () => {
		const skill = build('demo');
		const input = 'look $demo now';
		const first = expandSkillMentions([skill], input, [pick('demo')]);
		assert.strictEqual(first.loads.length, 1);
		// The resend carries the stored text and the pills shifted onto it: same pick, no new block.
		const shift = first.text.length - input.length;
		const moved = [{ start: 5 + shift, end: 10 + shift, request: { kind: 'skill' as const, path: 'demo' } }];
		const second = expandSkillMentions([skill], first.text, moved);
		assert.deepStrictEqual(second, { text: first.text, loads: [], notices: [] });
		assert.strictEqual(first.text.split('<skill ').length - 1, 1);
	});

	test('an already-expanded text gets only the new blocks prepended (the seam)', () => {
		const alpha = build('alpha');
		const beta = build('beta');
		const input = 'look $alpha now';
		const first = expandSkillMentions([alpha], input, [pick('alpha')]);
		const grown = `${first.text}\n\nand $beta now`;
		const expansion = expandSkillMentions([alpha, beta], grown, [pick('alpha'), pick('beta')]);
		assert.deepStrictEqual(loadIds(expansion.loads), ['comonad:beta'], 'the old pick is skipped, the new one loads');
		assert.ok(expansion.text.startsWith('<skill name="comonad:beta"'), 'the new block leads the text');
		assert.ok(expansion.text.endsWith(grown), 'the text stays the exact suffix');
		assert.strictEqual(
			expansion.text,
			`<skill name="comonad:beta" path="/skills/beta/SKILL.md">\n${beta.body}\n</skill>\n\n${grown}`,
			'no second footer and no second ## Task',
		);
		assert.strictEqual(expansion.text.split(SKILL_FOOTER).length - 1, 1);
		assert.strictEqual(expansion.text.split('## Task').length - 1, 1);
		// The suffix shift the panel stores by still moves every pill onto its notation.
		const notation = '\x24alpha';
		const at = grown.indexOf(notation);
		assert.ok(at >= 0, 'the pill notation is in the text');
		const shift = expansion.text.length - grown.length;
		assert.strictEqual(expansion.text.slice(at + shift, at + shift + notation.length), notation);
	});

	test('loads and notices come together, one block per load', () => {
		const skills = [build('demo'), build('hidden', { frontmatter: 'user-invocable: false\n' })];
		const text = '$demo then $hidden then $nope';
		const expansion = expandSkillMentions(skills, text, [pick('demo'), pick('hidden'), pick('nope')]);
		assert.deepStrictEqual(loadIds(expansion.loads), ['comonad:demo']);
		assert.deepStrictEqual(expansion.notices, [
			'Skill $comonad:hidden is not user-invocable (user-invocable: false). ' +
				'The model can still load it when a task needs it.',
			'Skill "$nope" is no longer available.',
		]);
		assert.ok(expansion.text.startsWith('<skill name="comonad:demo" path='));
		assert.ok(expansion.text.endsWith(`## Task\n\n${text}`));
	});
});
