// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { missingAncestor } from '../lib/created';
import {
	formatResult,
	runCommand,
	shellArgv,
	sandboxAllowsWrites,
	sandboxConfinesReads,
	sandboxKind,
	sandboxNested,
	sandboxWrites,
	type SandboxKind,
	type SandboxMode,
} from '../lib/sandbox';
import { sandboxName } from '../lib/policy';
import { BrokerError, brokerFromEnv, runBrokerExec } from '../lib/broker-client';
import { creationTargets, directoryTargets, rmTargets } from '../lib/shell';
import { objectSchema, type SessionPolicy, type ToolContext } from '../lib/types';
import { toolset } from '../services/tools';

/** Shell tools with OS sandboxing (sandbox-exec on macOS, bwrap on Linux). */

/** The model may choose a foreground deadline, but not one that can hang a turn. */
export const MIN_SHELL_TIMEOUT_SECONDS = 1;
export const MAX_SHELL_TIMEOUT_SECONDS = 300;
/** Mirrors the settings default, for a corrupt stored policy. */
const DEFAULT_SHELL_TIMEOUT_SECONDS = 60;
/** setTimeout treats delays above 2^31-1 ms as immediate; keep the human value inside its range. */
const TIMER_SAFE_SECONDS = Math.floor(0x7fff_ffff / 1000);

type Presence = 'present' | 'absent' | 'unknown';

/** Only ENOENT proves a path absent; a permission error must not become provenance. */
async function presence(path: string): Promise<Presence> {
	try {
		await lstat(path);
		return 'present';
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
	}
}

async function createdFile(path: string): Promise<boolean> {
	try {
		return !(await lstat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function createdDirectory(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isDirectory();
	} catch {
		return false;
	}
}

/** A numeric timeout from tool arguments; numeric strings count, everything else is absent. */
function seconds(value: unknown): number | undefined {
	if (typeof value === 'number') {
		return Number.isNaN(value) ? undefined : value;
	}
	if (typeof value === 'string' && value.trim() !== '') {
		const parsed = Number(value);
		return Number.isNaN(parsed) ? undefined : parsed;
	}
	return undefined;
}

/**
 * The deadline for one foreground shell call, in seconds. The model's `timeout` is clamped to
 * 1–300; an absent or non-numeric value falls back to the configured `commandTimeout`. With
 * `commandTimeoutOverride` on, the model's value is discarded. The configured value is the human's
 * decision, so it is not held to the model's cap, only to setTimeout's range.
 */
export function shellTimeoutSeconds(
	policy: Pick<SessionPolicy, 'commandTimeout'> & { commandTimeoutOverride?: boolean },
	requested?: unknown,
): number {
	const configured = seconds(policy.commandTimeout);
	const fallback =
		configured === undefined || configured < MIN_SHELL_TIMEOUT_SECONDS
			? DEFAULT_SHELL_TIMEOUT_SECONDS
			: Math.min(TIMER_SAFE_SECONDS, configured);
	if (policy.commandTimeoutOverride === true) {
		return fallback;
	}
	const asked = seconds(requested);
	return asked === undefined
		? fallback
		: Math.min(MAX_SHELL_TIMEOUT_SECONDS, Math.max(MIN_SHELL_TIMEOUT_SECONDS, asked));
}

type ShellTool = 'run_shell' | 'run_shell_readonly' | 'run_shell_test';

/** The environment a nested tool passes through the broker: useful, small, and never secret. */
function brokerEnv(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of [
		'PATH',
		'HOME',
		'TMPDIR',
		'TMP',
		'TEMP',
		'XDG_CACHE_HOME',
		'XDG_CONFIG_HOME',
		'XDG_DATA_HOME',
		'COMONAD_HOME',
		'COMONAD_SCRATCH',
		'COMONAD_WORKSPACE',
		'DISPLAY',
		'LANG',
		'LC_ALL',
		'TERM',
	]) {
		const value = process.env[key];
		if (value) {
			out[key] = value;
		}
	}
	return out;
}

async function run(
	ctx: ToolContext,
	command: string,
	write: 'none' | 'scratch' | undefined,
	requestedTimeout: unknown,
	tool: ShellTool,
	broker?: { socket: string; token: string },
): Promise<string> {
	// The same precondition the gate applies, repeated here so a direct caller cannot run a
	// read-only shell — or any shell outside the No sandbox mode — with no OS sandbox at all.
	if (sandboxKind() === 'none' && (write === 'none' || ctx.policy.sandboxMode !== 'danger-full-access' || !ctx.policy.network)) {
		return `Error: ${
			write === 'none'
				? 'a read-only shell needs an OS sandbox'
				: ctx.policy.sandboxMode !== 'danger-full-access'
					? `shell commands need an OS sandbox outside the ${sandboxName('danger-full-access')} mode`
					: 'shell commands need an OS sandbox to enforce the network access policy'
		}`;
	}
	const workspace = ctx.policy.workingDirectory;
	// A test shell cannot create workspace files, so its redirections must not become provenance.
	const track = process.platform !== 'win32' && Boolean(workspace.trim()) && write !== 'scratch';
	const creates = track ? creationTargets(command, workspace) : [];
	const removals = track ? rmTargets(command, workspace) : [];
	const before = await Promise.all(creates.map(presence));
	// A literal mkdir names a directory the session may own; remembering the highest missing
	// ancestor before the command keeps the whole subtree owned even for `mkdir -p a/b/c`.
	const directories = track ? await Promise.all(directoryTargets(command, workspace).map((dir) => missingAncestor(dir, workspace))) : [];
	const endpoint = brokerFromEnv();
	let result;
	if (endpoint) {
		// A nested Comonad cannot apply its own seatbelt. It asks the unsandboxed extension host,
		// which checks this request against the capability the outer shell exported.
		try {
			result = await runBrokerExec(
				endpoint,
				{
					type: 'exec',
					tool,
					command,
					cwd: workspace,
					workspace,
					scratch: ctx.scratchDirectory,
					mode: ctx.policy.sandboxMode,
					timeoutMs: shellTimeoutSeconds(ctx.policy, requestedTimeout) * 1000,
					env: brokerEnv(),
				},
				ctx.signal,
			);
		} catch (error) {
			const message = error instanceof BrokerError ? `${error.code}: ${error.message}` : (error as Error).message;
			return `Error: BrokerRequestFailed: ${message}`;
		}
	} else {
		if (sandboxNested()) {
			return 'Error: NestedSandboxUnsupported: this process is already inside an OS sandbox and no broker is available; run the command on the host instead';
		}
		result = await runCommand(shellArgv(command), workspace, shellOptions(ctx, write, requestedTimeout, broker));
	}
	for (let index = 0; index < creates.length; index += 1) {
		const path = creates[index]!;
		if (before[index] === 'absent' && (await createdFile(path))) {
			ctx.noteCreated?.(path);
		}
	}
	for (const dir of directories) {
		if (dir && (await createdDirectory(dir))) {
			ctx.noteCreatedDir?.(dir);
		}
	}
	// A parsed rm that actually removed the path makes its provenance stale: a later user file at
	// the same path must not inherit the exemption.
	for (const path of removals) {
		if ((await presence(path)) === 'absent') {
			ctx.noteDeleted?.(path);
		}
	}
	const output = formatResult(result);
	// The model has to know where it may put a report; the path is the same inside the sandbox.
	return write === 'scratch' && ctx.scratchDirectory ? `scratch: ${ctx.scratchDirectory}\n${output}` : output;
}

/**
 * The boundary a shell tool runs under, from the session policy. `write` narrows the mode for a
 * tool whose capability promises less: `run_shell_readonly` writes nothing, `run_shell_test` writes
 * only its scratch tree.
 */
function shellOptions(
	ctx: ToolContext,
	write?: 'none' | 'scratch',
	requestedTimeout?: unknown,
	broker?: { socket: string; token: string },
) {
	const workspace = ctx.policy.workingDirectory;
	return {
		sandboxMode: ctx.policy.sandboxMode,
		write,
		scratch: ctx.scratchDirectory,
		network: ctx.policy.network,
		denyReadPaths: deniedFiles(workspace, ctx.policy.denyReadPaths),
		// Only runCommand reads these; start_shell spawns without a deadline or a turn signal.
		timeoutMs: shellTimeoutSeconds(ctx.policy, requestedTimeout) * 1000,
		signal: ctx.signal,
		filterEnv: ctx.sensitiveEnv !== false,
		broker,
	};
}

/** Resolves deny patterns to absolute paths so the OS sandbox can enforce them. */
function deniedFiles(workspace: string, patterns: readonly string[]): string[] {
	const found = new Set<string>();
	if (patterns.includes('.env')) {
		const direct = join(workspace, '.env');
		if (existsSync(direct)) {
			found.add(direct);
		}
	}
	if (patterns.includes('**/.env')) {
		collect(workspace, found, 0);
	}
	for (const pattern of patterns) {
		if (pattern !== '.env' && pattern !== '**/.env' && !pattern.includes('*') && pattern.includes('/')) {
			found.add(join(workspace, pattern));
		}
	}
	return [...found];
}

function collect(dir: string, found: Set<string>, depth: number): void {
	if (depth > 4) {
		return;
	}
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (name === 'node_modules' || name === '.git' || name === 'dist') {
			continue;
		}
		const path = join(dir, name);
		if (name === '.env') {
			found.add(path);
		} else {
			try {
				if (statSync(path).isDirectory()) {
					collect(path, found, depth + 1);
				}
			} catch {
				// unreadable entries are skipped
			}
		}
	}
}

/** Reports the OS sandbox in use and the file range the sandbox mode enforces. */
export function sandboxStatus(mode: SandboxMode, kind: SandboxKind = sandboxKind()): string {
	const engine = kind === 'none' ? 'no OS sandbox available' : `sandbox: ${kind === 'macos' ? 'sandbox-exec' : kind}`;
	const reads = sandboxConfinesReads(mode) ? 'workspace reads' : 'all reads';
	const scope = sandboxWrites(mode);
	const writes = scope === 'none' ? 'no writes' : scope === 'workspace' ? 'workspace writes' : 'all writes';
	return `${engine} · ${sandboxName(mode)}: ${reads}, ${writes}`;
}

/** The optional per-call deadline both foreground tools share. */
const timeoutParameter = {
	type: 'number',
	minimum: MIN_SHELL_TIMEOUT_SECONDS,
	maximum: MAX_SHELL_TIMEOUT_SECONDS,
	description:
		'Seconds before the command is killed. Defaults to the configured command timeout; clamped to 1–300. The user can pin a fixed value, in which case this is ignored. Use start_shell for work that should keep running.',
};

/** The one-line title the chat card shows; the command itself is the summary below it. */
const descriptionParameter = {
	type: 'string',
	description:
		'A 5–10 word title for this call, shown on the tool card. Describe the intent (e.g. "Run the unit tests"), not the command syntax.',
};

export const shellTools = toolset([
	{
		name: 'run_shell_readonly',
		description:
			'Run a shell command in a read-only sandbox. Use for inspection: git, ls, tests that do not write. For a test or build that needs temp space, use run_shell_test. Pass timeout (seconds) to give a slow command more time; the maximum is 300.',
		capability: 'shell_ro',
		needsNetwork: false,
		needsWorkspace: true,
		parameters: objectSchema(
			{ command: { type: 'string' }, description: descriptionParameter, timeout: timeoutParameter },
			['command', 'description'],
		),
		execute(args, ctx) {
			const { command, timeout } = args as { command: string; timeout?: unknown };
			return run(ctx, command, 'none', timeout, 'run_shell_readonly');
		},
	},
	{
		name: 'run_shell_test',
		description:
			'Run a command with the rest of the workspace read-only and only the session scratch directory writable. Use for tests, linters and builds; TMPDIR, HOME, XDG_CACHE_HOME and COMONAD_SCRATCH already point into that directory. Writes elsewhere in the workspace fail, so a build that emits next to its config needs a copy of the workspace inside the scratch tree. A nested Comonad can request its own sandbox through the broker. Pass timeout (seconds) for a slow command; the maximum is 300.',
		capability: 'shell_test',
		needsNetwork: false,
		needsWorkspace: true,
		parameters: objectSchema(
			{ command: { type: 'string' }, description: descriptionParameter, timeout: timeoutParameter },
			['command', 'description'],
		),
		async execute(args, ctx) {
			const { command, timeout } = args as { command: string; timeout?: unknown };
			// The sandbox is the capability's whole contract. Without one the command would run
			// unconfined, so this refuses even when a gate or a direct caller let the call through.
			if (sandboxKind() === 'none') {
				return 'Error: run_shell_test needs an OS sandbox (sandbox-exec on macOS, bwrap on Linux); none is available';
			}
			if (!sandboxAllowsWrites(ctx.policy.sandboxMode)) {
				return `Error: run_shell_test needs a writable scratch tree; the ${sandboxName(ctx.policy.sandboxMode)} sandbox refuses every write`;
			}
			if (!ctx.scratchDirectory?.trim()) {
				return 'Error: no scratch directory is configured for this session';
			}
			// The outer test shell exports a broker endpoint so a nested Comonad can ask the
			// unsandboxed host for its own sandbox. A nested test shell already has an endpoint from
			// its parent; it must use that one rather than trying to open a second broker.
			let broker: { socket: string; token: string } | undefined;
			if (!brokerFromEnv() && ctx.broker) {
				try {
					broker = await ctx.broker.open({
						sessionId: ctx.sessionId,
						rootSessionId: ctx.rootSessionId ?? ctx.sessionId,
						workspace: ctx.policy.workingDirectory,
						scratch: ctx.scratchDirectory,
						sandboxMode: ctx.policy.sandboxMode,
						write: 'scratch',
						network: ctx.policy.network,
						denyReadPaths: ctx.policy.denyReadPaths,
					});
				} catch (error) {
					return `Error: BrokerUnavailable: ${(error as Error).message}`;
				}
			}
			return run(ctx, command, 'scratch', timeout, 'run_shell_test', broker);
		},
	},
	{
		name: 'run_shell',
		description:
			'Run a shell command in the session sandbox; the sandbox mode sets the writable range. Use for builds, tests and formatters. Pass timeout (seconds) for a slow command; the maximum is 300. Use start_shell for servers and watchers that should keep running.',
		capability: 'shell_rw',
		needsNetwork: false,
		needsWorkspace: true,
		parameters: objectSchema(
			{ command: { type: 'string' }, description: descriptionParameter, timeout: timeoutParameter },
			['command', 'description'],
		),
		execute(args, ctx) {
			const { command, timeout } = args as { command: string; timeout?: unknown };
			return run(ctx, command, undefined, timeout, 'run_shell');
		},
	},
	{
		name: 'start_shell',
		description:
			'Start a long-running shell command in the background; it has no timeout. Read output with shell_output.',
		capability: 'shell_rw',
		needsNetwork: false,
		needsWorkspace: true,
		parameters: objectSchema({ command: { type: 'string' }, description: descriptionParameter }, ['command', 'description']),
		async execute(args, ctx) {
			const { command } = args as { command: string };
			if (brokerFromEnv() || sandboxNested()) {
				return 'Error: NestedSandboxUnsupported: a background task cannot be created from inside a sandbox yet; run it on the host';
			}
			if (sandboxKind() === 'none' && (ctx.policy.sandboxMode !== 'danger-full-access' || !ctx.policy.network)) {
				return `Error: background shell commands need an OS sandbox ${
					ctx.policy.sandboxMode !== 'danger-full-access' ? `outside the ${sandboxName('danger-full-access')} mode` : 'to enforce the network access policy'
				}`;
			}
			const task = await ctx.tasks.start(command, ctx.policy.workingDirectory, shellOptions(ctx));
			return `started task ${task.id}: ${command}`;
		},
	},
	{
		name: 'shell_output',
		description: 'Read the output of a background task started with start_shell.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema({ id: { type: 'string' }, tail: { type: 'number' } }, ['id']),
		async execute(args, ctx) {
			const { id, tail } = args as { id: string; tail?: number };
			return ctx.tasks.read(id, tail);
		},
	},
	{
		name: 'stop_shell',
		description: 'Stop a background task started with start_shell.',
		capability: 'shell_rw',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema({ id: { type: 'string' } }, ['id']),
		async execute(args, ctx) {
			const { id } = args as { id: string };
			return ctx.tasks.stop(id) ? `stopped ${id}` : `task ${id} is not running`;
		},
	},
]);
