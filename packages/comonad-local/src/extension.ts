// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import type { ProviderEntry } from '@comonad/model';
import { LocalKeys } from './model/keys';
import { LocalModelHost } from './model/local-host';
import { LocalModelSettings } from './model/settings';
import { showModelSettings } from './model-panel';
import { RpcServer } from './rpc-server';

let server: RpcServer | undefined;
let status: vscode.StatusBarItem | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = vscode.window.createOutputChannel('Comonad Local');
	context.subscriptions.push(output);
	const localSettings = new LocalModelSettings();
	await localSettings.load();
	const localKeys = new LocalKeys(context.secrets);
	const host = new LocalModelHost(localSettings, localKeys);
	server = new RpcServer({
		host,
		localVersion: String(context.extension?.packageJSON?.version ?? '0.0.0'),
	});
	context.subscriptions.push(
		vscode.commands.registerCommand('comonad.local.rpc', (request: unknown) => server!.handle(request)),
		vscode.commands.registerCommand('comonad.local.openModelSettings', () => {
			showModelSettings(context, localSettings, host);
		}),
		vscode.commands.registerCommand('comonad.local.showStatus', () => {
			const count = localSettings.entries().length;
			void vscode.window.showInformationMessage(
				`Comonad Local is active. ${count} local provider${count === 1 ? '' : 's'} configured.`,
			);
		}),
		vscode.commands.registerCommand('comonad.local.setModelKey', async () => {
			const entry = await pickProvider(localSettings);
			if (!entry) {
				return;
			}
			await host.promptKey(entry.base, entry.id, entry.id, async ({ label }) => {
				const answer = await vscode.window.showInputBox({
					title: `Comonad Local: API key for ${label}`,
					prompt: 'Stored in this machine’s VS Code SecretStorage.',
					password: true,
					ignoreFocusOut: true,
				});
				return answer;
			});
			void vscode.window.showInformationMessage(`Comonad Local: key updated for ${entry.id}.`);
		}),
		vscode.commands.registerCommand('comonad.local.forgetModelKey', async () => {
			const entry = await pickProvider(localSettings);
			if (!entry) {
				return;
			}
			await host.forgetKey(entry.base, entry.id);
			void vscode.window.showInformationMessage(`Comonad Local: key forgotten for ${entry.id}.`);
		}),
	);
	status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
	status.name = 'Comonad Local';
	status.text = '$(plug) Comonad Local';
	status.tooltip = 'Local model host for Comonad remote windows';
	status.command = 'comonad.local.showStatus';
	status.show();
	context.subscriptions.push(status);
	output.appendLine('comonad-local activated');
}

async function pickProvider(settings: LocalModelSettings): Promise<ProviderEntry | undefined> {
	const entries = settings.entries();
	if (!entries.length) {
		void vscode.window.showWarningMessage('Comonad Local: add a provider first.');
		return undefined;
	}
	const picked = await vscode.window.showQuickPick(
		entries.map((entry) => ({ label: entry.id, description: `${entry.base} · ${entry.model ?? ''}`, entry })),
		{ title: 'Comonad Local provider', ignoreFocusOut: true },
	);
	return picked?.entry;
}

export function deactivate(): void {
	server?.dispose();
	server = undefined;
	status?.dispose();
	status = undefined;
}
