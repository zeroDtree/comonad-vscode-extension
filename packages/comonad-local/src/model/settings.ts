// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MODEL_DEFINITIONS, providerLabel } from '@comonad/model-host';
import type { AuthScheme, ProviderEntry } from '@comonad/model';

export interface LocalSettingsData {
	providers: Record<string, ProviderEntry>;
}

export interface LocalProviderDraft {
	id: string;
	provider?: string;
	wire?: string;
	base: string;
	model?: string;
	keyEnv?: string | string[] | null;
	keySource?: 'keychain' | 'env';
	chatPath?: string;
	modelsPath?: string;
	auth?: AuthScheme;
	headers?: Record<string, string>;
	options?: Record<string, unknown>;
	retry?: Record<string, unknown>;
	fallback?: string[];
	models?: Record<string, unknown>;
	modelRules?: { prefix?: string; skip?: string };
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]*$/;
const DEFINITIONS = new Map(MODEL_DEFINITIONS.map((definition) => [definition.id, definition]));
const WIRES = new Set(MODEL_DEFINITIONS.flatMap((definition) => Object.keys(definition.wires)));

export interface ProviderValidation {
	entry?: ProviderEntry;
	errors: string[];
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringMap(value: unknown): Record<string, string> | undefined {
	const source = object(value);
	if (!source) {
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const [key, row] of Object.entries(source)) {
		if (typeof row === 'string') {
			out[key] = row;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeProvider(id: string, raw: unknown): ProviderEntry | undefined {
	const value = object(raw);
	if (!value || typeof value.base !== 'string' || !value.base.trim()) {
		return undefined;
	}
	const entry: ProviderEntry = { id, base: value.base.trim() };
	if (typeof value.provider === 'string') {
		entry.provider = value.provider;
	}
	if (typeof value.wire === 'string') {
		entry.wire = value.wire;
	}
	if (typeof value.model === 'string') {
		entry.model = value.model;
	}
	if (typeof value.keyEnv === 'string' || Array.isArray(value.keyEnv)) {
		entry.keyEnv = value.keyEnv as string | string[];
	} else if (value.keyEnv === null) {
		entry.keyEnv = null;
	}
	if (value.keySource === 'keychain' || value.keySource === 'env') {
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
	/** A hash of the last loaded provider set; the watcher and a save collapse into one notify. */
	private revisionValue = '';

	constructor(path = join(homedir(), '.comonad-local', 'settings.json')) {
		this.path = path;
	}

	async load(): Promise<boolean> {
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
		const next = createHash('sha1').update(JSON.stringify(clean)).digest('hex').slice(0, 12);
		const changed = next !== this.revisionValue;
		this.revisionValue = next;
		return changed;
	}

	/** The content hash the remote side logs and uses to ignore a duplicate notification. */
	revision(): string {
		return this.revisionValue;
	}

	entries(): ProviderEntry[] {
		return this.entriesValue;
	}

	raw(): Record<string, ProviderEntry> {
		return { ...this.rawValue };
	}

	provider(id: string): ProviderEntry | undefined {
		return this.rawValue[id];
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
		await this.write(clean);
	}

	async saveOne(entry: ProviderEntry): Promise<void> {
		const validation = this.validate({ ...entry, id: entry.id });
		if (!validation.entry) {
			throw new Error(validation.errors.join('; '));
		}
		await this.write({ ...this.rawValue, [validation.entry.id]: validation.entry });
	}

	async delete(id: string): Promise<void> {
		const next = { ...this.rawValue };
		delete next[id];
		await this.write(next);
	}

	validate(raw: unknown): ProviderValidation {
		const value = object(raw);
		const errors: string[] = [];
		if (!value) {
			return { errors: ['provider must be an object'] };
		}
		const id = typeof value.id === 'string' ? value.id.trim().toLowerCase() : '';
		if (!PROVIDER_ID.test(id) || id.length > 64) {
			errors.push('id must be lowercase letters, digits, dot, underscore or dash (max 64)');
		}
		const base = typeof value.base === 'string' ? value.base.trim() : '';
		let url: URL | undefined;
		try {
			url = new URL(base);
			if (url.protocol !== 'http:' && url.protocol !== 'https:') {
				errors.push('base must be an http(s) URL');
			}
			if (url.username || url.password) {
				errors.push('base must not contain credentials');
			}
		} catch {
			errors.push('base must be a valid URL');
		}
		const definitionId = typeof value.provider === 'string' ? value.provider : id;
		const definition = DEFINITIONS.get(definitionId);
		if (!definition) {
			errors.push(`unknown provider definition "${definitionId}"`);
		}
		if (typeof value.wire === 'string' && value.wire && !WIRES.has(value.wire)) {
			errors.push(`unknown wire "${value.wire}"`);
		} else if (typeof value.wire === 'string' && value.wire && definition && !definition.wires[value.wire]) {
			errors.push(`provider "${definitionId}" declares no wire "${value.wire}"`);
		}
		let keyEnv: string | string[] | null | undefined;
		if (value.keyEnv === null || value.keyEnv === undefined) {
			keyEnv = value.keyEnv as null | undefined;
		} else if (typeof value.keyEnv === 'string') {
			keyEnv = value.keyEnv.trim() || null;
		} else if (Array.isArray(value.keyEnv) && value.keyEnv.every((name) => typeof name === 'string')) {
			const names = value.keyEnv.map((name) => name.trim()).filter(Boolean);
			keyEnv = names.length ? names : null;
		} else {
			errors.push('keyEnv must be a string, an array of strings, or null');
		}
		if (value.keySource !== undefined && value.keySource !== 'keychain' && value.keySource !== 'env') {
			errors.push('keySource must be keychain or env');
		}
		for (const field of ['chatPath', 'modelsPath', 'model'] as const) {
			if (value[field] !== undefined && typeof value[field] !== 'string') {
				errors.push(`${field} must be a string`);
			}
		}
		const headers = value.headers === undefined ? undefined : stringMap(value.headers);
		if (value.headers !== undefined && !headers) {
			errors.push('headers must be an object of string values');
		}
		const jsonFields = ['options', 'retry', 'models'] as const;
		for (const field of jsonFields) {
			if (value[field] !== undefined && !object(value[field])) {
				errors.push(`${field} must be an object`);
			}
		}
		const fallback = Array.isArray(value.fallback)
			? value.fallback.filter((item): item is string => typeof item === 'string').map((item) => item.replace(/^local\//, ''))
			: undefined;
		if (value.fallback !== undefined && !Array.isArray(value.fallback)) {
			errors.push('fallback must be an array of provider ids');
		}
		const modelRules = object(value.modelRules);
		if (value.modelRules !== undefined && !modelRules) {
			errors.push('modelRules must be an object');
		}
		if (modelRules?.skip !== undefined) {
			if (typeof modelRules.skip !== 'string') {
				errors.push('modelRules.skip must be a string');
			} else {
				try {
					new RegExp(modelRules.skip);
				} catch {
					errors.push('modelRules.skip is not a valid regular expression');
				}
			}
		}
		const auth = object(value.auth);
		if (value.auth !== undefined) {
			if (!auth || (auth.kind !== 'bearer' && auth.kind !== 'header' && auth.kind !== 'query')) {
				errors.push('auth must be a valid auth scheme');
			} else if ((auth.kind === 'header' || auth.kind === 'query') && typeof auth.name !== 'string') {
				errors.push('auth.name is required for header/query auth');
			}
		}
		if (errors.length) {
			return { errors };
		}
		const entry: ProviderEntry = {
			id,
			base,
			...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
			...(typeof value.wire === 'string' && value.wire ? { wire: value.wire } : {}),
			...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
			...(keyEnv !== undefined ? { keyEnv } : {}),
			...(value.keySource === 'keychain' || value.keySource === 'env' ? { keySource: value.keySource } : {}),
			...(typeof value.chatPath === 'string' && value.chatPath ? { chatPath: value.chatPath } : {}),
			...(typeof value.modelsPath === 'string' && value.modelsPath ? { modelsPath: value.modelsPath } : {}),
			...(headers ? { headers } : {}),
			...(object(value.options) ? { options: value.options as never } : {}),
			...(object(value.retry) ? { retry: value.retry as never } : {}),
			...(fallback?.length ? { fallback } : {}),
			...(object(value.models) ? { models: value.models as never } : {}),
			...(modelRules ? { modelRules: { ...(typeof modelRules.prefix === 'string' ? { prefix: modelRules.prefix } : {}), ...(typeof modelRules.skip === 'string' ? { skip: modelRules.skip } : {}) } } : {}),
			...(auth ? { auth: auth as never } : {}),
		};
		return { entry, errors: [] };
	}

	private async write(providers: Record<string, ProviderEntry>): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temp = `${this.path}.${process.pid}.tmp`;
		await writeFile(temp, `${JSON.stringify({ providers }, null, 2)}\n`, { mode: 0o600 });
		await rename(temp, this.path);
		await chmod(this.path, 0o600).catch(() => undefined);
		await this.load();
	}
}

export function providerPreset(id: string): { definitionId: string; label: string } {
	const definition = DEFINITIONS.get(id);
	return { definitionId: definition?.id ?? id, label: providerLabel(definition?.id ?? id) };
}
