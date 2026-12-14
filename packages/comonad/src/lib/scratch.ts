// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, type Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * The session scratch tree, shared by the test shell and a workspace-writable shell. It is
 * deliberately *outside* the workspace and as short as the OS allows: a test runner puts Unix sockets
 * (VS Code's instance socket, for one) below its user-data directory, and macOS rejects a `sun_path`
 * longer than 103 bytes. Keeping the tree in `.comonad/scratch/<session>` made every such socket fail
 * with EINVAL.
 *
 * The directory is private (0700), deterministic per root session, and created by the unsandboxed
 * extension host before any command runs. A child only ever sees the canonical path; the broker and
 * the OS sandbox do the rest.
 */

/** The cached path for one (workspace, root session, session) triple. */
const chosen = new Map<string, string>();

function shortBase(): string | undefined {
	if (process.platform === 'darwin') {
		return '/private/tmp';
	}
	if (process.platform === 'linux') {
		return '/tmp';
	}
	return undefined;
}

/** The real path of an existing path, or of its nearest existing ancestor plus the missing tail. */
export function realPathFor(target: string): string {
	const absolute = resolve(target);
	try {
		return realpathSync(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
	}
	const missing: string[] = [];
	let current = absolute;
	for (;;) {
		const parent = dirname(current);
		if (parent === current) {
			return absolute;
		}
		missing.unshift(current.slice(parent.length + 1));
		current = parent;
		try {
			return join(realpathSync(current), ...missing);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw error;
			}
		}
	}
}

/** Whether `target` is at or below `root`, comparing canonical paths. */
export function isInsideReal(root: string, target: string): boolean {
	const rel = relative(realPathFor(root), realPathFor(target));
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Creates `dir` as a private directory and returns its canonical path. An existing path is accepted
 * only when it is a real directory owned by this user; a symlink or somebody else's directory is not
 * ours to reuse. The caller falls back to a random name.
 */
function privateDir(dir: string): string | undefined {
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			return undefined;
		}
		if (process.platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
			return undefined;
		}
		chmodSync(dir, 0o700);
		return realpathSync(dir);
	} catch {
		return undefined;
	}
}

function randomPrivateDir(base: string): string | undefined {
	try {
		// mkdtemp creates the directory with 0700 on POSIX.
		return realpathSync(mkdtempSync(join(base, 'comonad-')));
	} catch {
		return undefined;
	}
}

function legacyScratch(workspace: string, rootSessionId: string, sessionId?: string): string | undefined {
	const leaf = sessionId && sessionId !== rootSessionId ? sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) : '';
	const dir = leaf ? join(workspace, '.comonad', 'scratch', rootSessionId, leaf) : join(workspace, '.comonad', 'scratch', rootSessionId);
	return privateDir(dir);
}

/**
 * The scratch directory for one session. Root and child sessions share the root directory; a child
 * gets a direct subdirectory so parallel tests do not collide. The path is stable for the life of the
 * extension host and, because it is derived from the workspace and root session, across reloads too.
 */
export function scratchDirectory(workspace: string, rootSessionId: string, sessionId?: string): string | undefined {
	const realWorkspace = workspace.trim() ? realPathFor(workspace) : '';
	if (!realWorkspace) {
		return undefined;
	}
	const key = `${realWorkspace}\0${rootSessionId}\0${sessionId ?? ''}`;
	const cached = chosen.get(key);
	if (cached) {
		return cached;
	}
	// A Comonad started inside a sandbox inherits the outer scratch. Its own scratch must stay inside
	// that tree, otherwise the broker (correctly) refuses it as an escape. A compact leaf keeps the
	// nested broker/user-data sockets short.
	const inherited = process.env.COMONAD_SCRATCH?.trim();
	if (inherited && process.env.COMONAD_SANDBOX_ACTIVE === '1') {
		const outer = realPathFor(inherited);
		const leaf = `n${createHash('sha256').update(`${realWorkspace}\0${rootSessionId}\0${sessionId ?? ''}`).digest('hex').slice(0, 10)}`;
		const dir = privateDir(join(outer, leaf));
		if (dir) {
			chosen.set(key, dir);
			return dir;
		}
	}
	const base = shortBase();
	if (!base) {
		// Windows has no test shell to feed; keep the historical layout for callers that only read it.
		const legacy = legacyScratch(realWorkspace, rootSessionId, sessionId);
		if (legacy) {
			chosen.set(key, legacy);
		}
		return legacy;
	}
	const hash = createHash('sha256').update(`${realWorkspace}\0${rootSessionId}`).digest('hex').slice(0, 12);
	const root = privateDir(join(base, `comonad-${hash}`)) ?? randomPrivateDir(base);
	if (!root) {
		return undefined;
	}
	const leaf = sessionId && sessionId !== rootSessionId ? sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) : '';
	const dir = leaf ? privateDir(join(root, leaf)) : root;
	if (!dir) {
		return undefined;
	}
	chosen.set(key, dir);
	return dir;
}

/**
 * Removes one session's scratch. Only a real directory below the short temp base and owned by this
 * user is removed; the caller must have decided that the session is gone. Best effort: a live test
 * can recreate its tree, and the OS cleans the temp base eventually.
 */
export function cleanupScratch(workspace: string, rootSessionId: string, sessionId?: string): void {
	const base = shortBase();
	if (!base) {
		return;
	}
	const target = scratchDirectory(workspace, rootSessionId, sessionId);
	if (!target) {
		return;
	}
	try {
		const stat = lstatSync(target);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			return;
		}
		if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
			return;
		}
		if (!isInsideReal(base, target)) {
			return;
		}
		rmSync(target, { recursive: true, force: true });
		chosen.delete(`${realPathFor(workspace)}\0${rootSessionId}\0${sessionId ?? ''}`);
	} catch {
		// Not ours, already gone, or still in use: the OS will collect it.
	}
}

/** A short scratch root for callers that only need the base (tests, documentation). */
export function shortScratchBase(): string {
	return shortBase() ?? realPathFor(tmpdir());
}

export interface ScratchSweepResult {
	removed: number;
	skipped: number;
}

export interface ScratchSweepOptions {
	/** Trees whose mtime is older than this many days are removed; 0 removes everything. */
	retainDays: number;
	/** Ignore mtime and remove every matching tree. */
	all?: boolean;
	/** Report what would be removed without touching the filesystem. */
	dryRun?: boolean;
	/** Test seam: the directory to scan; the short temp base by default. */
	base?: string;
}

/** Every scratch tree this process is still using; a sweep must not remove one of these. */
export function scratchPathsInUse(): Set<string> {
	return new Set([...chosen.values()].map((path) => realPathFor(path)));
}

/**
 * Removes stale `comonad-*` trees below the short temp base. Only a real directory owned by this
 * user, with a canonical path still inside the base, is removed. `comonad-test-*` roots belong to
 * a running test launcher and are left alone even when old.
 */
const SESSION_SCRATCH = /^comonad-(?:[0-9a-f]{12}|[A-Za-z0-9]{6})$/;
const TEST_SCRATCH = /^comonad-test-[A-Za-z0-9]{6,}$/;

export interface ScratchTreeUsage {
	name: string;
	path: string;
	bytes: number;
	modifiedAt: number;
	inUse: boolean;
	test: boolean;
}

export interface ScratchUsage {
	trees: ScratchTreeUsage[];
	totalBytes: number;
	/** The legacy `<workspace>/.comonad/tmp`, still on disk; shown separately, never counted as scratch. */
	legacy?: { path: string; bytes: number };
}

/** The disk used by one tree; symlinks are not followed and unreadable entries are skipped. */
function treeBytes(root: string): number {
	let total = 0;
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return total;
	}
	for (const entry of entries) {
		const path = join(root, entry.name);
		try {
			if (entry.isSymbolicLink()) {
				continue;
			}
			if (entry.isDirectory()) {
				total += treeBytes(path);
			} else if (entry.isFile()) {
				total += lstatSync(path).size;
			}
		} catch {
			// A file removed while the tree is being measured is simply not counted.
		}
	}
	return total;
}

/**
 * Every scratch tree the extension may create: session trees and the test launcher's roots. The
 * local model host's `comonad-local-*` directories are not scratch and are excluded.
 */
export function scratchUsage(options: { base?: string; workspace?: string } = {}): ScratchUsage {
	const base = options.base ?? shortBase();
	const trees: ScratchTreeUsage[] = [];
	const inUse = scratchPathsInUse();
	let entries: Dirent<string>[] = [];
	if (base) {
		try {
			entries = readdirSync(base, { withFileTypes: true });
		} catch {
			// An absent base still reports the legacy workspace temp below.
		}
	}
	for (const entry of entries) {
		if (!base || !entry.isDirectory()) {
			continue;
		}
		const test = TEST_SCRATCH.test(entry.name);
		if (!test && !SESSION_SCRATCH.test(entry.name)) {
			continue;
		}
		const target = join(base, entry.name);
		try {
			const stat = lstatSync(target);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				continue;
			}
			if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
				continue;
			}
			const real = realpathSync(target);
			if (!isInsideReal(base, real)) {
				continue;
			}
			trees.push({
				name: entry.name,
				path: real,
				bytes: treeBytes(real),
				modifiedAt: stat.mtimeMs,
				inUse: inUse.has(real),
				test,
			});
		} catch {
			// A tree that disappears mid-scan is not reported.
		}
	}
	trees.sort((left, right) => right.modifiedAt - left.modifiedAt);
	const totalBytes = trees.reduce((total, tree) => total + tree.bytes, 0);
	const legacyPath = options.workspace?.trim() ? join(realPathFor(options.workspace), '.comonad', 'tmp') : '';
	const legacy = legacyPath
		? (() => {
				try {
					const stat = lstatSync(legacyPath);
					if (stat.isSymbolicLink() || !stat.isDirectory()) {
						return undefined;
					}
					return { path: legacyPath, bytes: treeBytes(legacyPath) };
				} catch {
					return undefined;
				}
			})()
		: undefined;
	return { trees, totalBytes, ...(legacy ? { legacy } : {}) };
}

export function sweepScratch(options: ScratchSweepOptions): ScratchSweepResult {
	const result: ScratchSweepResult = { removed: 0, skipped: 0 };
	const base = options.base ?? shortBase();
	if (!base) {
		return result;
	}
	let entries;
	try {
		entries = readdirSync(base, { withFileTypes: true });
	} catch {
		return result;
	}
	const inUse = scratchPathsInUse();
	const cutoff =
		options.all || options.retainDays <= 0 ? undefined : Date.now() - options.retainDays * 86_400_000;
	for (const entry of entries) {
		if (!entry.isDirectory() || !SESSION_SCRATCH.test(entry.name)) {
			continue;
		}
		const target = join(base, entry.name);
		try {
			const stat = lstatSync(target);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				result.skipped += 1;
				continue;
			}
			if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
				result.skipped += 1;
				continue;
			}
			const real = realpathSync(target);
			if (!isInsideReal(base, real) || inUse.has(real)) {
				result.skipped += 1;
				continue;
			}
			if (cutoff !== undefined && stat.mtimeMs >= cutoff) {
				result.skipped += 1;
				continue;
			}
			if (!options.dryRun) {
				rmSync(real, { recursive: true, force: true });
			}
			result.removed += 1;
		} catch {
			result.skipped += 1;
		}
	}
	return result;
}

/** Removes the legacy `<workspace>/.comonad/tmp` tree. Used only by an explicit clean. */
export function cleanupWorkspaceTemp(workspace: string): boolean {
	const root = workspace.trim() ? realPathFor(workspace) : '';
	if (!root) {
		return false;
	}
	const target = join(root, '.comonad', 'tmp');
	try {
		const stat = lstatSync(target);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			return false;
		}
		if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
			return false;
		}
		if (!isInsideReal(root, target)) {
			return false;
		}
		rmSync(target, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}
