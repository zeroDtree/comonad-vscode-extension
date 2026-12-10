// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import type { LocalModelHost } from './model/local-host';
import type { LocalModelSettings } from './model/settings';

/**
 * A deliberately small local provider manager. The JSON editor is the source
 * of truth; the panel adds a save boundary and a catalog refresh, not a second
 * settings model.
 */
export function showModelSettings(context: vscode.ExtensionContext, settings: LocalModelSettings, host: LocalModelHost): void {
	const panel = vscode.window.createWebviewPanel(
		'comonad.local.models',
		'Comonad Local: Model Settings',
		vscode.ViewColumn.One,
		{ enableScripts: true, retainContextWhenHidden: true },
	);
	context.subscriptions.push(panel);
	const render = (): void => {
		const json = JSON.stringify({ providers: settings.raw() }, null, 2);
		panel.webview.html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
	body { font: var(--vscode-font-size) var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; }
	textarea { width: 100%; min-height: 60vh; box-sizing: border-box; font: var(--vscode-editor-font-size) var(--vscode-editor-font-family); background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 10px; }
	button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 6px 12px; margin-right: 8px; cursor: pointer; }
	p { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
	<h1>Comonad Local: Model Settings</h1>
	<p>Providers live only on this machine. API keys stay in VS Code SecretStorage and are managed by Comonad Local.</p>
	<textarea id="json" spellcheck="false">${escapeHtml(json)}</textarea>
	<p><button id="save">Save providers</button><button id="reload">Reload</button></p>
	<script>
		const vscode = acquireVsCodeApi();
		document.getElementById('save').onclick = () => vscode.postMessage({ type: 'save', text: document.getElementById('json').value });
		document.getElementById('reload').onclick = () => vscode.postMessage({ type: 'reload' });
	</script>
</body>
</html>`;
	};
	panel.webview.onDidReceiveMessage(async (message: { type?: string; text?: string }) => {
		if (message.type === 'reload') {
			await settings.load();
			render();
			return;
		}
		if (message.type !== 'save' || typeof message.text !== 'string') {
			return;
		}
		try {
			const parsed = JSON.parse(message.text) as { providers?: Record<string, unknown> };
			if (!parsed || typeof parsed !== 'object' || !parsed.providers || typeof parsed.providers !== 'object') {
				throw new Error('expected { "providers": { ... } }');
			}
			await settings.save(parsed.providers as never);
			await host.catalog({ refresh: true });
			void vscode.window.showInformationMessage('Comonad Local providers saved.');
			void vscode.commands.executeCommand('comonad.remote.modelCatalogChanged').then(undefined, () => undefined);
			render();
		} catch (error) {
			void vscode.window.showErrorMessage(`Comonad Local settings: ${error instanceof Error ? error.message : String(error)}`);
		}
	});
	render();
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
