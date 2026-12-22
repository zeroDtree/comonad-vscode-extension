// SPDX-License-Identifier: AGPL-3.0-only
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from '@vscode/test-cli';

/**
 * The E2E launcher. It never shares writable VS Code state with the host: user-data and extensions
 * live in the current scratch (or a short temp directory on a host run), and the install is only
 * ever read. When a broker endpoint is present the real executable is launched by the unsandboxed
 * extension host through `scripts/broker-vscode`, so a nested test shell gets a real sandbox.
 */

const VERSION = '1.148.0';
const packageDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(packageDir, '..', '..');
const shortBase = process.platform === 'darwin' ? '/private/tmp' : tmpdir();
const scratch = process.env.COMONAD_SCRATCH?.trim();
const runRoot = scratch || mkdtempSync(join(shortBase, 'comonad-test-'));
const userData = join(runRoot, 'ud');
const extensions = join(runRoot, 'ext');
mkdirSync(userData, { recursive: true, mode: 0o700 });
mkdirSync(extensions, { recursive: true, mode: 0o700 });

const home = mkdtempSync(join(runRoot, 'home-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));

const socketPath = join(userData, '1.14-main.sock');
if (Buffer.byteLength(socketPath, 'utf8') > 103) {
	throw new Error(
		[
			'UnixSocketPathTooLong: VS Code would not be able to create its instance socket.',
			`Path: ${socketPath}`,
			`Bytes: ${Buffer.byteLength(socketPath, 'utf8')}`,
			'Limit: 103',
			'Set COMONAD_SCRATCH to a shorter physical directory.',
		].join('\n'),
	);
}

function platformName() {
	if (process.platform === 'darwin') {
		return process.arch === 'arm64' ? 'darwin-arm64' : 'darwin';
	}
	if (process.platform === 'win32') {
		return process.arch === 'arm64' ? 'win32-arm64-archive' : 'win32-x64-archive';
	}
	return process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

function executableIn(root) {
	if (!root) {
		return undefined;
	}
	const candidates = [
		join(root, '.vscode-test', `vscode-${platformName()}-${VERSION}`, 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code'),
		join(root, '.vscode-test', `vscode-${platformName()}-${VERSION}`, 'code'),
		join(root, '.vscode-test', `vscode-${platformName()}-${VERSION}`, 'Code.exe'),
	];
	return candidates.find((candidate) => existsSync(candidate));
}

const realCode =
	process.env.COMONAD_VSCODE_EXECUTABLE?.trim() ||
	executableIn(process.env.COMONAD_WORKSPACE) ||
	executableIn(repo);

const broker = Boolean(process.env.COMONAD_BROKER_SOCKET?.trim() && process.env.COMONAD_BROKER_TOKEN?.trim());
const wrapper = join(repo, 'scripts', 'broker-vscode');
if (broker && realCode && existsSync(wrapper)) {
	chmodSync(wrapper, 0o755);
} else if (broker && !realCode) {
	throw new Error(
		[
			'VSCodeInstallationMissing: a brokered test shell has no VS Code executable to reuse.',
			`Expected version: ${VERSION}`,
			`Platform: ${platformName()}`,
			'Network: disabled in the test shell',
			'Set COMONAD_VSCODE_EXECUTABLE to the host install, or COMONAD_WORKSPACE to the host repository.',
		].join('\n'),
	);
}

const installation =
	broker && realCode
		? { useInstallation: { fromPath: wrapper } }
		: realCode
			? { useInstallation: { fromPath: realCode } }
			: { version: VERSION };

const env = { COMONAD_HOME: home };
if (broker && realCode) {
	env.COMONAD_VSCODE_EXECUTABLE = realCode;
}

export default defineConfig({
	files: 'out/test/**/*.test.js',
	// The suite runs inside a real VS Code extension host: mocha's 2s unit-test default is not a
	// budget anything here can meet on a shared runner. `slow` keeps a 1s+ test visible in the log.
	mocha: {
		timeout: 10_000,
		slow: 1_000,
	},
	env,
	...installation,
	launchArgs: [
		`--user-data-dir=${userData}`,
		`--extensions-dir=${extensions}`,
		'--disable-gpu',
		'--use-mock-keychain',
		'--disable-workspace-trust',
		'--skip-welcome',
		'--skip-release-notes',
		'--disable-telemetry',
	],
});
