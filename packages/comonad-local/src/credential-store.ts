// SPDX-License-Identifier: AGPL-3.0-only
import { providerSecretKey, workspaceProviderSecretKey } from '@comonad/model';
import type { CredentialForgetParams, CredentialPromptParams, CredentialStatusParams, CredentialStatusResult } from '@comonad/protocol';

/** The subset of vscode.SecretStorage this host uses; fakeable in tests. */
export interface SecretStorageLike {
	get(key: string): PromiseLike<string | undefined>;
	store(key: string, value: string): PromiseLike<void>;
	delete(key: string): PromiseLike<void>;
}

export type SecretPrompt = (options: { providerId: string; label: string; password: true }) => Promise<string | undefined>;

export interface ResolvedCredential {
	key?: string;
	source: 'stored' | 'env' | 'none';
}

/**
 * The local credential boundary. Secrets live only in this extension's
 * SecretStorage; status methods deliberately return booleans and source labels,
 * never the secret itself.
 */
export class CredentialStore {
	constructor(
		private readonly secrets: SecretStorageLike,
		private readonly env: (name: string) => string | undefined = (name) => process.env[name],
	) {}

	private workspaceKey(params: { base: string; workspace?: string }): string {
		return params.workspace ? workspaceProviderSecretKey(params.workspace, params.base) : '';
	}

	private async storedFor(params: { base: string; scope: 'user' | 'workspace'; workspace?: string }): Promise<{ value?: string; scope: 'user' | 'workspace' | 'none' }> {
		if (!params.base) {
			return { scope: 'none' };
		}
		if (params.scope === 'workspace' && params.workspace) {
			const value = await this.secrets.get(this.workspaceKey(params));
			if (value) {
				return { value, scope: 'workspace' };
			}
		}
		const value = await this.secrets.get(providerSecretKey(params.base));
		return value ? { value, scope: 'user' } : { scope: 'none' };
	}

	private envValue(names: readonly string[]): { value?: string; name?: string } {
		for (const name of names) {
			const value = this.env(name)?.trim();
			if (value) {
				return { value, name };
			}
		}
		return {};
	}

	async status(params: CredentialStatusParams): Promise<CredentialStatusResult> {
		const stored = await this.storedFor(params);
		const fromEnv = this.envValue(params.keyEnv);
		const storedAvailable = Boolean(stored.value);
		const envAvailable = Boolean(fromEnv.value);
		const preferEnv = params.preferred === 'env';
		let source: CredentialStatusResult['source'] = 'none';
		if (preferEnv ? envAvailable : storedAvailable) {
			source = 'env';
		} else if (preferEnv ? storedAvailable : envAvailable) {
			source = 'stored';
		}
		return {
			stored: storedAvailable,
			storedScope: stored.scope,
			env: envAvailable,
			...(fromEnv.name ? { envName: fromEnv.name } : {}),
			source,
		};
	}

	/** Resolve a real secret for a local HTTP request. Only this method returns secret material. */
	async resolve(params: CredentialStatusParams): Promise<ResolvedCredential> {
		const stored = await this.storedFor(params);
		const fromEnv = this.envValue(params.keyEnv);
		const preferEnv = params.preferred === 'env';
		if (preferEnv && fromEnv.value) {
			return { key: fromEnv.value, source: 'env' };
		}
		if (stored.value) {
			return { key: stored.value, source: 'stored' };
		}
		return fromEnv.value ? { key: fromEnv.value, source: 'env' } : { source: 'none' };
	}

	async promptStore(params: CredentialPromptParams, prompt: SecretPrompt): Promise<CredentialStatusResult> {
		const value = await prompt({
			providerId: params.providerId,
			label: params.label || params.providerId,
			password: true,
		});
		if (value === undefined) {
			return this.status({
				base: params.base,
				scope: params.scope,
				workspace: params.workspace,
				providerId: params.providerId,
				keyEnv: [],
				preferred: 'keychain',
			});
		}
		const key = params.scope === 'workspace' && params.workspace
			? this.workspaceKey(params)
			: providerSecretKey(params.base);
		if (value) {
			await this.secrets.store(key, value);
		} else {
			await this.secrets.delete(key);
		}
		return this.status({
			base: params.base,
			scope: params.scope,
			workspace: params.workspace,
			providerId: params.providerId,
			keyEnv: [],
			preferred: 'keychain',
		});
	}

	async forget(params: CredentialForgetParams): Promise<CredentialStatusResult> {
		const key = params.scope === 'workspace' && params.workspace
			? this.workspaceKey(params)
			: providerSecretKey(params.base);
		await this.secrets.delete(key);
		return this.status({ ...params, keyEnv: [], preferred: 'keychain' });
	}
}
