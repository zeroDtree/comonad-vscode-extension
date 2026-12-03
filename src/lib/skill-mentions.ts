// SPDX-License-Identifier: AGPL-3.0-only
import { SKILL_REF_PATTERN } from './reference-format';
import { resolveSkill, SKILL_FOOTER, type Skill } from './skills';

/**
 * `$skill` mentions: the parser and the expansion the submit path runs before a turn. The user
 * mentions a skill inline as `$name` or `$source:name`; every mentioned skill's body is injected
 * for that turn. Pure module: it imports only `./skills` — no vscode, cordis or filesystem.
 *
 * Parsing rules (every one of them has a test in the skill-mentions suite):
 * - The trigger is `$`; the fullwidth `＄` is the same trigger. A trigger is a candidate mention
 *   only when the next character is in `[a-z0-9]`.
 * - The ref is the greedy match of `SKILL_REF_PATTERN` (the one ref grammar, shared with the pill
 *   types in `reference-format`), so every SKILL.md name is
 *   mentionable, a digit-led one included. The character after the ref must not belong to
 *   `[a-z0-9_:-]`, otherwise the whole thing is not a mention: `$beta_extra`, `$node_modules` and
 *   `$demo:foo:bar` are not mentions, while the `.` in `$alpha.skill` is a legal boundary.
 * - Escapes: `$$` eats both characters (a literal `$`), and a `$`/`＄` immediately after another
 *   `$`/`＄` never triggers. `$$demo` has no mention.
 * - Case is strict and the first character is checked against `[a-z0-9]`: `$Demo`, `$PATH` and
 *   `$ARGUMENTS` are not mentions, and neither are `$(` or `$ 5`. A ref that matches no skill is
 *   never rewritten and raises the no-match hint only when it is letter-led, so `$1`, `$5x` and a
 *   price like `$5` stay plain prose without a nagging notice.
 * - Link mentions: `[$name](skill://ref)` extracts the ref from the target (`skill://` is stripped,
 *   both sides inside the parentheses are trimmed and spaces between `]` and `(` are allowed);
 *   `[$name]()` falls back to the plain name as an ordinary inline mention. A link without a `$`
 *   — `[beta](/tmp/beta)` — is not a mention.
 * - The same ref counts once; duplicates collapse to the first occurrence.
 */

export interface SkillMention {
	/** The mention without its `$`: `name` or `source:name`, exactly as written. */
	ref: string;
	/**
	 * Full-text offset of the `$` (or `＄`) that opens the mention; the span includes the `$`.
	 * For a `skill://` link mention the span runs from its `$` through the closing `)`.
	 */
	start: number;
	/** Full-text offset one past the mention: the ref, or the `)` of a `skill://` link mention. */
	end: number;
}

/** One skill a mention resolved to: the ref as written and the skill it loads. */
export interface SkillMentionLoad {
	ref: string;
	skill: Skill;
}

export interface SkillMentionExpansion {
	/** The turn text: the injected blocks plus the original text, or the original text unchanged. */
	text: string;
	loads: SkillMentionLoad[];
	/** Why a mention did not load: not user-invocable, ambiguous or unknown. */
	notices: string[];
}

const FULLWIDTH_SIGIL = '\uFF04';
const isSigil = (char: string | undefined): boolean => char === '$' || char === FULLWIDTH_SIGIL;
/** A trigger is only a candidate when the next character is in `[a-z0-9]`. */
const CANDIDATE = /[a-z0-9]/;
/** The greedy ref: every SKILL.md name, a digit-led one included. Built from the one ref grammar. */
const REF = new RegExp('^' + SKILL_REF_PATTERN);
/** A ref followed by one of these is not a mention: `$beta_extra`, `$node_modules`, `$demo:foo:bar`. */
const BOUNDARY = /[a-z0-9_:-]/;
const LINK = /^\[\$([^\]]*)\][ \t]*\(([^)]*)\)/;
const SKILL_URL = 'skill://';

/** Every `$name` / `$source:name` mention in the text, in order, each ref once. */
export function parseSkillMentions(text: string): SkillMention[] {
	const mentions: SkillMention[] = [];
	const seen = new Set<string>();
	const offer = (ref: string, start: number, end: number): void => {
		if (seen.has(ref)) {
			return;
		}
		seen.add(ref);
		mentions.push({ ref, start, end });
	};
	let index = 0;
	while (index < text.length) {
		const char = text[index]!;
		if (isSigil(char)) {
			const next = text[index + 1];
			// `$$` eats both characters as one literal `$`.
			if (isSigil(next)) {
				index += 2;
				continue;
			}
			// A `$` immediately after another `$`/`＄` never triggers (`$$demo` has no mention).
			if (isSigil(text[index - 1])) {
				index += 1;
				continue;
			}
			if (!next || !CANDIDATE.test(next)) {
				index += 1;
				continue;
			}
			const rest = text.slice(index + 1);
			const match = REF.exec(rest);
			if (!match) {
				// Defensive: `CANDIDATE` already guarantees a ref.
				index += 1;
				continue;
			}
			const ref = match[0];
			if (BOUNDARY.test(rest[ref.length] ?? '')) {
				// `$beta_extra`, `$node_modules`, `$demo:foo:bar`: not a mention.
				index += 1;
				continue;
			}
			offer(ref, index, index + 1 + ref.length);
			index += 1 + ref.length;
			continue;
		}
		if (char === '[') {
			const link = LINK.exec(text.slice(index));
			const name = link?.[1]?.trim() ?? '';
			const target = link?.[2]?.trim() ?? '';
			if (link && name && target.startsWith(SKILL_URL)) {
				// `[$name](skill://ref)` extracts the ref from the target; an empty target ref
				// falls back to the plain name. Everything else falls through to inline parsing.
				const ref = target.slice(SKILL_URL.length).trim() || name;
				offer(ref, index + 1, index + link[0].length);
				index += link[0].length;
				continue;
			}
		}
		index += 1;
	}
	return mentions;
}

/**
 * Resolves every mention against the catalog and builds the injected turn text: one `<skill>` block
 * per loaded skill, then the fixed footer, `## Task` and the user's own text. A ref that resolves to
 * nothing, is ambiguous or is not user-invocable produces a notice instead; the user's text is never
 * rewritten. Loads are deduplicated in first-occurrence order.
 */
export function expandSkillMentions(skills: Skill[], text: string): SkillMentionExpansion {
	const loads: SkillMentionLoad[] = [];
	const notices: string[] = [];
	const loaded = new Set<string>();
	const pushLoad = (ref: string, skill: Skill): void => {
		if (loaded.has(skill.id)) {
			return;
		}
		loaded.add(skill.id);
		loads.push({ ref, skill });
	};
	for (const { ref } of parseSkillMentions(text)) {
		const { skill, candidates } = resolveSkill(skills, ref);
		if (skill) {
			if (skill.userInvocable) {
				pushLoad(ref, skill);
			} else {
				notices.push(
					`Skill $${skill.id} is not user-invocable (user-invocable: false). ` +
						'The model can still load it when a task needs it.',
				);
			}
			continue;
		}
		if (candidates.length >= 2) {
			const ids = candidates.map((candidate) => `$${candidate.id}`).join(', ');
			const invocable = candidates.filter((candidate) => candidate.userInvocable);
			if (invocable.length === 1) {
				pushLoad(ref, invocable[0]!);
			} else if (invocable.length === 0) {
				notices.push(
					`Skill "$${ref}" matches ${candidates.length} skills and none of them is user-invocable: ${ids}.`,
				);
			} else {
				notices.push(`Skill "$${ref}" matches more than one skill; mention one by id: ${ids}.`);
			}
			continue;
		}
		if (/^[a-z]/.test(ref)) {
			notices.push(`No skill matches "$${ref}". Run /skills to list the skills you can use.`);
		}
	}
	if (loads.length === 0) {
		return { text, loads, notices };
	}
	const blocks = loads.map(
		({ skill }) =>
			`<skill name="${skill.id}" path="${skill.path}">\n${skill.body || '(the SKILL.md body is empty)'}\n</skill>`,
	);
	return { text: [...blocks, SKILL_FOOTER, '## Task', text].join('\n\n'), loads, notices };
}
