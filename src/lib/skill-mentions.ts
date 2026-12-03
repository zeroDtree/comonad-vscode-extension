// SPDX-License-Identifier: AGPL-3.0-only
import type { ReferenceLike } from './reference-format';
import { resolveSkill, SKILL_FOOTER, type Skill } from './skills';

/**
 * Skill picks: the expansion the submit paths run before a turn. A skill loads only when the user
 * picked it from the `$` completion — a pick is a pill whose request names the skill (`kind` is
 * `skill`, `path` is the ref `name` or `source:name`). Nothing here reads the text for sigils:
 * typed or pasted `$name` is inert prose — it never expands, never notices and never loads. Pure
 * module: it imports only `./reference-format` and `./skills` — no vscode, cordis or filesystem.
 *
 * Behavior (every rule has a test in the skill-mentions suite):
 * - Only skill picks count, in span order; a file, folder or symbol pick is ignored, and the same
 *   skill — one resolved id — is taken once whichever ref named it.
 * - Every ref resolves through `resolveSkill`: a single hit loads when it is user-invocable and
 *   refuses with a notice when it is not (`disable-model-invocation` never blocks a user pick); a
 *   bare name with several candidates takes the one user-invocable among them when there is exactly
 *   one, and otherwise notices with the candidate ids; a ref that resolves to nothing is stale, and
 *   because a pick always had a source it always notices.
 * - Idempotence: when the text already carries the `<skill name="<id>">` block of the resolved
 *   skill, that pick is skipped — no second injection, no load and no audit row — so an edit or a
 *   resend of an already-expanded prompt never doubles a block.
 * - Assembly: no load leaves the text untouched. Otherwise one `<skill>` block per load leads the
 *   text; when the text already contains `SKILL_FOOTER` (the expanded shape, e.g. an edit resend)
 *   the new blocks are prepended alone, and otherwise the blocks wrap the text as blocks, the
 *   footer, `## Task` and the text. Both shapes keep the user's text as the exact suffix, so the
 *   caller shifts every span by `newLength - oldLength`.
 */

/** One skill a pick resolved to: the ref as the pick wrote it and the skill it loads. */
export interface SkillMentionLoad {
	/** The skill ref from the pick: `name` or `source:name`, exactly as the pill wrote it. */
	ref: string;
	skill: Skill;
}

export interface SkillMentionExpansion {
	/** The turn text: the injected blocks plus the original text, or the original text unchanged. */
	text: string;
	/** Every loaded skill, in pick order, once per resolved id; the callers audit each one. */
	loads: SkillMentionLoad[];
	/** Why a pick did not load: not user-invocable, ambiguous or no longer available. */
	notices: string[];
}

/** The body a block shows when the SKILL.md carries no instructions. */
const EMPTY_BODY = '(the SKILL.md body is empty)';

/** The one block shape: the marker the idempotence guard greps for is its opening tag. */
function skillBlock(skill: Skill): string {
	return `<skill name="${skill.id}" path="${skill.path}">\n${skill.body || EMPTY_BODY}\n</skill>`;
}

function injectedMarker(id: string): string {
	// The opening prefix with the closing quote: it matches the block this module writes (whose tag
	// carries `path` too) and the bare marker form alike, and a longer id cannot collide.
	return '<skill name="' + id + '"';
}

/**
 * Expands the skill picks a prompt carries into the turn text: one `<skill>` block per loaded
 * skill, then — for a fresh prompt — the fixed footer, `## Task` and the user's own text. A pick
 * whose skill is not user-invocable, is ambiguous or is gone produces a notice instead; the user's
 * text is never rewritten, and text without skill picks comes back untouched with no notices.
 */
export function expandSkillMentions(
	skills: Skill[],
	text: string,
	spans: readonly { request: ReferenceLike }[],
): SkillMentionExpansion {
	const loads: SkillMentionLoad[] = [];
	const notices: string[] = [];
	/** Resolved ids and one key per unresolved ref: a pick is handled once, and so is its notice. */
	const handled = new Set<string>();
	const take = (ref: string, skill: Skill): void => {
		// The text already carries this skill's block (an edit or resend): skip the pick whole.
		if (text.includes(injectedMarker(skill.id))) {
			return;
		}
		loads.push({ ref, skill });
	};
	for (const { request } of spans) {
		if (request.kind !== 'skill') {
			continue;
		}
		const ref = request.path;
		const { skill, candidates } = resolveSkill(skills, ref);
		if (skill) {
			if (handled.has(skill.id)) {
				continue;
			}
			handled.add(skill.id);
			if (!skill.userInvocable) {
				notices.push(
					`Skill $${skill.id} is not user-invocable (user-invocable: false). ` +
						'The model can still load it when a task needs it.',
				);
				continue;
			}
			take(ref, skill);
			continue;
		}
		if (candidates.length >= 2) {
			const ids = candidates.map((candidate) => `$${candidate.id}`).join(', ');
			const invocable = candidates.filter((candidate) => candidate.userInvocable);
			if (invocable.length === 1) {
				const target = invocable[0]!;
				if (handled.has(target.id)) {
					continue;
				}
				handled.add(target.id);
				take(ref, target);
				continue;
			}
			if (handled.has(`?${ref}`)) {
				continue;
			}
			handled.add(`?${ref}`);
			if (invocable.length === 0) {
				notices.push(
					`Skill "$${ref}" matches ${candidates.length} skills and none of them is user-invocable: ${ids}.`,
				);
			} else {
				notices.push(`Skill "$${ref}" matches more than one skill; pick one by id: ${ids}.`);
			}
			continue;
		}
		// A pick always had a source, so a ref that resolves to nothing always notices.
		if (handled.has(`!${ref}`)) {
			continue;
		}
		handled.add(`!${ref}`);
		notices.push(`Skill "$${ref}" is no longer available.`);
	}
	if (loads.length === 0) {
		return { text, loads, notices };
	}
	const blocks = loads.map(({ skill }) => skillBlock(skill));
	// Already the expanded shape (an edit resend): the new blocks join the front and nothing wraps
	// twice. Either way the user's text stays the exact suffix, so the span shift holds.
	if (text.includes(SKILL_FOOTER)) {
		return { text: `${blocks.join('\n\n')}\n\n${text}`, loads, notices };
	}
	return { text: [...blocks, SKILL_FOOTER, '## Task', text].join('\n\n'), loads, notices };
}
