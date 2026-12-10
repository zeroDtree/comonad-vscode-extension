// SPDX-License-Identifier: AGPL-3.0-only
import { providerSecretKey, workspaceProviderSecretKey } from '@comonad/model';
import type { Host } from './host';
import type { LocalBridge } from './local-bridge';

/** The credential half of a provider status row. */
export interface ProviderKeyInfo {
	source: 'stored' | 'env' | 'none';
	envName?: string;
	stored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	env: boolean;
	preferred: 'keychain' | 'env';
	error?: string;
}

export interface CredentialOptions {
	providerId: string;
	keyEnv: string[];
	preferred: 'keychain' | 'env';
}

/**
 * Credential reads/writes for a remote workspace. Status is presence-only; the
 * actual key never leaves the local extension. Direct mode keeps using Host.
 */
export class CredentialService {
	constructor(
		private readonly host: Host,
		private readonly bridge: LocalBridge,
	) {}

	private workspace(): string {
		return this.host.workspace();
	}

	private scopeParams(base: string, scope: 'user' | 'workspace', options: CredentialOptions): {
		base: string;
		scope: 'user' | 'workspace';
		workspace?: string;
		providerId: string;
		keyEnv: string[];
		preferred: 'keychain' | 'env';
	} {
		return {
			base,
			scope,
			...(scope === 'workspace' ? { workspace: this.workspace() } : {}),
			providerId: options.providerId,
			keyEnv: options.keyEnv,
			preferred: options.preferred,
		};
	}

	async status(base: string, scope: 'user' | 'workspace', options: CredentialOptions): Promise<ProviderKeyInfo> {
		if (this.bridge.active) {
			const result = await this.bridge.credentialStatus(this.scopeParams(base, scope, options));
			return {
				source: result.source,
				...(result.envName ? { envName: result.envName } : {}),
				stored: result.stored,
				storedScope: result.storedScope,
				env: result.env,
				preferred: options.preferred,
			};
		}
		const user = await this.host.secret(providerSecretKey(base));
		const workspace = scope === 'workspace' ? await this.host.secret(workspaceProviderSecretKey(this.workspace(), base)) : '';
		const stored = Boolean(workspace || user);
		const envName = options.keyEnv.find((name) => Boolean(this.host.env(name)?.trim()));
		const env = Boolean(envName);
		const preferEnv = options.preferred === 'env';
		const source: ProviderKeyInfo['source'] = preferEnv ? (env ? 'env' : stored ? 'stored' : 'none') : stored ? 'stored' : env ? 'env' : 'none';
		return {
			source,
			...(envName ? { envName } : {}),
			stored,
			storedScope: workspace ? 'workspace' : user ? 'user' : 'none',
			env,
			preferred: options.preferred,
		};
	}

	async promptStore(base: string, scope: 'user' | 'workspace', options: CredentialOptions): Promise<ProviderKeyInfo> {
		if (!this.bridge.active) {
			return this.status(base, scope, options);
		}
		const result = await this.bridge.promptStore({
			base,
			scope,
			...(scope === 'workspace' ? { workspace: this.workspace() } : {}),
			providerId: options.providerId,
			label: options.providerId,
		});
		return {
			source: result.source,
			...(result.envName ? { envName: result.envName } : {}),
			stored: result.stored,
			storedScope: result.storedScope,
			env: result.env,
			preferred: options.preferred,
		};
	}

	async forget(base: string, scope: 'user' | 'workspace', options: CredentialOptions): Promise<ProviderKeyInfo> {
		if (this.bridge.active) {
			const result = await this.bridge.forget({
				base,
				scope,
				...(scope === 'workspace' ? { workspace: this.workspace() } : {}),
				providerId: options.providerId,
			});
			return {
				source: result.source,
				...(result.envName ? { envName: result.envName } : {}),
				stored: result.stored,
				storedScope: result.storedScope,
				env: result.env,
				preferred: options.preferred,
			};
		}
		await this.host.deleteSecret(scope === 'workspace' && this.workspace() ? workspaceProviderSecretKey(this.workspace(), base) : providerSecretKey(base));
		return this.status(base, scope, options);
	}
}
