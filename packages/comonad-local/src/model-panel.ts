// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { MODEL_DEFINITIONS, MODEL_PROTOCOLS, providerLabel } from '@comonad/model-host';
import type { ProviderEntry } from '@comonad/model';
import type { LocalModelHost } from './model/local-host';
import type { LocalKeyStatus } from './model/keys';
import type { LocalModelSettings } from './model/settings';
import { notifyRemoteCatalogChanged } from './notify';
import { isModelSettingsGuestMessage, type ModelSettingsGuestMessage } from './model-settings-protocol';

interface ProviderRow {
	id: string;
	definitionId: string;
	providerLabel: string;
	base: string;
	model: string;
	key: string;
	keySource: string;
	error?: string;
}

const DEFINITIONS = MODEL_DEFINITIONS.map((definition) => ({
	id: definition.id,
	label: providerLabel(definition.id),
	base: definition.baseURL ?? '',
	wire: definition.defaultWire,
	wires: Object.keys(definition.wires),
	models: definition.modelCatalog?.map((model) => model.id) ?? [],
}));
const WIRES = [...new Set(MODEL_DEFINITIONS.flatMap((definition) => Object.keys(definition.wires)))];

/**
 * Local Provider Manager. The webview owns the form; this host owns the file,
 * SecretStorage, probe and the catalog refresh.
 */
export function showModelSettings(context: vscode.ExtensionContext, settings: LocalModelSettings, host: LocalModelHost): void {
	const panel = vscode.window.createWebviewPanel(
		'comonad.local.models',
		'Comonad Local: Model Settings',
		vscode.ViewColumn.One,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'resources')],
		},
	);
	context.subscriptions.push(panel);
	const nonce = randomBytes(16).toString('base64');
	const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'resources', 'model-settings.js'));
	const style = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'resources', 'model-settings.css'));
	const html = readFileSync(join(context.extensionUri.fsPath, 'resources', 'model-settings.html'), 'utf8')
		.replaceAll('{{nonce}}', nonce)
		.replaceAll('{{styleCsp}}', panel.webview.cspSource)
		.replaceAll('{{scriptCsp}}', panel.webview.cspSource)
		.replaceAll('{{script}}', String(script))
		.replaceAll('{{style}}', String(style));
	panel.webview.html = html;
	let selected: string | undefined;

	const postState = async (): Promise<void> => {
		const rows = await Promise.all(settings.entries().map(async (entry): Promise<ProviderRow> => {
			const key = await host.keyStatusFor(entry.base, entry.id).catch((): LocalKeyStatus | undefined => undefined);
			return {
				id: entry.id,
				definitionId: entry.provider ?? entry.id,
				providerLabel: providerLabel(entry.provider ?? entry.id),
				base: entry.base,
				model: entry.model ?? '',
				key: key?.source === 'stored' ? 'keychain' : key?.source === 'env' ? `env ${key.envName ?? ''}`.trim() : 'missing',
				keySource: key?.source ?? 'none',
				...(key?.source === 'none' ? { error: 'No API key configured' } : {}),
			};
		}));
		void panel.webview.postMessage({ type: 'state', providers: rows, selectedId: selected });
	};

	const postDraft = async (entry: ProviderEntry | undefined, errors: string[] = []): Promise<void> => {
		const key = entry ? await host.keyStatusFor(entry.base, entry.id).catch((): LocalKeyStatus | undefined => undefined) : undefined;
		void panel.webview.postMessage({
			type: 'draft',
			entry: entry ?? null,
			isNew: !entry?.id || selected !== entry.id,
			definitions: DEFINITIONS,
			wires: WIRES,
			key,
			errors,
		});
	};

	const notifyChanged = (): void => {
		notifyRemoteCatalogChanged(settings.revision());
	};

	panel.webview.onDidReceiveMessage(async (raw: unknown) => {
		if (!isModelSettingsGuestMessage(raw)) {
			return;
		}
		const message: ModelSettingsGuestMessage = raw;
		try {
			switch (message.type) {
				case 'ready':
					await postState();
					break;
				case 'reload':
					if (await settings.load()) {
						notifyChanged();
					}
					await postState();
					if (selected) {
						await postDraft(settings.provider(selected));
					}
					break;
				case 'select': {
					const id = String(message.id ?? '');
					selected = id;
					await postDraft(settings.provider(id));
					break;
				}
				case 'add': {
					const definitionId = typeof message.definitionId === 'string' ? message.definitionId : 'custom';
					const definition = DEFINITIONS.find((row) => row.id === definitionId) ?? DEFINITIONS.find((row) => row.id === 'custom');
					selected = undefined;
					await postDraft({
						id: definition?.id ?? 'custom',
						...(definition ? { provider: definition.id, wire: definition.wire, base: definition.base, model: definition.models[0] ?? '' } : { base: '' }),
					});
					break;
				}
				case 'save': {
					const validation = settings.validate(message.draft);
					if (!validation.entry) {
						await postDraft(message.draft as ProviderEntry, validation.errors);
						return;
					}
					if (selected !== validation.entry.id && settings.provider(validation.entry.id)) {
						await postDraft(message.draft as ProviderEntry, [`provider id "${validation.entry.id}" already exists`]);
						return;
					}
					await settings.saveOne(validation.entry);
					selected = validation.entry.id;
					await host.catalog({ refresh: true }).catch(() => undefined);
					notifyChanged();
					await postState();
					await postDraft(validation.entry);
					break;
				}
				case 'delete': {
					const id = String(message.id ?? '');
					await settings.delete(id);
					if (selected === id) {
						selected = undefined;
					}
					await host.catalog({ refresh: true }).catch(() => undefined);
					notifyChanged();
					await postState();
					await postDraft(undefined);
					break;
				}
				case 'probe': {
					const validation = settings.validate(message.draft);
					const entry = validation.entry ?? (message.draft as ProviderEntry);
					if (!entry?.base) {
						void panel.webview.postMessage({ type: 'probe', models: [], error: validation.errors.join('; ') || 'base URL is required' });
						return;
					}
					const result = await host.probeEntry(entry);
					void panel.webview.postMessage({ type: 'probe', models: result.ids, error: result.error });
					break;
				}
				case 'setKey': {
					const entry = message.draft as ProviderEntry | undefined;
					if (!entry?.base) {
						return;
					}
					await host.promptKey(entry.base, entry.id || 'custom', entry.id || 'custom', async ({ label }) => {
						const value = await vscode.window.showInputBox({
							title: `Comonad Local: API key for ${label}`,
							prompt: 'Stored in this machine’s VS Code SecretStorage.',
							password: true,
							ignoreFocusOut: true,
						});
						return value;
					});
					// needsKey is part of the catalog the remote renders, not just this form.
					notifyChanged();
					await postDraft(entry);
					await postState();
					break;
				}
				case 'forgetKey': {
					const entry = message.draft as ProviderEntry | undefined;
					if (entry?.base) {
						await host.forgetKey(entry.base, entry.id || 'custom');
						notifyChanged();
						await postDraft(entry);
						await postState();
					}
					break;
				}
			}
		} catch (error) {
			void panel.webview.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
		}
	});
	void postState();
}
