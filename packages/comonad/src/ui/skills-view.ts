// SPDX-License-Identifier: AGPL-3.0-only
import { basename, dirname } from 'node:path';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { SKILL_SOURCES, type Skill, type SkillIssue, type SkillScope, type SkillSource } from '../lib/skills';
import { registerCommand } from './register';

/**
 * Every skill the catalog found, in Comonad's side bar: the project layer and the user layer, each
 * split by the four discovery conventions, with the SKILL.md files that would not load kept visible in
 * their own group. The view is read-only — it opens a skill, reveals its folder and copies the
 * `$<id> ` mention line; discovery, model invocation and user invocation stay the catalog's business.
 */

const SCOPES: readonly SkillScope[] = ['workspace', 'user'];
const SCOPE_LABELS: Record<SkillScope, string> = { workspace: 'Workspace', user: 'User' };

type Node =
	| { kind: 'scope'; scope: SkillScope; skills: Skill[] }
	| { kind: 'source'; scope: SkillScope; source: SkillSource; skills: Skill[] }
	| { kind: 'skill'; skill: Skill }
	| { kind: 'issues'; issues: SkillIssue[] }
	| { kind: 'issue'; issue: SkillIssue }
	| { kind: 'empty' };

/**
 * What the two invocation switches add up to: `model-only` when only the model may load the skill,
 * `user-only` when only a `$name` mention may, `disabled` when neither may and the skill is metadata alone.
 */
function status(skill: Skill): string | undefined {
	if (skill.disableModelInvocation && !skill.userInvocable) {
		return 'disabled';
	}
	if (!skill.userInvocable) {
		return 'model-only';
	}
	if (skill.disableModelInvocation) {
		return 'user-only';
	}
	return undefined;
}

export function skillsView(ctx: Context): void {
	const emitter = new vscode.EventEmitter<void>();

	/** The sources that actually have a skill in this scope, in the fixed `comonad/claude/codex/copilot` order. */
	const bySource = (scope: SkillScope, list: Skill[]): Node[] =>
		SKILL_SOURCES.map((source) => ({
			kind: 'source' as const,
			scope,
			source,
			skills: list.filter((skill) => skill.scope === scope && skill.source === source),
		})).filter((node) => node.skills.length > 0);

	const provider: vscode.TreeDataProvider<Node> = {
		onDidChangeTreeData: emitter.event,
		getTreeItem: (node) => {
			switch (node.kind) {
				case 'scope': {
					const item = new vscode.TreeItem(SCOPE_LABELS[node.scope], vscode.TreeItemCollapsibleState.Expanded);
					item.id = `scope:${node.scope}`;
					item.contextValue = 'comonad.skillScope';
					item.description = `${node.skills.length} skill${node.skills.length === 1 ? '' : 's'}`;
					item.iconPath = new vscode.ThemeIcon(node.scope === 'workspace' ? 'root-folder' : 'home');
					return item;
				}
				case 'source': {
					const item = new vscode.TreeItem(node.source, vscode.TreeItemCollapsibleState.Expanded);
					item.id = `source:${node.scope}:${node.source}`;
					item.contextValue = 'comonad.skillSource';
					item.description = String(node.skills.length);
					item.iconPath = new vscode.ThemeIcon('folder');
					item.tooltip = `${node.source} skills · ${node.scope}`;
					return item;
				}
				case 'issues': {
					const item = new vscode.TreeItem('Issues', vscode.TreeItemCollapsibleState.Expanded);
					item.id = 'issues';
					item.contextValue = 'comonad.skillIssues';
					item.description = String(node.issues.length);
					item.iconPath = new vscode.ThemeIcon('warning');
					item.tooltip = 'SKILL.md files that would not load; they are not offered to the model or to $name mentions.';
					return item;
				}
				case 'issue': {
					const item = new vscode.TreeItem(basename(dirname(node.issue.path)), vscode.TreeItemCollapsibleState.None);
					item.id = `issue:${node.issue.path}`;
					item.contextValue = 'comonad.skillIssue';
					item.iconPath = new vscode.ThemeIcon('warning');
					item.description = `${node.issue.source} · ${node.issue.scope}`;
					item.tooltip = `${node.issue.path}\n${node.issue.message}`;
					item.command = { command: 'comonad.skills.open', title: 'Open the skill file', arguments: [node] };
					return item;
				}
				case 'empty': {
					const item = new vscode.TreeItem('No skills found', vscode.TreeItemCollapsibleState.None);
					item.id = 'empty';
					item.iconPath = new vscode.ThemeIcon('info');
					item.description = 'Add a SKILL.md under .comonad/skills';
					item.tooltip =
						'Comonad reads .comonad/skills, .claude/skills, .agents/skills and .github/skills in a trusted workspace, and the same conventions in your home directory.';
					return item;
				}
				default: {
					const skill = node.skill;
					const state = status(skill);
					const item = new vscode.TreeItem(skill.name, vscode.TreeItemCollapsibleState.None);
					item.id = `skill:${skill.scope}:${skill.id}`;
					item.contextValue = 'comonad.skill';
					item.iconPath = new vscode.ThemeIcon('book');
					item.description = state ? `${skill.source} · ${state}` : skill.source;
					item.tooltip = `${skill.id}\n${skill.path}\n${skill.description}`;
					item.command = { command: 'comonad.skills.open', title: 'Open SKILL.md', arguments: [node] };
					return item;
				}
			}
		},
		getChildren: (node) => {
			if (!node) {
				const found = ctx.catalog.skills;
				const broken = ctx.catalog.skillIssues;
				if (found.length === 0 && broken.length === 0) {
					return [{ kind: 'empty' }];
				}
				const roots: Node[] = SCOPES.map((scope) => ({
					kind: 'scope' as const,
					scope,
					skills: found.filter((skill) => skill.scope === scope),
				})).filter((group) => group.skills.length > 0);
				if (broken.length > 0) {
					roots.push({ kind: 'issues', issues: broken });
				}
				return roots;
			}
			switch (node.kind) {
				case 'scope':
					return bySource(node.scope, node.skills);
				case 'source':
					return node.skills.map((skill) => ({ kind: 'skill' as const, skill }));
				case 'issues':
					return node.issues.map((issue) => ({ kind: 'issue' as const, issue }));
				default:
					return [];
			}
		},
	};

	const tree = vscode.window.createTreeView('comonad.skills', { treeDataProvider: provider, showCollapseAll: true });
	ctx.effect(() => () => {
		tree.dispose();
		emitter.dispose();
	});
	ctx.on('catalog/changed', () => emitter.fire());

	/** The skill a command was invoked on: a tree node, a TreeItem from a context menu, or a palette id. */
	const skillOf = (node: unknown): Skill | undefined => {
		if (typeof node === 'string') {
			return ctx.catalog.find(node).skill;
		}
		if (node && typeof node === 'object') {
			if ((node as { kind?: string }).kind === 'skill') {
				return (node as { skill: Skill }).skill;
			}
			// A context menu passes the TreeItem, whose id is `skill:<scope>:<source>:<name>`.
			const id = (node as { id?: unknown }).id;
			if (typeof id === 'string' && id.startsWith('skill:')) {
				const parts = id.slice('skill:'.length).split(':');
				if (parts.length >= 3) {
					return ctx.catalog.find(parts.slice(1).join(':')).skill;
				}
			}
		}
		return undefined;
	};
	const issueOf = (node: unknown): SkillIssue | undefined => {
		if (node && typeof node === 'object') {
			if ((node as { kind?: string }).kind === 'issue') {
				return (node as { issue: SkillIssue }).issue;
			}
			const id = (node as { id?: unknown }).id;
			if (typeof id === 'string' && id.startsWith('issue:')) {
				return ctx.catalog.skillIssues.find((issue) => `issue:${issue.path}` === id);
			}
		}
		return undefined;
	};

	registerCommand(ctx, 'comonad.skills.open', async (node?: unknown) => {
		const path = skillOf(node)?.path ?? issueOf(node)?.path;
		if (!path) {
			return;
		}
		try {
			await vscode.workspace.fs.stat(vscode.Uri.file(path));
		} catch {
			// An issue may be a SKILL.md that is not there at all: show the folder that is.
			await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dirname(path)));
			return;
		}
		await vscode.window.showTextDocument(vscode.Uri.file(path), { preview: true });
	});
	registerCommand(ctx, 'comonad.skills.reveal', async (node?: unknown) => {
		const skill = skillOf(node);
		const issue = issueOf(node);
		const folder = skill?.root ?? (issue ? dirname(issue.path) : undefined);
		if (folder) {
			await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(folder));
		}
	});
	registerCommand(ctx, 'comonad.skills.copyCommand', async (node?: unknown) => {
		const skill = skillOf(node);
		if (!skill) {
			return;
		}
		// The trailing space is deliberate: what you type next is the task.
		await vscode.env.clipboard.writeText(`$${skill.id} `);
		void vscode.window.showInformationMessage(`Comonad: copied $${skill.id}`);
	});
	registerCommand(ctx, 'comonad.skills.refresh', async () => {
		await ctx.catalog.reload();
		emitter.fire();
	});
}
skillsView.inject = ['catalog'];
