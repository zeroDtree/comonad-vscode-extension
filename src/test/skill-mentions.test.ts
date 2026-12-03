// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { parseSkill, SKILL_FOOTER, type Skill, type SkillSource } from '../lib/skills';
import { expandSkillMentions, parseSkillMentions, type SkillMention } from '../lib/skill-mentions';

/**
 * The `$name` mention parser and expansion: trigger and escape rules, ref boundaries, case
 * strictness, link mentions, deduplication, the user-invocable gate, ambiguity and miss notices,
 * and the exact shape of the injected turn text.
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

function refs(text: string): string[] {
	return parseSkillMentions(text).map((mention) => mention.ref);
}

suite('Skill mention parsing', () => {
	test('a bare mention captures the ref and the span that includes the $', () => {
		const text = 'run $demo now';
		const mentions = parseSkillMentions(text);
		assert.deepStrictEqual(mentions, [{ ref: 'demo', start: 4, end: 9 }]);
		assert.strictEqual(text.slice(mentions[0]!.start, mentions[0]!.end), '$demo');
	});

	test('the ref is greedy: source:name and hyphens belong to it', () => {
		assert.deepStrictEqual(refs('$comonad:demo'), ['comonad:demo']);
		assert.deepStrictEqual(refs('$alpha-beta2'), ['alpha-beta2']);
		assert.deepStrictEqual(refs('$a:b-c'), ['a:b-c']);
		const text = '[$demo](skill://comonad:demo)';
		const [only] = parseSkillMentions(text);
		assert.strictEqual(only?.ref, 'comonad:demo');
		assert.strictEqual(text.slice(only!.start, only!.start + 5), '$demo');
		assert.strictEqual(only!.end, text.length, 'a link mention runs through the closing )');
	});

	test('a dot is a legal boundary; CJK adjacency does not matter', () => {
		assert.deepStrictEqual(refs('$alpha.skill'), ['alpha']);
		assert.deepStrictEqual(refs('看$a.ts'), ['a']);
		const mentions = parseSkillMentions('看$a.ts');
		assert.strictEqual(mentions[0]!.start, 1);
		assert.strictEqual(mentions[0]!.end, 3);
	});

	test('a ref followed by [a-z0-9_:-] is not a mention at all', () => {
		assert.deepStrictEqual(parseSkillMentions('$beta_extra'), []);
		assert.deepStrictEqual(parseSkillMentions('$node_modules'), []);
		assert.deepStrictEqual(parseSkillMentions('$demo:foo:bar'), []);
		assert.deepStrictEqual(parseSkillMentions('$demo:'), []);
		assert.deepStrictEqual(parseSkillMentions('$demo-x_'), []);
		assert.deepStrictEqual(refs('$demo.$beta_extra.x'), ['demo']);
	});

	test('$$ eats both characters and a $ right after a sigil never triggers', () => {
		assert.deepStrictEqual(parseSkillMentions('$$demo'), []);
		assert.deepStrictEqual(parseSkillMentions('$＄demo'), []);
		assert.deepStrictEqual(parseSkillMentions('＄$demo'), []);
		assert.deepStrictEqual(parseSkillMentions('$$$demo'), [], 'the third $ is right after the second');
		assert.deepStrictEqual(refs('$$demo and $real'), ['real']);
		assert.deepStrictEqual(refs('$x$$demo'), ['x']);
	});

	test('case is strict and a trigger must be followed by [a-z0-9]', () => {
		for (const text of ['$Demo', '$PATH', '$ARGUMENTS', '$(', '$ 5', '$-x', '$_x', '$', '$$']) {
			assert.deepStrictEqual(parseSkillMentions(text), [], text);
		}
	});

	test('a digit-led ref parses like any SKILL.md name', () => {
		assert.deepStrictEqual(refs('$2024-report and $1 and $5x'), ['2024-report', '1', '5x']);
		assert.deepStrictEqual(refs('$1.50 and $5'), ['1', '5']);
	});

	test('the fullwidth ＄ is the same trigger', () => {
		const text = '＄demo';
		assert.deepStrictEqual(parseSkillMentions(text), [{ ref: 'demo', start: 0, end: 5 }]);
		assert.strictEqual(text.slice(0, 5), '＄demo');
	});

	test('a link mention extracts the skill:// target, trimmed, spaces allowed', () => {
		assert.deepStrictEqual(refs('[$demo](skill://comonad:demo)'), ['comonad:demo']);
		assert.deepStrictEqual(refs('[$demo](  skill://comonad:demo  )'), ['comonad:demo']);
		assert.deepStrictEqual(refs('[$demo] ( skill://comonad:demo )'), ['comonad:demo']);
		assert.deepStrictEqual(refs('[$demo](skill://)'), ['demo'], 'an empty target ref falls back to the name');
	});

	test('[$name]() falls back to the plain name as an inline mention', () => {
		assert.deepStrictEqual(parseSkillMentions('[$demo]()'), [{ ref: 'demo', start: 1, end: 6 }]);
		assert.deepStrictEqual(refs('[$comonad:demo]()'), ['comonad:demo']);
	});

	test('a link without a $ is never a mention', () => {
		assert.deepStrictEqual(parseSkillMentions('[beta](/tmp/beta)'), []);
		assert.deepStrictEqual(parseSkillMentions('[gamma](skill://gamma)'), []);
		assert.deepStrictEqual(refs('see [beta](/tmp/beta) and [$gamma](skill://gamma)'), ['gamma']);
	});

	test('the same ref counts once, keeping its first occurrence', () => {
		const text = '$alpha x $beta y $alpha';
		const mentions = parseSkillMentions(text);
		assert.deepStrictEqual(
			mentions.map((mention) => [mention.ref, mention.start]),
			[
				['alpha', 0],
				['beta', 9],
			],
		);
		const mixed = '[$demo](skill://demo) then $demo';
		assert.deepStrictEqual(parseSkillMentions(mixed).map((m: SkillMention) => [m.ref, m.start]), [['demo', 1]]);
	});

	test('several mentions in one message are all kept, in order', () => {
		assert.deepStrictEqual(refs('$beta and $alpha and $comonad:demo'), ['beta', 'alpha', 'comonad:demo']);
	});
});

suite('Skill mention expansion', () => {
	test('no mention returns the text unchanged', () => {
		const text = 'plain text $PATH and $$demo and $beta_extra';
		assert.deepStrictEqual(expandSkillMentions([build('demo')], text), { text, loads: [], notices: [] });
	});

	test('one mention injects one block, the footer, ## Task and the original text', () => {
		const skill = build('demo', { body: '# demo\n\nDo the thing.\n' });
		const expansion = expandSkillMentions([skill], 'run $demo now');
		const block = `<skill name="comonad:demo" path="/skills/demo/SKILL.md">\n# demo\n\nDo the thing.\n</skill>`;
		assert.strictEqual(expansion.text, [block, SKILL_FOOTER, '## Task', 'run $demo now'].join('\n\n'));
		assert.deepStrictEqual(
			expansion.loads.map((load) => [load.ref, load.skill.id]),
			[['demo', 'comonad:demo']],
		);
		assert.deepStrictEqual(expansion.notices, []);
	});

	test('an empty body gets the placeholder inside the block', () => {
		const skill = build('demo', { body: '' });
		const expansion = expandSkillMentions([skill], '$demo');
		assert.ok(expansion.text.includes('\n(the SKILL.md body is empty)\n'));
	});

	test('every mention is loaded, in first-occurrence order', () => {
		const skills = [build('alpha'), build('beta')];
		const text = 'x $beta y $alpha z';
		const expansion = expandSkillMentions(skills, text);
		const blocks = expansion.loads.map(
			({ skill }) => `<skill name="${skill.id}" path="${skill.path}">\n${skill.body}\n</skill>`,
		);
		assert.strictEqual(expansion.text, [...blocks, SKILL_FOOTER, '## Task', text].join('\n\n'));
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.ref),
			['beta', 'alpha'],
		);
	});

	test('the same skill is injected once even through different refs', () => {
		const expansion = expandSkillMentions([build('alpha')], '$alpha $comonad:alpha $alpha');
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.skill.id),
			['comonad:alpha'],
		);
		assert.strictEqual(expansion.text.split('<skill ').length - 1, 1);
	});

	test('a skill that is not user-invocable is refused with a notice', () => {
		const hidden = build('hidden', { frontmatter: 'user-invocable: false\n' });
		const expansion = expandSkillMentions([hidden], 'run $hidden now');
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'Skill $comonad:hidden is not user-invocable (user-invocable: false). ' +
				'The model can still load it when a task needs it.',
		]);
		assert.strictEqual(expansion.text, 'run $hidden now');
	});

	test('disable-model-invocation does not block an explicit user mention', () => {
		const hidden = build('hidden', { frontmatter: 'disable-model-invocation: true\n' });
		const expansion = expandSkillMentions([hidden], '$hidden');
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.skill.id),
			['comonad:hidden'],
		);
	});

	test('an ambiguous ref with no user-invocable candidate lists them all', () => {
		const skills = [
			build('demo', { source: 'comonad', frontmatter: 'user-invocable: false\n' }),
			build('demo', { source: 'claude', frontmatter: 'user-invocable: false\n' }),
		];
		const expansion = expandSkillMentions(skills, 'use $demo');
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'Skill "$demo" matches 2 skills and none of them is user-invocable: $comonad:demo, $claude:demo.',
		]);
		assert.strictEqual(expansion.text, 'use $demo');
	});

	test('an ambiguous ref with two user-invocable candidates asks for an id', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' })];
		const expansion = expandSkillMentions(skills, 'use $demo');
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'Skill "$demo" matches more than one skill; mention one by id: $comonad:demo, $claude:demo.',
		]);
	});

	test('an ambiguous ref with exactly one user-invocable candidate loads it', () => {
		const skills = [
			build('demo', { source: 'comonad', frontmatter: 'user-invocable: false\n' }),
			build('demo', { source: 'claude' }),
		];
		const expansion = expandSkillMentions(skills, '$demo');
		assert.deepStrictEqual(
			expansion.loads.map((load) => [load.ref, load.skill.id]),
			[['demo', 'claude:demo']],
		);
		assert.deepStrictEqual(expansion.notices, []);
	});

	test('a source:name ref sidesteps ambiguity', () => {
		const skills = [build('demo', { source: 'comonad' }), build('demo', { source: 'claude' })];
		const expansion = expandSkillMentions(skills, '$comonad:demo');
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.skill.id),
			['comonad:demo'],
		);
		assert.deepStrictEqual(expansion.notices, []);
	});

	test('an unknown ref gets a notice and keeps the text', () => {
		const expansion = expandSkillMentions([build('demo')], 'run $nope now');
		assert.deepStrictEqual(expansion.loads, []);
		assert.deepStrictEqual(expansion.notices, [
			'No skill matches "$nope". Run /skills to list the skills you can use.',
		]);
		assert.strictEqual(expansion.text, 'run $nope now');
	});

	test('a ref that matches nothing raises no notice unless it is letter-led', () => {
		const text = '[$x](skill://PATH) and [$y](skill://1) and $1 and $5x';
		assert.deepStrictEqual(expandSkillMentions([build('demo')], text), { text, loads: [], notices: [] });
	});

	test('a digit-led skill name loads like any other', () => {
		const expansion = expandSkillMentions([build('2024-report')], 'run $2024-report now');
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.skill.id),
			['comonad:2024-report'],
		);
		assert.deepStrictEqual(expansion.notices, []);
		assert.ok(expansion.text.startsWith('<skill name="comonad:2024-report" path='));
	});

	test('loads and notices come together, one block per load', () => {
		const skills = [build('demo'), build('hidden', { frontmatter: 'user-invocable: false\n' })];
		const expansion = expandSkillMentions(skills, '$demo then $hidden then $nope');
		assert.deepStrictEqual(
			expansion.loads.map((load) => load.skill.id),
			['comonad:demo'],
		);
		assert.deepStrictEqual(expansion.notices, [
			'Skill $comonad:hidden is not user-invocable (user-invocable: false). ' +
				'The model can still load it when a task needs it.',
			'No skill matches "$nope". Run /skills to list the skills you can use.',
		]);
		assert.ok(expansion.text.startsWith('<skill name="comonad:demo" path='));
		assert.ok(expansion.text.endsWith(`## Task\n\n$demo then $hidden then $nope`));
	});
});