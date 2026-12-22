// SPDX-License-Identifier: AGPL-3.0-only
import type { ReasoningEffort } from './types';

/**
 * A persisted or hand-edited value read back as a mode or a rung; anything that is not a slug
 * is `auto`. The rung's spelling is the endpoint's, so this validates the *shape* of a word,
 * not a fixed list — `minimal` and `xhigh` are as real as `medium`.
 */
export function asReasoningEffort(value: unknown): ReasoningEffort {
	if (value === 'auto' || value === 'none') {
		return value;
	}
	return typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value) ? value : 'auto';
}
