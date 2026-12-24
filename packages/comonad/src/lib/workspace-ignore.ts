// SPDX-License-Identifier: AGPL-3.0-only
import ignore, { type Ignore } from 'ignore';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/**
 * The two @ discovery switches, read from settings. Fixed build/VCS directories are always left
 * out by the discovery callers; these flags only add `.gitignore` and `.comonad` to that set.
 */
export interface IgnoreOptions {
	excludeGitignored: boolean;
	excludeComonad: boolean;
}

export const DEFAULT_IGNORE_OPTIONS: IgnoreOptions = { excludeGitignored: true, excludeComonad: true };

/** Directories no picker ever searches, independent of the two user switches. */
const FIXED_DIRS = new Set(['node_modules', '.git', 'bower_components', '.next', 'dist', 'out', 'build', 'vendor']);
const CACHE_TTL_MS = 5_000;

interface CacheEntry {
	matcher: Ignore;
	at: number;
}

const cache = new Map<string, CacheEntry>();

/** Tests and a settings change can drop the parsed matchers; the next call re-reads the files. */
export function clearWorkspaceIgnoreCache(): void {
	cache.clear();
}

function slash(path: string): string {
	return path.split(sep).join('/');
}

function normalise(root: string, path: string): string {
	const relativePath = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? relative(root, path) : path;
	return slash(relativePath).replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * `.gitignore` for one workspace, parsed once and shared by the picker and the folder overview.
 * Patterns are evaluated with the `ignore` package, so globs, negations and directory rules match
 * git; nested files are folded in with their directory as a prefix. `.comonad` is decided by its
 * own switch before the matcher, because this repository gitignores it and the switch must still
 * be able to reveal it.
 */
export class WorkspaceIgnore {
	constructor(readonly root: string) {}

	async ignored(path: string, directory: boolean, options: IgnoreOptions): Promise<boolean> {
		return this.ignoredWith(await this.matcher(), path, directory, options);
	}

	/** Same test as `ignored`, against a matcher the caller already loaded. */
	ignoredWith(matcher: Ignore, path: string, directory: boolean, options: IgnoreOptions): boolean {
		const relativePath = normalise(this.root, path);
		if (!relativePath || relativePath === '.') {
			return false;
		}
		const parts = relativePath.split('/');
		if (parts.some((part) => FIXED_DIRS.has(part))) {
			return true;
		}
		if (parts[0] === '.comonad') {
			return options.excludeComonad;
		}
		if (!options.excludeGitignored) {
			return false;
		}
		return matcher.ignores(directory ? `${relativePath}/` : relativePath);
	}

	/** The parsed matcher, for a caller that will test many paths. */
	async load(): Promise<Ignore> {
		return this.matcher();
	}

	private async matcher(): Promise<Ignore> {
		const cached = cache.get(this.root);
		if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
			return cached.matcher;
		}
		const matcher = ignore();
		const files = await this.gitignoreFiles();
		for (const file of files) {
			let text = '';
			try {
				text = await readFile(file.absolute, 'utf8');
			} catch {
				continue;
			}
			if (file.directory) {
				addNested(matcher, file.directory, text);
			} else {
				matcher.add(text);
			}
		}
		cache.set(this.root, { matcher, at: Date.now() });
		return matcher;
	}

	/** Every `.gitignore` and `.git/info/exclude` under the root, without entering fixed dirs. */
	private async gitignoreFiles(): Promise<{ absolute: string; directory?: string }[]> {
		const found: { absolute: string; directory?: string }[] = [];
		const rootGitignore = join(this.root, '.gitignore');
		if (await exists(rootGitignore)) {
			found.push({ absolute: rootGitignore });
		}
		const exclude = join(this.root, '.git', 'info', 'exclude');
		if (await exists(exclude)) {
			found.push({ absolute: exclude });
		}
		const walk = async (directory: string, prefix: string): Promise<void> => {
			let children;
			try {
				children = await readdir(directory, { withFileTypes: true });
			} catch {
				return;
			}
			for (const child of children) {
				if (!child.isDirectory() || child.isSymbolicLink() || FIXED_DIRS.has(child.name) || child.name === '.comonad') {
					continue;
				}
				const absolute = join(directory, child.name);
				const relativeDir = prefix ? `${prefix}/${child.name}` : child.name;
				const file = join(absolute, '.gitignore');
				if (await exists(file)) {
					found.push({ absolute: file, directory: relativeDir });
				}
				await walk(absolute, relativeDir);
			}
		};
		await walk(this.root, '');
		return found;
	}
}

/** Fold a nested file in with its directory prefix; a bare name matches at any depth below it. */
function addNested(matcher: Ignore, directory: string, text: string): void {
	const prefix = slash(directory).replace(/^\/+|\/+$/g, '');
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		const negated = trimmed.startsWith('!');
		const body = (negated ? trimmed.slice(1) : trimmed).replace(/^\/+/, '');
		if (!body) {
			continue;
		}
		const add = (pattern: string): void => {
			matcher.add(`${negated ? '!' : ''}${prefix}/${pattern}`);
		};
		add(body);
		if (!body.includes('/')) {
			add(`**/${body}`);
		}
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}
