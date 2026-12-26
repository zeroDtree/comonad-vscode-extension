// SPDX-License-Identifier: AGPL-3.0-only
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir, platform } from 'node:os';
import { abortable } from './cancel';

/** Path guards, OS sandboxing and process helpers. Pure module (Node only, no vscode). */

/**
 * The sandbox mode: the file range every approved call runs under. The executor resolves it for
 * each call, and the OS sandbox enforces it.
 *
 * - `workspace-read`: the workspace (and the system runtime a command needs) is readable, nothing
 *   is writable, and other files outside the workspace are not readable.
 * - `read-only`: the disk is readable, nothing is writable.
 * - `workspace-write`: the workspace is writable, the rest of the disk is read-only.
 * - `danger-full-access`: no file restriction.
 */
export type SandboxMode = 'workspace-read' | 'read-only' | 'workspace-write' | 'danger-full-access';

export const DEFAULT_SANDBOX_MODE: SandboxMode = 'workspace-write';

/** The mode a settings file or a session names, or the default for a value the gate does not know. */
export function asSandboxMode(value: unknown, fallback: SandboxMode = DEFAULT_SANDBOX_MODE): SandboxMode {
	return value === 'workspace-read' || value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
		? value
		: fallback;
}

/** Shown when a host without an OS sandbox is asked to use a confined sandbox mode. */
export const NO_OS_SANDBOX_MODE_LOCK =
	'This host has no OS sandbox, so only the No sandbox mode can be used.';

/**
 * The mode a host can actually honor. Confined modes need an OS sandbox; without one the only
 * honest choice is No sandbox, even if a settings file still names another mode.
 */
export function sandboxModeForHost(mode: SandboxMode, kind: SandboxKind): SandboxMode {
	return kind === 'none' ? 'danger-full-access' : mode;
}

/** Whether `mode` may be selected on this host. */
export function sandboxModeSelectable(mode: SandboxMode, kind: SandboxKind): boolean {
	return kind !== 'none' || mode === 'danger-full-access';
}

/** Which reads the mode allows: the workspace alone, or the whole disk. */
export function sandboxReads(mode: SandboxMode): 'workspace' | 'all' {
	return mode === 'workspace-read' ? 'workspace' : 'all';
}

/** Which writes the mode itself allows, before a tool narrows its own scope. */
export function sandboxWrites(mode: SandboxMode): 'none' | 'workspace' | 'all' {
	if (mode === 'workspace-read' || mode === 'read-only') {
		return 'none';
	}
	return mode === 'workspace-write' ? 'workspace' : 'all';
}

/** Whether a sandbox mode permits any write at all. */
export function sandboxAllowsWrites(mode: SandboxMode): boolean {
	return sandboxWrites(mode) !== 'none';
}

/** Whether the mode restricts reads to the workspace. */
export function sandboxConfinesReads(mode: SandboxMode): boolean {
	return sandboxReads(mode) === 'workspace';
}

export class PathEscapeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PathEscapeError';
	}
}

export function resolveInside(root: string, input: string): string {
	const base = resolve(root);
	const target = resolve(base, input);
	const rel = relative(base, target);
	if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
		return target;
	}
	throw new PathEscapeError(`path escapes the workspace: ${input}`);
}

/** Whether `target` sits at or under `root`. Both sides must already be resolved. */
export function isInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function isDeniedRead(workspace: string, target: string, patterns: readonly string[]): boolean {
	const rel = relative(resolve(workspace), resolve(target)).replaceAll('\\', '/');
	const inside = !rel.startsWith('..') && !isAbsolute(rel);
	const name = target.replaceAll('\\', '/').split('/').pop() ?? '';
	return patterns.some((pattern) => {
		// An absolute pattern names a place on disk, not a path inside the workspace: it must apply
		// even when the target itself is outside (the resolver reads outside when the mode allows it).
		if (isAbsolute(pattern)) {
			if (isInside(pattern, target)) {
				return true;
			}
			// Temp directories are symlinked on macOS (`/var` → `/private/var`), and `guardPath`
			// compares real paths. Match the pattern's real path as well, without failing on a
			// pattern that does not exist.
			try {
				return isInside(realpathSync(pattern), target);
			} catch {
				return false;
			}
		}
		if (!inside) {
			return false;
		}
		if (pattern === '.env') {
			return rel === '.env';
		}
		if (pattern === '**/.env') {
			return name === '.env';
		}
		return rel === pattern || name === pattern;
	});
}

const DENY_WALK_SKIP = new Set(['node_modules', '.git', 'dist']);

/**
 * Resolves deny patterns to absolute paths so the OS sandbox can enforce them.
 * File tools still use `isDeniedRead`; this list is the seatbelt/bwrap counterpart.
 */
export function deniedFiles(workspace: string, patterns: readonly string[]): string[] {
	const found = new Set<string>();
	if (patterns.includes('.env')) {
		const direct = join(workspace, '.env');
		if (existsSync(direct)) {
			found.add(direct);
		}
	}
	const names = new Set<string>();
	if (patterns.includes('**/.env')) {
		names.add('.env');
	}
	for (const pattern of patterns) {
		if (!pattern || pattern === '.env' || pattern === '**/.env' || pattern.includes('*')) {
			continue;
		}
		if (isAbsolute(pattern)) {
			found.add(pattern);
			continue;
		}
		if (pattern.includes('/') || pattern.includes('\\')) {
			found.add(join(workspace, pattern));
			continue;
		}
		names.add(pattern);
	}
	if (names.size) {
		collectDeniedNames(workspace, found, names, 0);
	}
	return [...found];
}

/** Git pathspecs that keep denied files out of status and diffs, including the index. */
export function deniedGitExcludes(patterns: readonly string[]): string[] {
	const excludes: string[] = [];
	for (const pattern of patterns) {
		if (!pattern) {
			continue;
		}
		if (pattern === '.env') {
			excludes.push(':(exclude).env');
			continue;
		}
		if (pattern === '**/.env') {
			excludes.push(':(exclude,glob)**/.env');
			continue;
		}
		if (pattern.includes('*')) {
			continue;
		}
		if (isAbsolute(pattern)) {
			excludes.push(`:(exclude)${pattern}`);
			continue;
		}
		excludes.push(`:(exclude)${pattern}`);
		if (!pattern.includes('/') && !pattern.includes('\\')) {
			excludes.push(`:(exclude,glob)**/${pattern}`);
		}
	}
	return excludes;
}

function collectDeniedNames(dir: string, found: Set<string>, names: Set<string>, depth: number): void {
	if (depth > 4) {
		return;
	}
	let entries: string[] = [];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (DENY_WALK_SKIP.has(name)) {
			continue;
		}
		const path = join(dir, name);
		if (names.has(name)) {
			found.add(path);
		}
		try {
			if (statSync(path).isDirectory()) {
				collectDeniedNames(path, found, names, depth + 1);
			}
		} catch {
			// unreadable entries are skipped
		}
	}
}

/** How a path argument is resolved and how far it may reach. */
export interface GuardOptions {
	access: 'read' | 'write';
	sandboxMode: SandboxMode;
	denyReadPaths: readonly string[];
}

/** The workspace root with symlinks resolved, so containment compares real path with real path. */
async function realRoot(workspace: string): Promise<string> {
	const base = resolve(workspace);
	try {
		return await realpath(base);
	} catch {
		return base;
	}
}

/**
 * The real path of `target`. A path that does not exist yet is resolved through its nearest existing
 * ancestor, so a symlinked parent is caught before the write lands behind it.
 */
async function realTarget(target: string): Promise<string> {
	try {
		return await realpath(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
	}
	const missing: string[] = [];
	let current = target;
	for (;;) {
		const parent = dirname(current);
		if (parent === current) {
			return target;
		}
		missing.unshift(basename(current));
		current = parent;
		try {
			return join(await realpath(current), ...missing);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw error;
			}
		}
	}
}

/**
 * Resolves a tool's path argument for the workspace boundary. The boundary is checked against real
 * paths — which is what makes it hold, since a link inside the workspace cannot reach outside it —
 * while the path handed back is the one the rest of the app knows: resolved against the workspace as
 * configured, so the journal, the editor and the checkpoint repo keep speaking the same paths.
 */
export async function guardPath(workspace: string, input: string, options: GuardOptions): Promise<string> {
	if (!workspace.trim()) {
		throw new PathEscapeError(`no working directory is set for ${input}`);
	}
	const target = resolve(resolve(workspace), input);
	const real = await realTarget(target);
	const root = await realRoot(workspace);
	if (options.access === 'read') {
		if (sandboxConfinesReads(options.sandboxMode) && !isInside(root, real)) {
			throw new PathEscapeError(`the ${options.sandboxMode} sandbox cannot read outside the workspace: ${input}`);
		}
	} else {
		if (!sandboxAllowsWrites(options.sandboxMode)) {
			throw new PathEscapeError(`the ${options.sandboxMode} sandbox refuses every write: ${input}`);
		}
		if (sandboxWrites(options.sandboxMode) === 'workspace' && !isInside(root, real)) {
			throw new PathEscapeError(`the ${options.sandboxMode} sandbox cannot write outside the workspace: ${input}`);
		}
	}
	if (isDeniedRead(root, real, options.denyReadPaths)) {
		throw new PathEscapeError(`${options.access === 'read' ? 'reading' : 'writing'} ${input} is denied by policy`);
	}
	if (options.access === 'write' && isProtectedPath(root, real)) {
		throw new PathEscapeError('the .git directory is protected; use git commands through the shell for repository changes');
	}
	return target;
}

/**
 * What a command may write. `scratch` is the test shell: the workspace stays read-only and only the
 * session's scratch directory is writable. `workspace` and `all` come from the sandbox mode.
 */
export type WriteScope = 'none' | 'scratch' | 'workspace' | 'all';

export interface SandboxOptions {
	/** The session's sandbox mode: the read and write range the OS sandbox enforces. */
	sandboxMode: SandboxMode;
	/**
	 * A narrower write promise this call makes on top of the mode: the read-only shell writes
	 * nothing, the test shell writes only its scratch directory. Absent uses the mode's own scope.
	 */
	write?: 'none' | 'scratch';
	/** The absolute scratch directory a `scratch` scope may write, and every scope may read. */
	scratch?: string;
	network: boolean;
	denyReadPaths: readonly string[];
	timeoutMs: number;
	/** The turn's cancellation for foreground commands. Background tasks never receive it. */
	signal?: AbortSignal;
	/** Remove secret-shaped environment variables before spawning. Defaults to true. */
	filterEnv?: boolean;
	/**
	 * The sandbox broker this command may call back into. The endpoint is injected into the child's
	 * environment; a nested Comonad uses it instead of trying to apply a second OS sandbox.
	 */
	broker?: { socket: string; token: string };
	/** Extra environment merged over the sandbox environment, after the broker endpoint is set. */
	extraEnv?: NodeJS.ProcessEnv;
	/**
	 * Further writable roots a brokered request needs beyond the mode's own scope. The broker has
	 * already checked each root is inside the caller's capability; the OS sandbox is the enforcement.
	 */
	extraWriteRoots?: readonly string[];
	/** Further read-only roots a brokered request needs. */
	extraReadRoots?: readonly string[];
	/** Variables removed after every merge; the Electron-as-Node marker must not reach a VS Code child. */
	dropEnv?: readonly string[];
}

/** The write scope a call actually gets: the sandbox mode, narrowed by what the tool promises. */
export function writeScopeFor(options: Pick<SandboxOptions, 'sandboxMode' | 'write'>): WriteScope {
	const mode = sandboxWrites(options.sandboxMode);
	if (mode === 'none' || options.write === 'none') {
		return 'none';
	}
	return options.write === 'scratch' ? 'scratch' : mode;
}

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	/** Killed because the turn was stopped, not because the deadline passed. */
	aborted: boolean;
}

export type SandboxKind = 'macos' | 'bwrap' | 'none';

/**
 * The path a sandbox should mount. bwrap cannot create a mount point below a symlinked path
 * component (`Can't mkdir …: No such file or directory`), and seatbelt profiles the real path the
 * kernel checks, so both builders take the canonical spelling. A missing path stays as given: the
 * sandbox will report its own failure rather than a fabricated one.
 */
function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * An executable on PATH, with the system folders as a fallback: an extension host launched by a
 * window manager can carry a PATH that misses `/usr/bin`, and a sandbox that exists must not look
 * absent because of it. The scan is cheap and deliberately uncached — a stale cache would be worse.
 */
function findExecutable(name: string, path = process.env.PATH): string | undefined {
	for (const dir of [...(path ?? '').split(delimiter), '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
		if (!dir) {
			continue;
		}
		const candidate = join(dir, name);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Not in this folder.
		}
	}
	return undefined;
}

export function sandboxKind(): SandboxKind {
	if (platform() === 'darwin' && findExecutable('sandbox-exec')) {
		return 'macos';
	}
	if (platform() === 'linux' && findExecutable('bwrap')) {
		return 'bwrap';
	}
	return 'none';
}

let nestedProbe: boolean | undefined;

/**
 * Whether this process is already inside a sandbox that refuses another one. macOS makes a sandbox
 * one-way: a confined process cannot apply a second profile, so `sandbox-exec` here fails with
 * `sandbox_apply: Operation not permitted`. The environment marker is the fast path for a shell
 * Comonad itself spawned; the probe catches a host sandboxed by something else. The probe runs once.
 */
export function sandboxNested(): boolean {
	if (process.env.COMONAD_SANDBOX_ACTIVE === '1') {
		return true;
	}
	if (platform() !== 'darwin') {
		return false;
	}
	if (nestedProbe !== undefined) {
		return nestedProbe;
	}
	const exe = findExecutable('sandbox-exec');
	if (!exe) {
		nestedProbe = false;
		return nestedProbe;
	}
	const result = spawnSync(exe, ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], {
		encoding: 'utf8',
		timeout: 2_000,
	});
	nestedProbe =
		result.status === 71 && /sandbox_apply|Operation not permitted/i.test(`${result.stderr ?? ''}${result.stdout ?? ''}`);
	return nestedProbe;
}

export function shellArgv(command: string): string[] {
	if (platform() === 'win32') {
		return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command];
	}
	return ['/bin/sh', '-c', command];
}

/**
 * Secret-shaped names, not values: the test is the variable's role, not the word "auth" inside
 * `GIT_AUTHOR_NAME` or `SSH_AUTH_SOCK`, which a sandboxed git still needs.
 */
const SENSITIVE_ENV =
	/(?:^|_)(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|AUTH[_-]?(?:TOKEN|KEY|SECRET))(?:_|$)/i;

/** Copy of the environment without secret-shaped variables (API keys, tokens, passwords). */
export function sanitizedEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!SENSITIVE_ENV.test(key)) {
			env[key] = value;
		}
	}
	return env;
}

const LOGIN_START = '<<<COMONAD_PATH_START>>>';
const LOGIN_END = '<<<COMONAD_PATH_END>>>';
const LOGIN_TIMEOUT_MS = 4_000;
const LOGIN_RETRY_MS = 30_000;

/**
 * The argv that asks a login shell for its PATH. `-lic` reads the rc files an interactive login
 * shell reads — where users put `PATH` — and the sentinels let banners and prompts be ignored.
 * The extension host is not started by that shell (Remote-SSH, a window manager), so its own PATH
 * is the wrong answer for the user's commands.
 */
export function loginShellArgv(
	shell = process.env.SHELL || (platform() === 'darwin' ? '/bin/zsh' : '/bin/bash'),
	flags = '-lic',
): string[] | null {
	if (platform() === 'win32' || !shell || !isAbsolute(shell)) {
		return null;
	}
	const script = `printf '%s' '${LOGIN_START}'; printenv PATH; printf '%s' '${LOGIN_END}'`;
	return [shell, flags, script];
}

/** The PATH between the last pair of sentinels; banners before and after it are ignored. */
export function parseLoginPath(output: string): string | undefined {
	const end = output.lastIndexOf(LOGIN_END);
	if (end < 0) {
		return undefined;
	}
	const start = output.lastIndexOf(LOGIN_START, end);
	const value = start < 0 ? '' : output.slice(start + LOGIN_START.length, end).trim();
	return value.includes('/') ? value : undefined;
}

/** The user's own entries first, then anything only the extension host had — order preserved. */
export function mergePath(login: string | undefined, base: string | undefined): string | undefined {
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const value of [login, base]) {
		for (const entry of (value ?? '').split(delimiter)) {
			if (entry && !seen.has(entry)) {
				seen.add(entry);
				parts.push(entry);
			}
		}
	}
	return parts.length ? parts.join(delimiter) : undefined;
}

let resolvedLoginPath: string | undefined;
let loginWarm: Promise<string | undefined> | undefined;
let loginFailedAt = 0;

/** The login shell's PATH once resolved; `undefined` until then or when the shell could not answer. */
export function loginPathNow(): string | undefined {
	return resolvedLoginPath;
}

/** One probe: the PATH it read, and whether a second flag spelling is worth trying. */
interface LoginProbe {
	path?: string;
	retry: boolean;
}

async function readLoginPath(flags: string): Promise<LoginProbe> {
	const argv = loginShellArgv(undefined, flags);
	if (!argv) {
		return { retry: false };
	}
	try {
		const result = await runProcess(argv, homedir(), LOGIN_TIMEOUT_MS);
		// A shell that ran but printed no path may not accept the flag spelling; one that hung is
		// not asked again — the retry would spend another timeout on the same broken rc.
		return { path: parseLoginPath(result.stdout), retry: !result.timedOut };
	} catch {
		return { retry: false };
	}
}

/**
 * Resolves the login shell's PATH once. A failure is not sticky forever: a broken rc fixed during
 * the session gets another chance after the cooldown. It never rejects — a command runs with the
 * inherited PATH rather than fail because the user's shell was slow.
 */
export function warmLoginPath(): Promise<string | undefined> {
	if (resolvedLoginPath) {
		return Promise.resolve(resolvedLoginPath);
	}
	if (loginWarm) {
		return loginWarm;
	}
	if (loginFailedAt && Date.now() - loginFailedAt < LOGIN_RETRY_MS) {
		return Promise.resolve(undefined);
	}
	loginWarm = (async () => {
		try {
			const first = await readLoginPath('-lic');
			const found = first.path ?? (first.retry ? (await readLoginPath('-lc')).path : undefined);
			if (!found) {
				loginFailedAt = Date.now();
				return undefined;
			}
			resolvedLoginPath = found;
			loginFailedAt = 0;
			return found;
		} finally {
			loginWarm = undefined;
		}
	})();
	return loginWarm;
}

/** The PATH a child should search: the login shell's, then whatever the host added. */
function effectivePath(): string {
	return mergePath(loginPathNow(), process.env.PATH) ?? process.env.PATH ?? '';
}

/** `.git` is never writable by agent tools, even inside the workspace. */
export function isProtectedPath(workspace: string, target: string): boolean {
	const rel = relative(resolve(workspace), resolve(target)).replaceAll('\\', '/');
	return rel === '.git' || rel.startsWith('.git/');
}

/**
 * The environment a sandboxed child gets: secrets stripped unless the user turned that off, the
 * login shell's PATH in front of the host's, and a TMPDIR the child can actually write to.
 * `undefined` keeps Node's inherit-everything behaviour when there is nothing to adjust.
 *
 * bwrap always gets its private /tmp. On macOS, once writes are confined the host temp directory lies
 * outside the boundary, so a workspace-writable shell points TMPDIR at the session scratch instead of
 * leaving every `mktemp` to fail with EPERM; the directory is created here before the command starts.
 */
export function sandboxEnv(
	options: SandboxOptions,
	kind: SandboxKind = sandboxKind(),
	loginPath: string | undefined = loginPathNow(),
	cwd?: string,
): NodeJS.ProcessEnv | undefined {
	const sandboxed = kind !== 'none';
	const scope = writeScopeFor(options);
	// A test shell gets a hermetic home: every place a test runner or build tool would write outside
	// the workspace is redirected into the scratch tree. A workspace-writable shell uses the session
	// scratch too: <scratch>/tmp is inside the sandbox's write roots and outside the project tree.
	const testScratch = sandboxed && scope === 'scratch' && options.scratch?.trim() ? canonicalPath(options.scratch) : undefined;
	const workspaceScratch =
		sandboxed && scope === 'workspace' && kind === 'macos' && cwd?.trim() && options.scratch?.trim()
			? join(canonicalPath(options.scratch), 'tmp')
			: undefined;
	const wantsTmp = kind === 'bwrap';
	// The command's temp directory must exist before it starts: bwrap cannot bind a missing source,
	// and every shell would otherwise fail its first `mktemp`. Only the test shell's own tree is
	// pre-created; a read-only shell must not write one into the workspace.
	if (testScratch) {
		createScratch(testScratch, true);
	}
	if (workspaceScratch) {
		createScratch(workspaceScratch, false);
	}
	if (
		options.filterEnv === false &&
		!loginPath &&
		!wantsTmp &&
		!workspaceScratch &&
		!testScratch &&
		!options.broker &&
		!options.extraEnv
	) {
		return undefined;
	}
	const env = options.filterEnv === false ? { ...process.env } : sanitizedEnv();
	if (loginPath) {
		env.PATH = mergePath(loginPath, env.PATH);
	}
	if (testScratch) {
		Object.assign(env, testScratchEnvironment(testScratch));
		if (cwd?.trim()) {
			env.COMONAD_WORKSPACE = cwd;
		}
	} else if (workspaceScratch) {
		env.TMPDIR = workspaceScratch;
	} else if (wantsTmp) {
		env.TMPDIR = '/tmp';
	}
	if (options.extraEnv) {
		Object.assign(env, options.extraEnv);
	}
	if (options.broker) {
		env.COMONAD_BROKER_SOCKET = options.broker.socket;
		env.COMONAD_BROKER_TOKEN = options.broker.token;
	}
	if (sandboxed) {
		const depth = Number(process.env.COMONAD_SANDBOX_DEPTH ?? '0');
		env.COMONAD_SANDBOX_ACTIVE = '1';
		env.COMONAD_SANDBOX_BACKEND = kind === 'macos' ? 'seatbelt' : kind;
		env.COMONAD_SANDBOX_DEPTH = String((Number.isFinite(depth) && depth > 0 ? depth : 0) + 1);
	}
	for (const key of options.dropEnv ?? []) {
		delete env[key];
	}
	return env;
}

/**
 * The environment a test shell gets: every place a test runner would write outside the workspace
 * points into the scratch tree. The gate uses the same map to resolve `$TMPDIR` in an `rm` before it
 * decides whether the deleted files are the shell's own.
 */
export function testScratchEnvironment(scratch: string): Record<string, string> {
	const tmp = join(scratch, 'tmp');
	return {
		TMPDIR: tmp,
		TMP: tmp,
		TEMP: tmp,
		HOME: join(scratch, 'home'),
		XDG_CACHE_HOME: join(scratch, 'cache'),
		PYTHONPYCACHEPREFIX: join(scratch, 'pycache'),
		COMONAD_SCRATCH: scratch,
	};
}

/** The scratch tree a test shell uses; created before the command starts so the sandbox can bind it. */
function createScratch(root: string, withHome: boolean): void {
	try {
		mkdirSync(root, { recursive: true });
		if (!withHome) {
			return;
		}
		for (const name of ['tmp', 'home', 'cache', 'pycache']) {
			mkdirSync(join(root, name), { recursive: true });
		}
	} catch {
		// An unwritable scratch is the command's failure to report, not this helper's to pre-empt.
	}
}

/** The argv that runs `argv` under the OS sandbox, or `null` when there is none to apply. */
function sandboxArgv(argv: string[], cwd: string, options: SandboxOptions): string[] | null {
	const kind = sandboxKind();
	if (kind === 'macos') {
		const exe = findExecutable('sandbox-exec');
		return exe ? [exe, '-p', buildSbpl(cwd, options), '--', ...argv] : null;
	}
	if (kind === 'bwrap') {
		const exe = findExecutable('bwrap');
		return exe ? bwrapArguments(exe, argv, cwd, options) : null;
	}
	return null;
}

/** A bare command name searches the same PATH the child gets, not the host's alone. */
function executable(file: string, env: NodeJS.ProcessEnv | undefined): string {
	if (platform() === 'win32' || file.includes('/')) {
		return file;
	}
	return findExecutable(file, env?.PATH ?? process.env.PATH) ?? file;
}

export async function runCommand(argv: string[], cwd: string, options: SandboxOptions): Promise<RunResult> {
	// The login-shell probe can take seconds on a fresh host; a stopped turn should not wait for it.
	try {
		await abortable(options.signal, warmLoginPath());
	} catch (error) {
		if (options.signal?.aborted) {
			return { code: 1, stdout: '', stderr: '', timedOut: false, aborted: true };
		}
		throw error;
	}
	const env = sandboxEnv(options, sandboxKind(), loginPathNow(), cwd);
	const sandboxed = sandboxArgv(argv, cwd, options) ?? argv;
	return runProcess(sandboxed, cwd, options.timeoutMs, env, options.signal);
}

/**
 * Starts a command under the OS sandbox and hands back the running child, for callers that read its
 * output as it arrives instead of waiting for it to exit.
 */
export function spawnSandboxed(argv: string[], cwd: string, options: SandboxOptions): ChildProcess {
	const env = sandboxEnv(options, sandboxKind(), loginPathNow(), cwd);
	const sandboxed = sandboxArgv(argv, cwd, options) ?? argv;
	return spawn(executable(sandboxed[0]!, env), sandboxed.slice(1), spawnOptions(cwd, env));
}

/** Children lead their own group on POSIX, so a signal can reach the whole tree without the host's. */
function spawnOptions(cwd: string, env: NodeJS.ProcessEnv | undefined): SpawnOptions {
	return {
		cwd,
		env,
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: platform() !== 'win32',
		windowsHide: platform() === 'win32',
	};
}

/**
 * Kill a spawned command and its descendants. POSIX signals the child's process group; Windows
 * uses taskkill's tree. Only call this on children spawned detached on POSIX.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
	const pid = child.pid;
	if (!pid) {
		return;
	}
	if (platform() === 'win32') {
		spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
		try {
			child.kill();
		} catch {
			// Already gone.
		}
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// Already gone.
		}
	}
}

export function runProcess(
	argv: string[],
	cwd: string,
	timeoutMs: number,
	env?: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<RunResult> {
	if (signal?.aborted) {
		return Promise.resolve({ code: 1, stdout: '', stderr: '', timedOut: false, aborted: true });
	}
	return new Promise((resolvePromise, reject) => {
		const child = spawn(executable(argv[0]!, env), argv.slice(1), spawnOptions(cwd, env));
		let stdout = '';
		let stderr = '';
		let stdoutCut = false;
		let stderrCut = false;
		let timedOut = false;
		let aborted = false;
		let settled = false;
		const cap = 30_000;
		const take = (current: string, chunk: string, cut: boolean): { text: string; cut: boolean } => {
			if (cut) {
				return { text: current, cut: true };
			}
			const next = current + chunk;
			return next.length > cap ? { text: next.slice(0, cap), cut: true } : { text: next, cut: false };
		};
		let timer: NodeJS.Timeout | undefined;
		let drain: NodeJS.Timeout | undefined;
		const finish = (result: RunResult): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			clearTimeout(drain);
			signal?.removeEventListener('abort', onAbort);
			// A pipe-holding grandchild must not keep the turn waiting after the tree was killed.
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolvePromise({
				...result,
				stdout: stdoutCut ? `${result.stdout}\n[...truncated, ${cap} chars]` : result.stdout,
				stderr: stderrCut ? `${result.stderr}\n[...truncated, ${cap} chars]` : result.stderr,
			});
		};
		const kill = (why: 'timeout' | 'abort'): void => {
			if (settled) {
				return;
			}
			if (why === 'timeout') {
				timedOut = true;
			} else {
				aborted = true;
			}
			killProcessTree(child);
			// Do not wait for `close`: it arrives only after every inherited pipe is gone.
			clearTimeout(drain);
			drain = setTimeout(() => finish({ code: child.exitCode ?? 1, stdout, stderr, timedOut, aborted }), 100);
		};
		const onAbort = (): void => kill('abort');
		timer = setTimeout(() => kill('timeout'), Math.max(250, timeoutMs));
		signal?.addEventListener('abort', onAbort, { once: true });
		child.stdout?.setEncoding('utf8');
		child.stderr?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => {
			const next = take(stdout, chunk, stdoutCut);
			stdout = next.text;
			stdoutCut = next.cut;
		});
		child.stderr?.on('data', (chunk: string) => {
			const next = take(stderr, chunk, stderrCut);
			stderr = next.text;
			stderrCut = next.cut;
		});
		child.on('error', (error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			clearTimeout(drain);
			signal?.removeEventListener('abort', onAbort);
			reject(error);
		});
		child.on('exit', (code) => {
			// The process is gone, so its deadline no longer applies: a timer that fired after this
			// would call a finished command timed out and kill the group it deliberately left behind.
			clearTimeout(timer);
			if (timedOut || aborted) {
				finish({ code: code ?? 1, stdout, stderr, timedOut, aborted });
				return;
			}
			// A daemonized grandchild can hold the pipes open forever; settle shortly after exit.
			drain = setTimeout(() => finish({ code: code ?? 1, stdout, stderr, timedOut, aborted }), 1_000);
		});
		child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr, timedOut, aborted }));
	});
}

export function formatResult(result: RunResult, limit = 30_000): string {
	const clipText = (text: string) => (text.length > limit ? `${text.slice(0, limit)}\n[...truncated, ${text.length} chars]` : text);
	const parts = [`exit_code: ${result.code}`];
	if (result.timedOut) {
		parts.push('timed_out: true');
	}
	if (result.stdout) {
		parts.push(`stdout:\n${clipText(result.stdout)}`);
	}
	if (result.stderr) {
		parts.push(`stderr:\n${clipText(result.stderr)}`);
	}
	return parts.join('\n');
}

const SYSTEM_READ_PREFIXES = [
	'/usr',
	'/bin',
	'/sbin',
	'/private/tmp',
	'/var',
	'/etc',
	'/opt',
	'/Library',
	'/System',
	'/Applications',
	'/dev',
];

function quote(path: string): string {
	return path.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

export function buildSbpl(workspace: string, options: SandboxOptions): string {
	const root = canonicalPath(workspace);
	const scratch = options.scratch?.trim() ? canonicalPath(options.scratch) : undefined;
	const write = writeScopeFor(options);
	const lines = ['(version 1)', '(allow default)'];
	// SBPL is last-match-wins: an allow for the workspace does not close writes outside it, so the
	// deny has to come first. Without it, a workspace-write sandbox did nothing on macOS.
	if (write !== 'all') {
		lines.push('(deny file-write*)');
	}
	if (write === 'workspace') {
		lines.push(`(allow file-write* (subpath "${quote(root)}"))`);
		// The workspace-writable shell's TMPDIR is the session scratch: <scratch>/tmp.
		if (scratch) {
			lines.push(`(allow file-write* (subpath "${quote(scratch)}"))`);
		}
	}
	// The test shell: the workspace above stays read-only; only the scratch tree opens for writing.
	if (write === 'scratch' && scratch) {
		lines.push(`(allow file-write* (subpath "${quote(scratch)}"))`);
	}
	// A brokered request may need the workspace and the session scratch at once (a nested
	// workspace-write command still wants HOME/TMPDIR in scratch). The broker checked both roots
	// against the caller's capability before building this profile.
	if (write !== 'none' && write !== 'all') {
		for (const root of options.extraWriteRoots ?? []) {
			const path = canonicalPath(root);
			if (path) {
				lines.push(`(allow file-write* (subpath "${quote(path)}"))`);
			}
		}
	}
	if (options.broker) {
		const socket = canonicalPath(options.broker.socket);
		const dir = canonicalPath(dirname(socket));
		// The client may connect to the socket, but must not be able to unlink or replace it.
		lines.push(`(deny file-write* (subpath "${quote(dir)}"))`);
		lines.push(`(allow file-write* (literal "${quote(socket)}"))`);
	}
	lines.push('(allow file-write* (literal "/dev/null"))');
	if (sandboxConfinesReads(options.sandboxMode)) {
		// Reads start closed, so the boundary is the allow-list below rather than a deny-list.
		lines.push('(deny file-read*)');
	}
	lines.push(`(allow file-read* (subpath "${quote(root)}"))`);
	// Test output is meant to be read back, even when reads are confined to the workspace.
	if (scratch) {
		lines.push(`(allow file-read* (subpath "${quote(scratch)}"))`);
	}
	for (const root of options.extraReadRoots ?? []) {
		const path = canonicalPath(root);
		if (path) {
			lines.push(`(allow file-read* (subpath "${quote(path)}"))`);
		}
	}
	for (const denyPath of options.denyReadPaths) {
		if (denyPath && denyPath.includes('/')) {
			const denied = canonicalPath(denyPath);
			lines.push(`(deny file-read* (subpath "${quote(denied)}"))`);
			lines.push(`(deny file-write* (subpath "${quote(denied)}"))`);
		}
	}
	for (const prefix of [...SYSTEM_READ_PREFIXES, process.execPath.replace(/\/[^/]+$/, '')]) {
		if (prefix) {
			lines.push(`(allow file-read* (subpath "${quote(prefix)}"))`);
		}
	}
	// The shell still has to be able to read the binaries it runs: the login PATH can point at
	// directories the system prefixes above do not cover.
	for (const entry of effectivePath().split(delimiter).filter(Boolean)) {
		lines.push(`(allow file-read* (subpath "${quote(entry)}"))`);
	}
	if (options.network) {
		lines.push('(allow network*)');
	} else {
		// Everything off except loopback, which a test server or an IPC client needs. The filters
		// are spelled per operation: `local ip` on `network*` also admits outbound traffic.
		lines.push('(deny network*)');
		lines.push('(allow network* (local unix-socket))');
		lines.push('(allow network-bind (local ip "localhost:*"))');
		lines.push('(allow network-inbound (local ip "localhost:*"))');
		lines.push('(allow network-outbound (remote ip "localhost:*"))');
	}
	return lines.join('\n');
}

/** Read-only system mounts a confined shell needs to run at all. */
const SYSTEM_BIND_PREFIXES = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/System', '/opt/homebrew'];

export function bwrapArguments(bwrap: string, command: string[], cwd: string, options: SandboxOptions): string[] {
	const root = canonicalPath(cwd);
	const tmpRoot = canonicalPath('/tmp');
	const scratch = options.scratch?.trim() ? canonicalPath(options.scratch) : undefined;
	const write = writeScopeFor(options);
	const openWrite = write === 'all';
	const workspaceWrite = write === 'workspace';
	const scratchWrite = write === 'scratch';
	const args = [bwrap, '--die-with-parent'];
	if (!options.network) {
		args.push('--unshare-net');
	}
	// The base view goes on first: a later mount wins over an earlier one for the same destination,
	// so everything below it — the special mounts, the workspace and the scratch — is what the shell
	// actually sees.
	const openRead = !sandboxConfinesReads(options.sandboxMode);
	if (openWrite) {
		args.push('--bind', '/', '/');
	} else if (openRead) {
		args.push('--ro-bind', '/', '/');
	} else {
		for (const prefix of SYSTEM_BIND_PREFIXES) {
			if (existsSync(prefix)) {
				args.push('--ro-bind', prefix, prefix);
			}
		}
		for (const entry of effectivePath().split(delimiter).filter(Boolean)) {
			if (existsSync(entry)) {
				args.push('--ro-bind', entry, entry);
			}
		}
	}
	args.push('--proc', '/proc', '--dev', '/dev');
	// A private /tmp, never the host's. It stays writable for a test runner's scratch, for a
	// workspace-writable shell and for open writes; read-only scopes remount it after the workspace
	// bind, so a workspace under /tmp keeps its own writable mount.
	if (root !== tmpRoot) {
		args.push('--tmpfs', '/tmp');
	}
	args.push(openWrite || workspaceWrite ? '--bind' : '--ro-bind', root, root);
	// Only the test shell has a scratch tree of its own. Its bind comes after the workspace so it
	// can carve a writable hole out of a read-only workspace; every other scope already sees the
	// scratch (or does not use it) through the workspace mount, so a separate ro-bind would only
	// make a workspace-writable tree read-only again.
	if (scratch && scratch !== root && scratchWrite) {
		args.push('--bind', scratch, scratch);
	}
	if (!openWrite) {
		for (const extra of options.extraWriteRoots ?? []) {
			const path = canonicalPath(extra);
			if (path && existsSync(path)) {
				args.push('--bind', path, path);
			}
		}
		for (const extra of options.extraReadRoots ?? []) {
			const path = canonicalPath(extra);
			if (path && existsSync(path)) {
				args.push('--ro-bind', path, path);
			}
		}
	}
	for (const denyPath of options.denyReadPaths) {
		if (existsSync(denyPath)) {
			args.push('--ro-bind', '/dev/null', canonicalPath(denyPath));
		}
	}
	if (root !== tmpRoot && !openWrite && !scratchWrite && !workspaceWrite) {
		args.push('--remount-ro', '/tmp');
	}
	args.push('--chdir', root, '--', ...(options.network ? command : loopbackCommand(command)));
	return args;
}

/**
 * A private network namespace starts with `lo` down. Bring it up when the image has a tool for it,
 * so a test server can listen while the outside stays unreachable; `exec` keeps the exit code.
 */
const LOOPBACK_UP =
	'command -v ip >/dev/null 2>&1 && ip link set lo up >/dev/null 2>&1; command -v ifconfig >/dev/null 2>&1 && ifconfig lo up >/dev/null 2>&1; exec "$@"';

function loopbackCommand(command: string[]): string[] {
	return ['/bin/sh', '-c', LOOPBACK_UP, 'comonad-loopback', ...command];
}
