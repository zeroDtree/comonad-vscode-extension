// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { issueAuthorization } from '../lib/authorization';
import type { ToolContext } from '../lib/types';
import { createTestKernel } from './harness';
import { scratchDirectory } from '../lib/scratch';
import { sandboxKind, sandboxNested } from '../lib/sandbox';
import { shellTools } from '../tools/shell';
import {
	brokerCapabilityFor,
	checkBrokerRequest,
	MAX_BROKER_DEPTH,
	type BrokerCapability,
	type BrokerExecRequest,
	type BrokerVscodeRequest,
} from '../lib/broker-protocol';
import { isInsideReal, realPathFor } from '../lib/scratch';

function authReply(socket: string, token: string): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const client = connect(socket);
		let buffer = '';
		client.setEncoding('utf8');
		client.on('connect', () => client.write(`${JSON.stringify({ type: 'auth', token })}\n`));
		client.on('data', (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf('\n');
			if (end >= 0) {
				client.destroy();
				resolve(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>);
			}
		});
		client.on('error', reject);
	});
}

suite('Sandbox broker', () => {
	test('a scratch-write capability allows a workspace inside the scratch and refuses the host workspace', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-broker-'));
		try {
			const scratch = join(root, 'scratch');
			const repo = join(scratch, 'repo');
			const host = join(root, 'host');
			mkdirSync(repo, { recursive: true });
			mkdirSync(host, { recursive: true });
			const cap = brokerCapabilityFor({
				sessionId: 's',
				rootSessionId: 's',
				workspace: host,
				scratch,
				sandboxMode: 'workspace-write',
				write: 'scratch',
				network: false,
				denyReadPaths: [],
			});
			assert.deepStrictEqual(cap.writeRoots, [realPathFor(scratch)]);
			assert.strictEqual(cap.read, 'all');

			writeFileSync(join(host, '.env'), 'TOKEN=1');
			const denied = brokerCapabilityFor({
				sessionId: 's',
				rootSessionId: 's',
				workspace: host,
				scratch,
				sandboxMode: 'workspace-write',
				write: 'scratch',
				network: false,
				denyReadPaths: ['.env'],
			});
			assert.deepStrictEqual(denied.denyReadPaths, [realPathFor(join(host, '.env'))]);

			const inside: BrokerExecRequest = {
				type: 'exec',
				tool: 'run_shell',
				command: 'true',
				cwd: repo,
				workspace: repo,
				scratch: join(repo, '.comonad'),
				mode: 'workspace-write',
			};
			const allowed = checkBrokerRequest(cap, inside);
			assert.strictEqual(allowed.ok, true, allowed.ok ? '' : allowed.message);

			const outside = checkBrokerRequest(cap, { ...inside, workspace: host, cwd: host });
			assert.strictEqual(outside.ok, false);
			if (!outside.ok) {
				assert.strictEqual(outside.code, 'BrokerCapabilityDenied');
			}

			const testShell = checkBrokerRequest(cap, {
				...inside,
				tool: 'run_shell_test',
				scratch: join(repo, '.comonad', 'scratch', 's'),
			});
			assert.strictEqual(testShell.ok, true, testShell.ok ? '' : testShell.message);

			const readonly = checkBrokerRequest(cap, { ...inside, tool: 'run_shell_readonly', mode: 'read-only' });
			assert.strictEqual(readonly.ok, true, readonly.ok ? '' : readonly.message);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('a full-access outer mode with a scratch-only tool still narrows a full-access request', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-broker-'));
		try {
			const scratch = join(root, 'scratch');
			const repo = join(scratch, 'repo');
			mkdirSync(repo, { recursive: true });
			const cap = brokerCapabilityFor({
				sessionId: 's',
				rootSessionId: 's',
				workspace: root,
				scratch,
				sandboxMode: 'danger-full-access',
				write: 'scratch',
				network: true,
				denyReadPaths: [],
			});
			const result = checkBrokerRequest(cap, {
				type: 'exec',
				tool: 'run_shell',
				command: 'true',
				cwd: repo,
				workspace: repo,
				scratch: join(repo, '.comonad'),
				mode: 'danger-full-access',
			});
			assert.strictEqual(result.ok, true, result.ok ? '' : result.message);
			if (result.ok) {
				assert.strictEqual(result.options.write, 'scratch');
				assert.strictEqual(result.child.writeScope, 'scratch');
				assert.ok(result.child.writeRoots.every((path) => isInsideReal(scratch, path)));
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('a full-access nested request is refused by a scratch-write capability', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-broker-'));
		try {
			const scratch = join(root, 'scratch');
			mkdirSync(scratch, { recursive: true });
			const cap = brokerCapabilityFor({
				sessionId: 's',
				rootSessionId: 's',
				workspace: root,
				scratch,
				sandboxMode: 'workspace-write',
				write: 'scratch',
				network: false,
				denyReadPaths: [],
			});
			const denied = checkBrokerRequest(cap, {
				type: 'exec',
				tool: 'run_shell',
				command: 'true',
				cwd: root,
				workspace: root,
				mode: 'danger-full-access',
			});
			assert.strictEqual(denied.ok, false);
			if (!denied.ok) {
				assert.strictEqual(denied.code, 'BrokerCapabilityDenied');
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('VS Code user-data and extensions must live inside the scratch', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-broker-'));
		try {
			const scratch = join(root, 'scratch');
			const repo = join(scratch, 'repo');
			mkdirSync(repo, { recursive: true });
			const cap = brokerCapabilityFor({
				sessionId: 's',
				rootSessionId: 's',
				workspace: root,
				scratch,
				sandboxMode: 'workspace-write',
				write: 'scratch',
				network: false,
				denyReadPaths: [],
			});
			const request: BrokerVscodeRequest = {
				type: 'vscodeTest',
				executable: process.execPath,
				args: [],
				cwd: repo,
				workspace: repo,
				scratch,
				userData: join(scratch, 'ud'),
				extensions: join(scratch, 'ext'),
			};
			const allowed = checkBrokerRequest(cap, request);
			assert.strictEqual(allowed.ok, true, allowed.ok ? '' : allowed.message);
			if (allowed.ok) {
				assert.strictEqual(allowed.options.write, 'scratch');
				assert.strictEqual(allowed.options.scratch, realPathFor(scratch));
				assert.strictEqual(allowed.child.depth, cap.depth + 1);
			}
			const escaped = checkBrokerRequest(cap, { ...request, userData: join(root, 'ud') });
			assert.strictEqual(escaped.ok, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('canonical containment refuses a symlink that leaves the scratch', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-broker-'));
		try {
			const scratch = join(root, 'scratch');
			const outside = join(root, 'outside');
			mkdirSync(scratch, { recursive: true });
			mkdirSync(outside, { recursive: true });
			symlinkSync(outside, join(scratch, 'link'));
			assert.strictEqual(isInsideReal(scratch, join(scratch, 'link')), false);
			assert.strictEqual(isInsideReal(scratch, join(scratch, 'link', 'file')), false);
			assert.strictEqual(isInsideReal(scratch, join(scratch, 'new', 'file')), true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('the broker binds a token to its session and rejects a token from another session', async function (this: { skip(): void }) {
		if (process.platform === 'win32') {
			this.skip();
			return;
		}
		const kernel = await createTestKernel();
		try {
			const root = scratchDirectory(kernel.host.workspace(), 'broker-test');
			assert.ok(root, 'the test host gets a scratch tree');
			try {
				const a = join(root, 'a');
				const b = join(root, 'b');
				mkdirSync(a, { recursive: true });
				mkdirSync(b, { recursive: true });
				const open = (sessionId: string, scratch: string) =>
					kernel.ctx.broker.open({
						sessionId,
						rootSessionId: sessionId,
						workspace: kernel.host.workspace(),
						scratch,
						sandboxMode: 'workspace-write',
						write: 'scratch',
						network: false,
						denyReadPaths: [],
					});
				const one = await open('a', a);
				const two = await open('b', b);
				const own = await authReply(one.socket, one.token);
				assert.strictEqual(own.type, 'ready');
				const foreign = await authReply(two.socket, one.token);
				assert.strictEqual(foreign.type, 'error');
				assert.strictEqual(foreign.code, 'BrokerTokenInvalid');
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			await kernel.dispose();
		}
	});

	test('parallel subagent sessions get independent sockets, tokens and scratches', async function (this: { skip(): void }) {
		if (process.platform === 'win32') {
			this.skip();
			return;
		}
		const kernel = await createTestKernel();
		const root = scratchDirectory(kernel.host.workspace(), 'parallel-root');
		try {
			assert.ok(root, 'the root session gets a scratch tree');
			const subA = scratchDirectory(kernel.host.workspace(), 'parallel-root', 'sub-a');
			const subB = scratchDirectory(kernel.host.workspace(), 'parallel-root', 'sub-b');
			assert.ok(subA && subB, 'each subagent gets a scratch tree');
			assert.notStrictEqual(subA, subB);
			const open = (sessionId: string, scratch: string) =>
				kernel.ctx.broker.open({
					sessionId,
					rootSessionId: 'parallel-root',
					workspace: kernel.host.workspace(),
					scratch,
					sandboxMode: 'workspace-write',
					write: 'scratch',
					network: false,
					denyReadPaths: [],
				});
			const rootHandle = await open('parallel-root', root!);
			const a = await open('sub-a', subA!);
			const b = await open('sub-b', subB!);
			assert.notStrictEqual(rootHandle.socket, a.socket);
			assert.notStrictEqual(a.socket, b.socket);
			assert.notStrictEqual(rootHandle.token, a.token);
			assert.strictEqual((await authReply(a.socket, a.token)).type, 'ready');
			assert.strictEqual((await authReply(b.socket, b.token)).type, 'ready');
			assert.strictEqual((await authReply(b.socket, a.token)).code, 'BrokerTokenInvalid');
			assert.strictEqual((await authReply(a.socket, rootHandle.token)).code, 'BrokerTokenInvalid');
		} finally {
			await kernel.dispose();
			if (root) {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	test('the broker launches a minimal VS Code test inside a test shell', async function (this: { skip(): void; timeout(ms: number): void }) {
		this.timeout(180_000);
		if (process.env.COMONAD_RUN_NESTED_E2E !== '1') {
			this.skip();
			return;
		}
		if (sandboxKind() === 'none' || sandboxNested()) {
			this.skip();
			return;
		}
		const source = resolve(__dirname, '..', '..');
		const platformName =
			process.platform === 'darwin'
				? process.arch === 'arm64'
					? 'darwin-arm64'
					: 'darwin'
				: process.platform === 'win32'
					? process.arch === 'arm64'
						? 'win32-arm64-archive'
						: 'win32-x64-archive'
					: process.arch === 'arm64'
						? 'linux-arm64'
						: 'linux-x64';
		const hostCode = [
			join(source, '.vscode-test', `vscode-${platformName}-1.148.0`, 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code'),
			join(source, '.vscode-test', `vscode-${platformName}-1.148.0`, 'code'),
			join(source, '.vscode-test', `vscode-${platformName}-1.148.0`, 'Code.exe'),
		].find((candidate) => existsSync(candidate));
		assert.ok(hostCode, 'the host VS Code install is available');
		const kernel = await createTestKernel();
		await kernel.ctx.plugin(shellTools);
		const scratch = scratchDirectory(source, 'broker-smoke');
		assert.ok(scratch, 'the outer session gets a scratch tree');
		const smoke = join(scratch!, 'smoke');
		try {
			rmSync(smoke, { recursive: true, force: true });
			mkdirSync(join(smoke, 'scripts'), { recursive: true });
			cpSync(join(source, 'scripts', 'broker-vscode'), join(smoke, 'scripts', 'broker-vscode'));
			chmodSync(join(smoke, 'scripts', 'broker-vscode'), 0o755);
			symlinkSync(join(source, 'node_modules'), join(smoke, 'node_modules'), 'dir');
			writeFileSync(
				join(smoke, 'package.json'),
				JSON.stringify({
					name: 'nested-smoke',
					publisher: 'comonad',
					version: '1.0.0',
					engines: { vscode: '^1.137.0' },
				}),
			);
			writeFileSync(
				join(smoke, 'nested-smoke.test.js'),
				`const { writeFileSync } = require('node:fs');\nconst { join } = require('node:path');\nsuite('nested smoke', () => {\n\ttest('runs inside the brokered test shell', () => {\n\t\twriteFileSync(join(process.env.COMONAD_SCRATCH, 'nested-ok.txt'), 'ok');\n\t});\n});\n`,
			);
			writeFileSync(
				join(smoke, 'nested-smoke.mjs'),
				`import { fileURLToPath } from 'node:url';\nimport { defineConfig } from '@vscode/test-cli';\nconst wrapper = fileURLToPath(new URL('./scripts/broker-vscode', import.meta.url));\nexport default defineConfig({\n\tfiles: 'nested-smoke.test.js',\n\tuseInstallation: { fromPath: wrapper },\n\tlaunchArgs: [\n\t\t\`--user-data-dir=\${process.env.COMONAD_SCRATCH}/ud\`,\n\t\t\`--extensions-dir=\${process.env.COMONAD_SCRATCH}/ext\`,\n\t\t'--disable-gpu',\n\t\t'--use-mock-keychain',\n\t\t'--disable-workspace-trust',\n\t\t'--skip-welcome',\n\t\t'--skip-release-notes',\n\t\t'--disable-telemetry',\n\t],\n});\n`,
			);
			const policy = { ...kernel.ctx.agent.policyFor(), workingDirectory: source };
			const signal = new AbortController().signal;
			const context = {
				sessionId: 'broker-smoke',
				rootSessionId: 'broker-smoke',
				batch: 0,
				authorization: issueAuthorization({ sessionId: 'broker-smoke', batch: 0, callIds: ['smoke'] }),
				workspace: source,
				policy,
				signal,
				log: () => undefined,
				ask: async () => [],
				todos: () => [],
				tasks: kernel.ctx.tasks,
				scratchDirectory: scratch,
				broker: kernel.ctx.broker,
			} as unknown as ToolContext;
			const result = await kernel.ctx.tools.invoke(
				{
					id: 'smoke',
					name: 'run_shell_test',
					arguments: JSON.stringify({
						command: `cd ${JSON.stringify(smoke)} && COMONAD_VSCODE_EXECUTABLE=${JSON.stringify(hostCode!)} npx vscode-test --config nested-smoke.mjs > smoke.log 2>&1`,
						description: 'nested smoke',
						timeout: 120,
					}),
				},
				context,
			);
			const log = existsSync(join(smoke, 'smoke.log')) ? readFileSync(join(smoke, 'smoke.log'), 'utf8') : '';
			assert.strictEqual(result.isError, false, result.content);
			assert.match(result.content, /exit_code: 0/, `${result.content}\n--- smoke log tail ---\n${log.slice(-12_000)}`);
			assert.strictEqual(readFileSync(join(scratch!, 'nested-ok.txt'), 'utf8'), 'ok');
		} catch (error) {
			// Keep the nested Code's own logs for a failed smoke run; the scratch is otherwise removed.
			try {
				cpSync(join(scratch!, 'ud', 'logs'), join(source, '.comonad', 'smoke-ud'), { recursive: true, force: true });
			} catch {
				// No logs to preserve.
			}
			try {
				cpSync(join(smoke, 'smoke.log'), join(source, '.comonad', 'smoke.log'), { force: true });
			} catch {
				// No command log to preserve.
			}
			throw error;
		} finally {
			await kernel.dispose();
			rmSync(scratch!, { recursive: true, force: true });
		}
	});

	test('the VS Code suite runs inside a test shell through the broker', async function (this: { skip(): void; timeout(ms: number): void }) {
		this.timeout(300_000);
		// This is the one deliberately expensive integration gate. It is opt-in so the normal suite
		// does not launch a second full VS Code suite; the `nested-e2e` task sets the switch.
		if (process.env.COMONAD_RUN_NESTED_E2E !== '1') {
			this.skip();
			return;
		}
		if (process.env.COMONAD_BROKER_SOCKET) {
			// The nested suite must not recursively launch another nested suite.
			this.skip();
			return;
		}
		if (sandboxKind() === 'none' || sandboxNested()) {
			this.skip();
			return;
		}
		const source = resolve(__dirname, '..', '..');
		const kernel = await createTestKernel();
		await kernel.ctx.plugin(shellTools);
		const platformName =
			process.platform === 'darwin'
				? process.arch === 'arm64'
					? 'darwin-arm64'
					: 'darwin'
				: process.platform === 'win32'
					? process.arch === 'arm64'
						? 'win32-arm64-archive'
						: 'win32-x64-archive'
					: process.arch === 'arm64'
						? 'linux-arm64'
						: 'linux-x64';
		const hostCode = [
			join(source, '.vscode-test', `vscode-${platformName}-1.148.0`, 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code'),
			join(source, '.vscode-test', `vscode-${platformName}-1.148.0`, 'code'),
			join(source, '.vscode-test', `vscode-${platformName}-1.148.0`, 'Code.exe'),
		].find((candidate) => existsSync(candidate));
		assert.ok(hostCode, 'the host VS Code install is available');
		const scratch = scratchDirectory(source, 'broker-e2e');
		assert.ok(scratch, 'the outer session gets a scratch tree');
		const copy = join(scratch!, 'repo');
		const installBefore = statSync(hostCode!).mtimeMs;
		try {
			cpSync(source, copy, {
				recursive: true,
				filter: (path) => {
					const rel = relative(source, path);
					if (!rel) {
						return true;
					}
					const top = rel.split(sep)[0];
					if (['.git', 'node_modules', '.vscode-test', '.comonad', '.codeartsdoer', 'pkgs'].includes(top)) {
						return false;
					}
					if (
						rel === 'docs/node_modules' ||
						rel.startsWith(`docs${sep}node_modules${sep}`) ||
						rel === 'docs/.vitepress/dist' ||
						rel.startsWith(`docs${sep}.vitepress${sep}dist${sep}`) ||
						rel === 'docs/.vitepress/cache' ||
						rel.startsWith(`docs${sep}.vitepress${sep}cache${sep}`)
					) {
						return false;
					}
					if (rel.endsWith('.vsix')) {
						return false;
					}
					return true;
				},
			});
			// A filter that walks a symlinked entry is not guaranteed to fire on every Node version;
			// remove whatever landed at the destination before linking the host's read-only deps.
			const linkedModules = join(copy, 'node_modules');
			rmSync(linkedModules, { recursive: true, force: true });
			symlinkSync(join(source, 'node_modules'), linkedModules, 'dir');
			const policy = { ...kernel.ctx.agent.policyFor(), workingDirectory: source };
			const signal = new AbortController().signal;
			const context = {
				sessionId: 'broker-e2e',
				rootSessionId: 'broker-e2e',
				batch: 0,
				authorization: issueAuthorization({
					sessionId: 'broker-e2e',
					batch: 0,
					callIds: ['e2e'],
				}),
				workspace: source,
				policy,
				signal,
				log: () => undefined,
				ask: async () => [],
				todos: () => [],
				tasks: kernel.ctx.tasks,
				scratchDirectory: scratch,
				broker: kernel.ctx.broker,
			} as unknown as ToolContext;
			const nestedLog = join(copy, 'nested-e2e.log');
			const result = await kernel.ctx.tools.invoke(
				{
					id: 'e2e',
					name: 'run_shell_test',
					arguments: JSON.stringify({
						command: `cd ${JSON.stringify(copy)} && unset COMONAD_RUN_NESTED_E2E && npm test > ${JSON.stringify(nestedLog)} 2>&1`,
						description: 'nested E2E',
						timeout: 120,
					}),
				},
				context,
			);
			const log = existsSync(nestedLog) ? readFileSync(nestedLog, 'utf8') : '';
			assert.strictEqual(result.isError, false, result.content);
			assert.match(result.content, /exit_code: 0/, `${result.content}\n--- nested log tail ---\n${log.slice(-12_000)}`);
			assert.strictEqual(statSync(hostCode!).mtimeMs, installBefore, 'the VS Code install stayed read-only');
			const logs = join(scratch!, 'ud', 'logs');
			assert.ok(existsSync(logs), 'the nested VS Code wrote its user-data logs');
			assert.ok(readdirSync(logs).length > 0, 'the nested VS Code log directory is not empty');
		} finally {
			await kernel.dispose();
			rmSync(scratch!, { recursive: true, force: true });
		}
	});

	test('the broker runs a scratch-write command under a real OS sandbox', async function (this: { skip(): void }) {
		if (sandboxKind() === 'none' || sandboxNested()) {
			this.skip();
			return;
		}
		const kernel = await createTestKernel();
		let scratch: string | undefined;
		try {
			scratch = scratchDirectory(kernel.host.workspace(), 'broker-run');
			assert.ok(scratch, 'the test host gets a scratch tree');
			const handle = await kernel.ctx.broker.open({
				sessionId: 'run',
				rootSessionId: 'run',
				workspace: kernel.host.workspace(),
				scratch,
				sandboxMode: 'workspace-write',
				write: 'scratch',
				network: false,
				denyReadPaths: [],
			});
			const result = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
				const client = connect(handle.socket);
				let buffer = '';
				let sent = false;
				client.setEncoding('utf8');
				client.on('connect', () => client.write(`${JSON.stringify({ type: 'auth', token: handle.token })}\n`));
				client.on('data', (chunk: string) => {
					buffer += chunk;
					for (;;) {
						const end = buffer.indexOf('\n');
						if (end < 0) {
							break;
						}
						const line = buffer.slice(0, end).trim();
						buffer = buffer.slice(end + 1);
						if (!line) {
							continue;
						}
						const message = JSON.parse(line) as Record<string, unknown>;
						if (message.type === 'ready' && !sent) {
							sent = true;
							client.write(
								`${JSON.stringify({
									type: 'exec',
									tool: 'run_shell_test',
									command: 'printf hi > "$COMONAD_SCRATCH/out.txt"',
									cwd: kernel.host.workspace(),
									workspace: kernel.host.workspace(),
									scratch,
									mode: 'workspace-write',
									timeoutMs: 10_000,
								})}\n`,
							);
						} else if (message.type === 'exit') {
							client.destroy();
							resolve({ code: Number(message.code), stderr: String(message.stderr ?? '') });
						} else if (message.type === 'error') {
							client.destroy();
							reject(new Error(`${String(message.code)}: ${String(message.message)}`));
						}
					}
				});
				client.on('error', reject);
			});
			assert.strictEqual(result.code, 0, `exit ${result.code}: ${result.stderr}`);
			assert.strictEqual(readFileSync(join(scratch, 'out.txt'), 'utf8'), 'hi');
		} finally {
			await kernel.dispose();
			if (scratch) {
				rmSync(scratch, { recursive: true, force: true });
			}
		}
	});

	test('the depth limit is enforced before a child is created', () => {
		const cap: BrokerCapability = {
			sessionId: 's',
			rootSessionId: 's',
			workspace: '/tmp',
			scratch: '/tmp',
			sandboxMode: 'workspace-write',
			writeRoots: ['/tmp'],
			writeScope: 'workspace',
			read: 'all',
			network: false,
			depth: MAX_BROKER_DEPTH,
			denyReadPaths: [],
			tools: new Set(['run_shell_readonly']),
		};
		const denied = checkBrokerRequest(cap, {
			type: 'exec',
			tool: 'run_shell_readonly',
			command: 'true',
			cwd: '/tmp',
			workspace: '/tmp',
			mode: 'read-only',
		});
		assert.strictEqual(denied.ok, false);
		if (!denied.ok) {
			assert.strictEqual(denied.code, 'BrokerDepthExceeded');
		}
	});
});
