// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The model catalog: live endpoint listings shaped by data rules (prefix stripping,
 * skip lists) and merged with shipped facts, cached briefly so a menu opens instantly
 * and a key change or TTL refreshes it. "Providers disagree on the shape" is handled
 * here, once, not in every vendor.
 */
import { mergeFacts } from '../config/facts';
import type { ResolvedProvider } from '../config/schema';
import type { ModelInfo } from '../types';

/** Canonicalizes the ids an endpoint lists: drop the skip-list, strip the display prefix. */
export function shapeModelIds(ids: readonly string[], rules: { prefix: string; skip?: RegExp }): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const id of ids) {
		if (rules.skip?.test(id)) {
			continue;
		}
		const shaped = rules.prefix && id.startsWith(rules.prefix) ? id.slice(rules.prefix.length) : id;
		if (shaped && !seen.has(shaped)) {
			seen.add(shaped);
			out.push(shaped);
		}
	}
	// Endpoint order preserved: the menu lists what the provider reports, in its own order.
	return out;
}

/** The same shaping for listings that carry a display label; the first label for an id wins. */
function shapeModels(models: readonly ModelInfo[], rules: { prefix: string; skip?: RegExp }): ModelInfo[] {
	const out: ModelInfo[] = [];
	const seen = new Set<string>();
	for (const model of models) {
		if (rules.skip?.test(model.id)) {
			continue;
		}
		const id = rules.prefix && model.id.startsWith(rules.prefix) ? model.id.slice(rules.prefix.length) : model.id;
		if (!id || seen.has(id)) {
			continue;
		}
		seen.add(id);
		const label = model.label?.trim();
		out.push(label ? { ...model, id, label } : { ...model, id });
	}
	return out;
}

interface CatalogEntry {
	models: ModelInfo[];
	at: number;
	keyFingerprint: string;
}

/** A short non-cryptographic fingerprint, so a key change misses the cache without a hook. */
function fingerprint(key: string | undefined): string {
	if (!key) {
		return 'none';
	}
	let hash = 5381;
	for (let index = 0; index < key.length; index++) {
		hash = ((hash << 5) + hash + key.charCodeAt(index)) | 0;
	}
	return `${key.length}:${(hash >>> 0).toString(36)}`;
}

export class ModelCatalog {
	private readonly cache = new Map<string, CatalogEntry>();

	constructor(private readonly ttlMs: number = 10 * 60_000) {}

	/** The shaped, fact-merged models an instance offers, live-fetched at most once per TTL. */
	async list(
		providerId: string,
		wire: ResolvedProvider,
		fetchModels: () => Promise<ModelInfo[]>,
		now: () => number = Date.now,
	): Promise<ModelInfo[]> {
		const keyFingerprint = fingerprint(wire.key);
		const cached = this.cache.get(providerId);
		if (cached && cached.keyFingerprint === keyFingerprint && now() - cached.at < this.ttlMs) {
			return cached.models;
		}
		const listed = shapeModels(await fetchModels(), wire.modelRules);
		const models = listed.map((entry) => {
			// The endpoint's own row wins over the shipped table, field by field: a vendor's facts
			// fill the gaps the listing leaves, they do not overwrite what it measured.
			const merged = mergeFacts(entry.id, wire.models.get(entry.id), entry, wire.overrides[entry.id]) ?? entry;
			// A listing without a display name still displays something: its id.
			return merged.label ? merged : { ...merged, label: merged.id };
		});
		this.cache.set(providerId, { models, at: now(), keyFingerprint });
		return models;
	}

	invalidate(providerId?: string): void {
		if (providerId === undefined) {
			this.cache.clear();
		} else {
			this.cache.delete(providerId);
		}
	}

	/** The last listing without a fetch: a synchronous preview for menus and estimates. */
	peek(providerId: string): ModelInfo[] | undefined {
		return this.cache.get(providerId)?.models;
	}
}
