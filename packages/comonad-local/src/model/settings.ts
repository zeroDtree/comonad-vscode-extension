// SPDX-License-Identifier: AGPL-3.0-only
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderEntry } from '@comonad/model';

export interface LocalSettingsData {
	providers: Record<string, ProviderEntry>;
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]*$/;

function sanitizeProvider(id: string, raw: unknown): ProviderEntry | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return undefined;
	}
	const value = raw as Record<string, unknown>;
	if (typeof value.base !== 'string' || !value.base.trim()) {
		return undefined;
	}
	const entry: ProviderEntry = {
		id,
		base: value.base.trim(),
	};
	if (typeof value.provider === 'string') {
		entry.provider = value.provider;
	}
	if (typeof value.model === 'string') {
		entry.model = value.model;
	}
	if (typeof value.protocol === 'string') {
		entry.protocol = value.protocol;
	}
	if (typeof value.keyEnv === 'string' || Array.isArray(value.keyEnv)) {
		entry.keyEnv = value.keyEnv as string | string[];
	} else if (value.keyEnv === null) {
		entry.keyEnv = null;
	}
	if (typeof value.keySource === 'string' && (value.keySource === 'keychain' || value.keySource === 'env')) {
		entry.keySource = value.keySource;
	}
	for (const field of ['chatPath', 'modelsPath'] as const) {
		if (typeof value[field] === 'string') {
			entry[field] = value[field] as string;
		}
	}
	for (const field of ['auth', 'headers', 'options', 'retry', 'models', 'modelRules', 'fallback'] as const) {
		if (value[field] !== undefined) {
			(entry as unknown as Record<string, unknown>)[field] = value[field];
		}
	}
	return entry;
}

export class LocalModelSettings {
	readonly path: string;
	private entriesValue: ProviderEntry[] = [];
	private rawValue: Record<string, ProviderEntry> = {};

	constructor(path = join(homedir(), '.comonad-local', 'settings.json')) {
		this.path = path;
	}

	async load(): Promise<void> {
		let raw: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				const providers = (parsed as { providers?: unknown }).providers;
				if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
					raw = providers as Record<string, unknown>;
				}
			}
		} catch {
			// A missing file means an empty local provider set.
		}
		const entries: ProviderEntry[] = [];
		const clean: Record<string, ProviderEntry> = {};
		for (const [rawId, value] of Object.entries(raw)) {
			const id = rawId.trim().toLowerCase();
			if (!PROVIDER_ID.test(id)) {
				continue;
			}
			const entry = sanitizeProvider(id, value);
			if (entry) {
				entries.push(entry);
				clean[id] = entry;
			}
		}
		this.entriesValue = entries;
		this.rawValue = clean;
	}

	entries(): ProviderEntry[] {
		return this.entriesValue;
	}

	raw(): Record<string, ProviderEntry> {
		return { ...this.rawValue };
	}

	async save(providers: Record<string, ProviderEntry>): Promise<void> {
		const clean: Record<string, ProviderEntry> = {};
		for (const [rawId, value] of Object.entries(providers)) {
			const id = rawId.trim().toLowerCase();
			const entry = sanitizeProvider(id, value);
			if (entry) {
				clean[id] = entry;
			}
		}
		await mkdir(dirname(this.path), { recursive: true });
		const temp = `${this.path}.${process.pid}.tmp`;
		await writeFile(temp, `${JSON.stringify({ providers: clean }, null, 2)}\n`, { mode: 0o600 });
		await rename(temp, this.path);
		await chmod(this.path, 0o600).catch(() => undefined);
		await this.load();
	}
}
