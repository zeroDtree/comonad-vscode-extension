// SPDX-License-Identifier: AGPL-3.0-only
import type { Dirent, Stats } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Service, type Context } from 'cordis';
import { BUILTIN_ROLES, roleRisk, type AgentRole } from '../lib/agents';
import { booleanField, numberField, parseFrontmatter, stringField, stringListField } from '../lib/frontmatter';
import { asStoredWorkMode, MODE_CAPS } from '../lib/policy';
import {
	parseSkill,
	resolveSkill,
	SKILL_FILE_MAX_BYTES,
	SKILL_SOURCES,
	skillRoots,
	type Skill,
	type SkillIssue,
	type SkillResolution,
	type SkillRoot,
	type SkillScope,
	type SkillSource,
} from '../lib/skills';
import { SUBAGENT_CAPABILITIES } from '../lib/subagent';
import type { Capability } from '../lib/types';

/** Skills, subagent roles and custom slash commands discovered from disk. */

export type { Skill, SkillIssue, SkillResolution } from '../lib/skills';
// The prompt index is the plain module's; `agent.ts` asks the catalog for it, so it is re-exported here.
export { skillIndexLines as skillLines } from '../lib/skills';

export interface CustomCommand {
	name: string;
	description: string;
	hint?: string;
	allowedTools?: string[];
	model?: string;
	template: string;
	path: string;
}

declare module 'cordis' {
	interface Context {
		catalog: Catalog;
	}
}

export class Catalog extends Service {
	static inject = ['host', 'log'];

	skills: Skill[] = [];
	/** A SKILL.md that would not load: dropped from the prompt and the tool, kept visible here. */
	skillIssues: SkillIssue[] = [];
	agents: AgentRole[] = [...BUILTIN_ROLES];
	commands: CustomCommand[] = [];

	/** The first read, in flight from the moment the service exists. */
	readonly ready: Promise<void>;

	/** The reads run one at a time, so the read that started first cannot land last. */
	private reading: Promise<void> = Promise.resolve();

	constructor(ctx: Context) {
		super(ctx, 'catalog');
		this.ready = this.reload();
	}

	/** Re-reads every skill, agent and command, after the read before it has finished. */
	reload(): Promise<void> {
		const next = this.reading.then(() => this.read());
		this.reading = next.catch(() => undefined);
		return next;
	}

	private async read(): Promise<void> {
		const host = this.ctx.host;
		const trusted = host.trusted();
		// Project roots exist only for a trusted, non-empty workspace; user roots always do.
		const roots = skillRoots(host.workspace(), host.home(), trusted);
		const project = trusted ? host.workspace() : undefined;
		const user = host.home();
		try {
			const [skills, agents, commands] = await Promise.all([
				loadSkills(roots),
				loadAgents({ project, user }),
				loadCommands({ project, user }),
			]);
			this.skills = skills.skills;
			this.skillIssues = skills.issues;
			this.agents = agents;
			this.commands = commands;
		} catch (error) {
			this.ctx.log.message(`catalog reload failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		this.ctx.emit('catalog/changed');
	}

	/** A canonical `source:name` id, or a bare name that is unique; ambiguity comes back as candidates. */
	find(ref: string): SkillResolution {
		return resolveSkill(this.skills, ref);
	}

	/** The bare-name lookup the `skill` tool still asks by, resolved through `find`. */
	skill(name: string): Skill | undefined {
		return this.find(name).skill;
	}

	agent(name: string | undefined): AgentRole | undefined {
		if (!name) {
			return undefined;
		}
		const wanted = name.trim().toLowerCase();
		return this.agents.find((agent) => agent.id.toLowerCase() === wanted);
	}

	command(name: string): CustomCommand | undefined {
		const wanted = name.trim().toLowerCase();
		return this.commands.find((command) => command.name.toLowerCase() === wanted);
	}
}

export const catalogPlugin = Catalog;

interface LoadedSkills {
	skills: Skill[];
	issues: SkillIssue[];
}

/**
 * Reads every skill root. A skill is a real directory or a symlink to one, read through its
 * `SKILL.md` only; a directory reached twice (through a link, or through two roots) is read
 * once. A SKILL.md that will not load becomes a `SkillIssue` rather than a silent absence.
 */
async function loadSkills(roots: SkillRoot[]): Promise<LoadedSkills> {
	const found: Skill[] = [];
	const issues: SkillIssue[] = [];
	const seen = new Set<string>();
	for (const root of roots) {
		let entries: Dirent[] = [];
		try {
			entries = await readdir(root.path, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const dir = join(root.path, entry.name);
			let real: string;
			try {
				// `stat` follows a link, so a symlinked skill directory is read like a real one.
				if (!(await stat(dir)).isDirectory()) {
					continue;
				}
				real = await realpath(dir);
			} catch {
				continue;
			}
			if (seen.has(real)) {
				continue;
			}
			seen.add(real);
			const file = join(dir, 'SKILL.md');
			let info: Stats;
			try {
				info = await stat(file);
			} catch {
				// A folder without SKILL.md is not a skill; it is not an error worth showing.
				continue;
			}
			if (!info.isFile()) {
				issues.push({ source: root.source, scope: root.scope, path: file, message: 'SKILL.md is not a file' });
				continue;
			}
			if (info.size > SKILL_FILE_MAX_BYTES) {
				issues.push({
					source: root.source,
					scope: root.scope,
					path: file,
					message: `SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024} KB`,
				});
				continue;
			}
			try {
				const parsed = parseSkill({
					text: await readFile(file, 'utf8'),
					file,
					root: dir,
					source: root.source,
					scope: root.scope,
				});
				if (parsed.ok) {
					found.push(parsed.skill);
				} else {
					issues.push(parsed.issue);
				}
			} catch (error) {
				issues.push({
					source: root.source,
					scope: root.scope,
					path: file,
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
	return {
		skills: shadowed(found).sort(compareSkills),
		issues: issues.sort((left, right) => compareText(left.path, right.path)),
	};
}

/**
 * One `source` and name: the project copy hides the user one. Different sources that happen to
 * share a name stay siblings, so the canonical `source:name` id never guesses.
 */
function shadowed(skills: Skill[]): Skill[] {
	const kept = new Map<string, Skill>();
	for (const skill of skills) {
		const key = `${skill.source}:${skill.name}`;
		const existing = kept.get(key);
		if (existing && !(skill.scope === 'workspace' && existing.scope === 'user')) {
			continue;
		}
		kept.set(key, skill);
	}
	return [...kept.values()];
}

/** Name, then the fixed source order, then the project before the user layer. */
function compareSkills(left: Skill, right: Skill): number {
	return (
		compareText(left.name, right.name) ||
		sourceRank(left.source) - sourceRank(right.source) ||
		scopeRank(left.scope) - scopeRank(right.scope)
	);
}

function sourceRank(source: SkillSource): number {
	return SKILL_SOURCES.indexOf(source);
}

function scopeRank(scope: SkillScope): number {
	return scope === 'workspace' ? 0 : 1;
}

/** Code-unit order, so the list reads the same on every host locale. */
function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

async function loadAgents(roots: { project?: string; user?: string }): Promise<AgentRole[]> {
	const custom: AgentRole[] = [];
	for (const root of [roots.project, roots.user]) {
		if (!root) {
			continue;
		}
		const base = join(root, '.comonad', 'agents');
		let entries: Dirent[] = [];
		try {
			entries = await readdir(base, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith('.md')) {
				continue;
			}
			try {
				const file = join(base, entry.name);
				if (!(await stat(file)).isFile()) {
					continue;
				}
				const { data, body } = parseFrontmatter(await readFile(file, 'utf8'));
				const raw = stringField(data, 'name') ?? entry.name.replace(/\.md$/, '');
				const id = raw.trim().toLowerCase();
				if (!/^[a-z0-9][a-z0-9._-]*$/.test(id) || id.length > 64) {
					continue;
				}
				const workMode = asStoredWorkMode(stringField(data, 'mode') ?? stringField(data, 'workMode'), 'ro');
				const declared = stringListField(data, 'capabilities');
				const capabilities: Capability[] = declared?.length
					? declared.filter((capability): capability is Capability =>
							(SUBAGENT_CAPABILITIES as readonly string[]).includes(capability) &&
							MODE_CAPS[workMode].has(capability as Capability),
						)
					: [...MODE_CAPS[workMode]].filter((capability) => SUBAGENT_CAPABILITIES.includes(capability));
				const grant = {
					files: booleanField(data, 'files') === true,
					test: booleanField(data, 'test') === true,
				};
				const turns = numberField(data, 'maxTurns');
				const tools = numberField(data, 'maxTools');
				const tokens = numberField(data, 'maxTokens');
				const milliseconds = numberField(data, 'maxMilliseconds');
				custom.push({
					id,
					title: stringField(data, 'title') ?? id,
					description: stringField(data, 'description') ?? '',
					prompt: body,
					capabilities,
					network: booleanField(data, 'network') === true,
					tools: stringListField(data, 'tools'),
					disallowed: stringListField(data, 'disallowedTools') ?? stringListField(data, 'disallowed'),
					grant,
					risk: roleRisk(capabilities),
					model: stringField(data, 'model'),
					budget: {
						...(turns !== undefined ? { turns } : {}),
						...(tools !== undefined ? { tools } : {}),
						...(tokens !== undefined ? { tokens } : {}),
						...(milliseconds !== undefined ? { milliseconds } : {}),
					},
					builtin: false,
				});
			} catch {
				continue;
			}
		}
	}
	const overridden = new Set(custom.map((agent) => agent.id));
	return [...BUILTIN_ROLES.filter((agent) => !overridden.has(agent.id)), ...custom].sort((left, right) =>
		left.id.localeCompare(right.id),
	);
}

async function loadCommands(roots: { project?: string; user?: string }): Promise<CustomCommand[]> {
	const commands: CustomCommand[] = [];
	for (const root of [roots.project, roots.user]) {
		if (!root) {
			continue;
		}
		const base = join(root, '.comonad', 'commands');
		let entries: Dirent[] = [];
		try {
			entries = await readdir(base, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith('.md')) {
				continue;
			}
			try {
				const file = join(base, entry.name);
				if (!(await stat(file)).isFile()) {
					continue;
				}
				const { data, body } = parseFrontmatter(await readFile(file, 'utf8'));
				commands.push({
					name: stringField(data, 'name') ?? entry.name.replace(/\.md$/, ''),
					description: stringField(data, 'description') ?? '',
					hint: stringField(data, 'argument-hint') ?? stringField(data, 'hint'),
					allowedTools: stringListField(data, 'allowed-tools'),
					model: stringField(data, 'model'),
					template: body,
					path: file,
				});
			} catch {
				continue;
			}
		}
	}
	return commands.sort((left, right) => left.name.localeCompare(right.name));
}
