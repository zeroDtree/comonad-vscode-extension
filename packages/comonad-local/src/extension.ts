// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import { CredentialStore } from './credential-store';
import { EndpointPolicy } from './endpoint-policy';
import { HttpHost } from './http-host';
import { RpcServer } from './rpc-server';

let server: RpcServer | undefined;
let status: vscode.StatusBarItem | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const output = vscode.window.createOutputChannel('Comonad Local');
	context.subscriptions.push(output);
	const credentials = new CredentialStore(context.secrets);
	const endpoints = new EndpointPolicy(
		vscode.Uri.joinPath(context.globalStorageUri, 'endpoints.json').fsPath,
		async (origin, label) => {
			const answer = await vscode.window.showWarningMessage(
				`Remote Comonad wants to connect to ${origin}${label ? ` for ${label}` : ''}. Allow this local endpoint?`,
				{ modal: true },
				'Allow',
				'Deny',
			);
			if (answer !== 'Allow') {
				output.appendLine(`endpoint denied: ${origin}`);
				return false;
			}
			output.appendLine(`endpoint allowed: ${origin}`);
			return true;
		},
	);
	await endpoints.load();
	const http = new HttpHost(credentials);
	server = new RpcServer({
		credentials,
		http,
		endpoints,
		localVersion: String(context.extension?.packageJSON?.version ?? '0.1.0'),
		promptSecret: async ({ providerId, label }) => {
			const answer = await vscode.window.showInputBox({
				title: `Comonad Local: API key for ${label || providerId}`,
				prompt: 'Stored in this machine’s VS Code SecretStorage; it is never sent to the remote workspace.',
				password: true,
				ignoreFocusOut: true,
			});
			if (answer === undefined) {
				return undefined;
			}
			output.appendLine(`credential ${answer ? 'stored' : 'cleared'}: ${providerId}`);
			return answer;
		},
	});

	status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
	status.name = 'Comonad Local';
	status.text = '$(plug) Comonad Local';
	status.tooltip = 'Local model host for Comonad remote windows';
	status.command = 'comonad.local.showStatus';
	status.show();
	context.subscriptions.push(status);

	context.subscriptions.push(
		vscode.commands.registerCommand('comonad.local.rpc', (request: unknown) => server!.handle(request)),
		vscode.commands.registerCommand('comonad.local.showStatus', () => {
			void vscode.window.showInformationMessage('Comonad Local is active. Remote Comonad windows can request model traffic through this machine.');
		}),
		vscode.commands.registerCommand('comonad.local.resetEndpoints', async () => {
			await endpoints.reset();
			void vscode.window.showInformationMessage('Comonad Local endpoint permissions cleared.');
		}),
	);
	output.appendLine('comonad-local activated');
}

export function deactivate(): void {
	server?.dispose();
	server = undefined;
	status?.dispose();
	status = undefined;
}
