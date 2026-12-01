// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * The test shell's scratch tree. It is deliberately *outside* the workspace and as short as the OS
 * allows: a test runner puts Unix sockets (VS Code's instance socket, for one) below its user-data
 * directory, and macOS rejects a `sun_path` longer than 103 bytes. Keeping the tree in
 * `.comonad/scratch/<session>` made every such socket fail with EINVAL.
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
