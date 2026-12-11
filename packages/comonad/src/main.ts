// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import { Context, type Fiber } from 'cordis';
import * as comonad from './app';
import { warmLoginPath } from './lib/sandbox';
import type { Plugins } from './services/plugins';

/** Extension entry: build the Cordis application and dispose it on deactivate. */

let app: (Fiber & PromiseLike<Fiber>) | undefined;

export async function activate(extension: vscode.ExtensionContext): Promise<void> {
	const ctx = new Context();
	app = ctx.plugin(comonad, { extension });
	await app;
	// The extension host's PATH is not the login shell's (Remote-SSH, a window manager), and the
	// user's commands expect the latter. Resolving it is slow enough to start in the background.
	if (extension.extensionMode !== vscode.ExtensionMode.Test) {
		void warmLoginPath();
	}
	ctx.log.message('comonad activated');
	// A bundled default installed on this start is a one-time, non-modal notice: the Plugins tab is
	// where it is turned off, and asking again on every start would be the wrong kind of reminder.
	const plugins = ctx.get('plugins') as Plugins | undefined;
	const installed = plugins?.takeInstalledDefaults() ?? [];
	if (installed.length && extension.extensionMode !== vscode.ExtensionMode.Test) {
		const labels = installed.map((id) => plugins?.bundled().find((source) => source.id === id)?.label ?? id);
		const many = labels.length > 1;
		void vscode.window
			.showInformationMessage(
				`Comonad enabled the bundled ${labels.map((label) => `"${label}"`).join(', ')} plugin${many ? 's' : ''}. Disable or uninstall ${many ? 'them' : 'it'} in Settings → Plugins.`,
				'Open Settings',
			)
			.then((pick) => {
				if (pick) {
					void vscode.commands.executeCommand('comonad.openSettings');
				}
			});
	}
}

export async function deactivate(): Promise<void> {
	await app?.dispose();
	app = undefined;
}
