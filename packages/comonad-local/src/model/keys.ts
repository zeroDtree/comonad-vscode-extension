// SPDX-License-Identifier: AGPL-3.0-only
import { providerSecretKey } from '@comonad/model';

export interface SecretStorageLike {
	get(key: string): PromiseLike<string | undefined>;
	store(key: string, value: string): PromiseLike<void>;
	delete(key: string): PromiseLike<void>;
}

export interface LocalKeyStatus {
	stored: boolean;
	source: 'stored' | 'env' | 'none';
	envName?: string;
	preferred: 'keychain' | 'env';
}

export type LocalKeyPrompt = (input: { providerId: string; label: string }) => Promise<string | undefined>;

/** Local provider credentials. Nothing here is exposed through RPC. */
export class LocalKeys {
	constructor(
		private readonly secrets: SecretStorageLike,
		private readonly env: (name: string) => string | undefined = (name) => process.env[name],
	) {}

	private envValue(names: readonly string[]): { value?: string; name?: string } {
		for (const name of names) {
			const value = this.env(name)?.trim();
			if (value) {
				return { value, name };
			}
		}
		return {};
	}

	async status(base: string, keyEnv: readonly string[], preferred: 'keychain' | 'env'): Promise<LocalKeyStatus> {
		const stored = Boolean(await this.secrets.get(providerSecretKey(base)));
		const env = this.envValue(keyEnv);
		const fromEnv = Boolean(env.value);
		const useEnv = preferred === 'env';
		return {
			stored,
			source: useEnv ? (fromEnv ? 'env' : stored ? 'stored' : 'none') : stored ? 'stored' : fromEnv ? 'env' : 'none',
			...(env.name ? { envName: env.name } : {}),
			preferred,
		};
	}

	async resolve(base: string, keyEnv: readonly string[], preferred: 'keychain' | 'env'): Promise<string | undefined> {
		const stored = await this.secrets.get(providerSecretKey(base));
		const env = this.envValue(keyEnv);
		if (preferred === 'env') {
			return env.value ?? stored ?? undefined;
		}
		return stored ?? env.value ?? undefined;
	}

	async promptStore(input: {
		base: string;
		providerId: string;
		label: string;
		keyEnv: readonly string[];
		preferred: 'keychain' | 'env';
	}, prompt: LocalKeyPrompt): Promise<LocalKeyStatus> {
		const value = await prompt({ providerId: input.providerId, label: input.label });
		if (value === undefined) {
			return this.status(input.base, input.keyEnv, input.preferred);
		}
		const id = providerSecretKey(input.base);
		if (value) {
			await this.secrets.store(id, value);
		} else {
			await this.secrets.delete(id);
		}
		return this.status(input.base, input.keyEnv, input.preferred);
	}

	async forget(base: string, keyEnv: readonly string[], preferred: 'keychain' | 'env'): Promise<LocalKeyStatus> {
		await this.secrets.delete(providerSecretKey(base));
		return this.status(base, keyEnv, preferred);
	}
}
