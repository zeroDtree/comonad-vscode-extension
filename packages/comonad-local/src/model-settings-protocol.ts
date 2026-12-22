// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Local model-settings webview messages shared by the UI host and the guest script.
 */

export type ModelSettingsGuestMessage =
	| { type: 'ready' }
	| { type: 'reload' }
	| { type: 'select'; id?: string }
	| { type: 'add'; definitionId?: string }
	| { type: 'save'; draft?: unknown }
	| { type: 'delete'; id?: string }
	| { type: 'probe'; draft?: unknown }
	| { type: 'setKey'; draft?: unknown }
	| { type: 'forgetKey'; draft?: unknown };

export type ModelSettingsHostMessage = {
	type: string;
	[key: string]: any;
};

export function isModelSettingsGuestMessage(value: unknown): value is ModelSettingsGuestMessage {
	return Boolean(value) && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}
