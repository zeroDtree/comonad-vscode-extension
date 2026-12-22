// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'cordis';
import { basename, dirname } from 'node:path';
import { abortable } from '../lib/cancel';
import { appendMemory, memoryDir, readMemory } from '../lib/instructions';
import {
	formatSkill,
	formatSkillList,
	formatSkillSearch,
	listResources,
	modelSkills,
	previewDescription,
	type Skill,
} from '../lib/skills';
import { objectSchema } from '../lib/types';
import { toolset } from '../services/tools';

/** Interaction tools: user questions, subagents, skills and memory. */

export const askTools = toolset([
	{
		name: 'ask_user',
		description:
			'Ask the user a question and wait for the answer. Use when a decision is genuinely ambiguous. ' +
			'In the chat panel the user can always type a custom answer, even when options are offered.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema(
			{
				question: { type: 'string' },
				options: {
					type: 'array',
					items: { type: 'string' },
					description: 'Optional suggested choices; the user may still type a different answer.',
				},
				multi: {
					type: 'boolean',
					description: 'Allow selecting more than one option; typed text is submitted with them.',
				},
			},
			['question'],
		),
		async execute(args, ctx) {
			const { question, options, multi } = args as { question: string; options?: string[]; multi?: boolean };
			// The native quick pick cannot be dismissed here, but Stop must not wait for it.
			const answers = await abortable(ctx.signal, ctx.ask(question, options, multi));
			return answers.join(', ') || '(no answer)';
		},
	},
]);

export function skillTools(ctx: Context): void {
	ctx.tools.register({
		name: 'skill',
		description:
			'List, search or load an Agent Skill. With no argument it lists every skill the model may use; ' +
			'with `query` it searches names and descriptions; with `name` it loads one skill and returns its ' +
			'full instructions, its resource manifest and its hash. The user runs a skill by mentioning $name ' +
			'in their message; this tool is the model-side load. Load a skill before following it.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema({
			name: {
				type: 'string',
				description: 'The skill to load: the canonical `source:name` id, or a bare name that is unique across sources.',
			},
			query: { type: 'string', description: 'Case-insensitive text searched in skill names and descriptions.' },
		}),
		async execute(args, toolCtx) {
			const { name, query } = (args ?? {}) as { name?: string; query?: string };
			const ref = name?.trim();
			if (ref) {
				return loadSkill(ctx, ref, toolCtx.sessionId);
			}
			const available = modelSkills(ctx.catalog.skills);
			const text = query?.trim();
			if (text) {
				return formatSkillSearch(available, text);
			}
			return formatSkillList(available);
		},
	});
}
skillTools.inject = ['tools', 'catalog', 'audit'];

/**
 * Loads one skill: its body, its resource manifest and an audit record. A bare name that matches
 * more than one source, an unknown name, a SKILL.md that would not parse and a model-disabled
 * skill each get their own message; none of them guesses.
 */
async function loadSkill(ctx: Context, ref: string, sessionId: string): Promise<string> {
	const { skill, candidates } = ctx.catalog.find(ref);
	if (skill) {
		if (skill.disableModelInvocation) {
			return (
				`Error: skill ${skill.id} sets disable-model-invocation, so the model cannot load it. ` +
				`Use $${skill.id} to run it explicitly.`
			);
		}
		const resources = await listResources(skill.root);
		ctx.audit.write(sessionId, {
			kind: 'skill',
			skill: skill.id,
			source: skill.source,
			scope: skill.scope,
			path: skill.path,
			hash: skill.hash,
			via: 'tool',
		});
		return formatSkill(skill, resources);
	}
	if (candidates.length > 1) {
		return [
			`Error: skill "${ref}" exists in more than one source; load one by its id:`,
			...candidates.map((candidate) => `- ${candidate.id} (${describe(candidate)}) — ${previewDescription(candidate.description)}`),
		].join('\n');
	}
	const issue = skillIssue(ctx, ref);
	if (issue) {
		return (
			`Error: skill "${ref}" did not load: ${issue.message}. ` +
			`Fix ${issue.path}, or call skill({ query }) to find another skill.`
		);
	}
	const available = modelSkills(ctx.catalog.skills).map((item) => item.id);
	return (
		`Error: unknown skill "${ref}". Available: ${available.join(', ') || '(none)'}. ` +
		'Call skill({ query }) to search by name or description.'
	);
}

/** The parse issue a reference names, so a broken SKILL.md is reported instead of looking unknown. */
function skillIssue(ctx: Context, ref: string) {
	const wanted = ref.trim().toLowerCase();
	const colon = wanted.indexOf(':');
	const source = colon > 0 ? wanted.slice(0, colon) : undefined;
	const name = colon > 0 ? wanted.slice(colon + 1) : wanted;
	return ctx.catalog.skillIssues.find(
		(issue) => basename(dirname(issue.path)).toLowerCase() === name && (!source || issue.source === source),
	);
}

function describe(skill: Skill): string {
	return [skill.scope, ...(skill.disableModelInvocation ? ['model-disabled'] : [])].join(', ');
}

export function memoryTools(ctx: Context): void {
	ctx.tools.register({
		name: 'memory',
		description:
			'Read or append to the agent memory for this project. Remember durable facts, preferences and pitfalls the user asks you to keep.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema(
			{
				action: { type: 'string', enum: ['read', 'append'] },
				text: { type: 'string', description: 'Text to append when action is append. One line per memory.' },
			},
			['action'],
		),
		async execute(args) {
			if (!ctx.settings.get().memory) {
				return 'Error: memory is disabled in settings';
			}
			const { action, text } = args as { action: 'read' | 'append'; text?: string };
			const dir = memoryDir(ctx.host.storage.root, ctx.settings.workspace());
			if (action === 'read') {
				const content = await readMemory(dir);
				return content || '(memory is empty)';
			}
			if (!text?.trim()) {
				return 'Error: text is required for append';
			}
			await appendMemory(dir, text);
			return 'saved to memory';
		},
	});
}
memoryTools.inject = ['tools', 'settings', 'host'];
