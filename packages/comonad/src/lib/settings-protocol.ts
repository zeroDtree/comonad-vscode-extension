// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Settings webview message vocabulary shared by the extension host and the guest script.
 */

export type SettingsGuestMessage =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'listDirs'; path?: string }
	| { type: 'selectScope'; scope?: string }
	| { type: 'resetSession' }
	| { type: 'close' }
	| { type: 'saveAgent'; config?: Record<string, unknown>; scope?: string }
	| { type: 'cleanScratch' }
	| { type: 'saveSubagents'; subagents?: unknown; scope?: string }
	| { type: 'openLocalModels' }
	| { type: 'reconnectLocal' }
	| { type: 'configureModel'; scope?: string }
	| { type: 'saveProvider'; entry?: unknown; scope?: string }
	| { type: 'setProviderKey'; id?: string; scope?: string }
	| { type: 'deleteProvider'; id?: string; scope?: string }
	| { type: 'saveProviders'; json?: string; scope?: string }
	| { type: 'saveRoutes'; routes?: unknown; scope?: string }
	| { type: 'probeProviders' }
	| { type: 'forgetKey'; id?: string; scope?: string }
	| { type: 'disableProvider'; id?: string; scope?: string }
	| { type: 'resetProvider'; id?: string; scope?: string }
	| { type: 'setKeySource'; id?: string; source?: string; scope?: string }
	| { type: 'editKeyEnv'; id?: string; scope?: string }
	| { type: 'saveMcp'; json?: string; scope?: string }
	| { type: 'reloadMcp' }
	| { type: 'plugins'; action?: string; id?: string; disabled?: boolean }
	| { type: 'pluginTree'; id?: string }
	| { type: 'prompts' }
	| { type: 'inspectPrompts' }
	| { type: 'savePrompts'; prompts?: unknown; scope?: string }
	| { type: 'saveTools'; toolPrompts?: unknown; scope?: string }
	| { type: 'openConfig'; scope?: string };

export type SettingsHostMessage = {
	type: string;
	[key: string]: any;
};

export function isSettingsGuestMessage(value: unknown): value is SettingsGuestMessage {
	return Boolean(value) && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}
