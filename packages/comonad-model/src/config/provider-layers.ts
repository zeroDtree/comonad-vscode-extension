// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Provider layers: the user file first, then the workspace file. A workspace entry overrides
 * the same id in place; a workspace-only id appends. `null` is a tombstone: it disables the id
 * in that scope. There is no implicit provider set — an empty pair of layers means no providers.
 */
import type { ProviderEntry, ProviderLayer, ProviderMap, ProviderOrigin } from './schema';

export interface ResolvedProviderLayers {
	providers: ProviderMap;
	/** The layer that supplied each effective entry; absent ids are not in `providers`. */
	origins: Record<string, ProviderOrigin>;
}

interface Slot {
	entry: ProviderEntry;
	origin: ProviderOrigin;
}

export function resolveProviderLayers(user: ProviderLayer, workspace: ProviderLayer): ResolvedProviderLayers {
	const slots = new Map<string, Slot | null>();
	for (const [id, entry] of Object.entries(user)) {
		slots.set(id, entry ? { entry: { ...entry, id, origin: 'user' }, origin: 'user' } : null);
	}
	for (const [id, entry] of Object.entries(workspace)) {
		// Map#set keeps an existing id's position, so an override never moves `auto`.
		slots.set(id, entry ? { entry: { ...entry, id, origin: 'workspace' }, origin: 'workspace' } : null);
	}
	const providers: ProviderMap = {};
	const origins: Record<string, ProviderOrigin> = {};
	for (const [id, slot] of slots) {
		if (!slot) {
			continue;
		}
		providers[id] = slot.entry;
		origins[id] = slot.origin;
	}
	return { providers, origins };
}
