// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Model facts, merged by field.
 *
 * Three sources can describe one model — the vendor's curated table, the endpoint's own catalog,
 * and an entry's explicit override — and they rarely agree on everything. The rule is the same
 * for all three: **a field that is present wins; a field that is absent says nothing.** Merging
 * whole objects would let a gateway that mentions only `supported` erase the ladder a curated
 * table spelled out, which is how a menu ends up offering less than the model can do.
 */
import type { ModelInfo, Pricing, ThinkingCapability } from '../types';

/** A layer's worth of facts: anything a catalog row, a curated table or an entry can say. */
export type FactsLayer = Partial<Omit<ModelInfo, 'id'>> | undefined;

function withoutUndefined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}

/**
 * Thinking, field by field. `supported` is required on every layer, so the last layer that
 * spoke decides it; an explicit `false` is a fact and never a gap.
 */
export function mergeThinking(...layers: (ThinkingCapability | undefined)[]): ThinkingCapability | undefined {
	let touched = false;
	const out: ThinkingCapability = { supported: false };
	for (const layer of layers) {
		if (!layer) {
			continue;
		}
		touched = true;
		out.supported = layer.supported;
		if (layer.toggle !== undefined) {
			out.toggle = layer.toggle;
		}
		if (layer.efforts !== undefined) {
			out.efforts = [...layer.efforts];
		}
		if (layer.defaultEffort !== undefined) {
			out.defaultEffort = layer.defaultEffort;
		}
		if (layer.display !== undefined) {
			out.display = layer.display;
		}
		if (layer.budgetMax !== undefined) {
			out.budgetMax = layer.budgetMax;
		}
		if (layer.modes) {
			out.modes = { ...out.modes, ...withoutUndefined(layer.modes) };
		}
	}
	return touched ? out : undefined;
}

/**
 * One model's facts, folded from the lowest layer to the highest (curated → endpoint → entry).
 * Returns `undefined` when no layer said anything: a model nobody described has no facts, which
 * is not the same as a model whose facts are empty.
 */
export function mergeFacts(id: string, ...layers: FactsLayer[]): ModelInfo | undefined {
	let touched = false;
	const out: ModelInfo = { id };
	for (const layer of layers) {
		if (!layer) {
			continue;
		}
		touched = true;
		if (layer.label !== undefined) {
			out.label = layer.label;
		}
		if (layer.contextWindow !== undefined) {
			out.contextWindow = layer.contextWindow;
		}
		if (layer.maxOutput !== undefined) {
			out.maxOutput = layer.maxOutput;
		}
		if (layer.families !== undefined) {
			out.families = [...layer.families];
		}
		if (layer.recommendedFamily !== undefined) {
			out.recommendedFamily = layer.recommendedFamily;
		}
		if (layer.pricing) {
			out.pricing = { ...out.pricing, ...withoutUndefined(layer.pricing) } as Pricing;
		}
	}
	if (!touched) {
		return undefined;
	}
	const thinking = mergeThinking(...layers.map((layer) => layer?.thinking));
	if (thinking) {
		out.thinking = thinking;
	}
	return out;
}

/**
 * Where the endpoint and the curated table disagree, in one line per field. A disagreement is
 * not an error — the endpoint wins — but it is worth saying out loud, because a stale curated
 * table is otherwise invisible.
 */
export function factDivergence(id: string, curated: FactsLayer, endpoint: FactsLayer): string[] {
	if (!curated || !endpoint) {
		return [];
	}
	const lines: string[] = [];
	const compare = (field: 'contextWindow' | 'maxOutput'): void => {
		const mine = curated[field];
		const theirs = endpoint[field];
		if (mine !== undefined && theirs !== undefined && mine !== theirs) {
			lines.push(`${id}: ${field} curated=${mine} endpoint=${theirs}; using ${theirs}`);
		}
	};
	compare('contextWindow');
	compare('maxOutput');
	const mine = curated.thinking?.efforts;
	const theirs = endpoint.thinking?.efforts;
	if (mine?.length && theirs?.length && mine.join(',') !== theirs.join(',')) {
		lines.push(`${id}: efforts curated=${mine.join('/')} endpoint=${theirs.join('/')}; using ${theirs.join('/')}`);
	}
	return lines;
}
