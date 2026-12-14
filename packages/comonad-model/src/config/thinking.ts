// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Thinking resolution: the one place a pick is trimmed.
 *
 * Three ladders meet here — the pick a user made, the levels a model's catalog entry accepts,
 * and the levels a protocol can encode. The result says exactly what the request will carry,
 * and `clamped` says so out loud when the pick did not survive intact. No wire guesses a
 * ceiling of its own; no pick is silently rewritten.
 */
import type { ThinkingEncoding } from './schema';
import type { EffortLevel, ThinkingCapability } from '../types';

/**
 * Depth order, ascending, for the words the ecosystem shares. A **ranking**, not a whitelist:
 * a word outside it keeps its declared place (after the known ones) and is still offered.
 * `none` is deliberately absent — it is a mode (Off), not a rung.
 */
export const EFFORT_ORDER: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** What a request will carry, after the pick, the model and the protocol have met. */
export interface ResolvedThinking {
	/** `provider` sends nothing and takes the endpoint default; `off` disables; `level` names a rung. */
	mode: 'provider' | 'off' | 'level';
	/** The level to send. Required for `level`; for `off` it is the companion the endpoint asks for. */
	level?: EffortLevel;
	/** Whether to ask the endpoint for thinking text back. */
	display: boolean;
	/** Which `thinking.type` the endpoint accepts, when it said. Absent = the wire's own default. */
	shape?: 'adaptive' | 'enabled';
	/** Set when the pick could not be honored as written. */
	clamped?: { pick: string; to: 'off' | EffortLevel };
}

/** What a pick becomes for one model on one wire, plus the ladder a menu may offer. */
export interface ThinkingView extends ResolvedThinking {
	/** The rungs this model can be asked for here, ascending. Empty means "no ladder to offer". */
	efforts: EffortLevel[];
	canDisable: boolean;
	canDisplay: boolean;
	/** The rung the endpoint runs when the pick is `auto`, when it says so. */
	defaultEffort?: EffortLevel;
}

export interface ThinkingInput {
	/** The user's pick: a menu value (`auto`, `none`, a level) or anything a profile hands over. */
	pick: string;
	/** The model's own capability, when the catalog names one. */
	model?: ThinkingCapability;
	/** The protocol's expressiveness, after the wire's display option was folded in. */
	encoding: ThinkingEncoding;
}

/**
 * The ladder a request may choose from: the model's own words, narrowed to what the wire can
 * encode. A model that declares nothing falls back to the ranking — the only honest claim left.
 */
export function thinkingLadder(model: ThinkingCapability | undefined, encoding: ThinkingEncoding): EffortLevel[] {
	const offered = model ? (model.supported ? model.efforts ?? [] : []) : EFFORT_ORDER;
	return offered.filter((level) => level !== 'none' && encoding.efforts.includes(level));
}

/** Rank of a word: its place in the shared order; a word nobody knows counts as the deepest. */
function rank(level: string): number {
	const index = EFFORT_ORDER.indexOf(level);
	return index === -1 ? EFFORT_ORDER.length - 1 : index;
}

/** The deepest rung at or below `pick`, else the shallowest rung offered. */
function nearest(levels: readonly EffortLevel[], pick: EffortLevel): EffortLevel | undefined {
	let best: EffortLevel | undefined;
	for (const level of levels) {
		if (rank(level) <= rank(pick)) {
			best = level;
		}
	}
	return best ?? levels[0];
}

export function resolveThinking(input: ThinkingInput): ResolvedThinking {
	const { pick, model, encoding } = input;
	const advertised = model?.supported === true;
	const display = advertised && encoding.canDisplay && model?.display !== false;
	// A model that names its shapes gets the one it accepts; the wire's default is `adaptive`.
	const shape =
		advertised && model?.modes?.enabled === true && model?.modes?.adaptive === false ? ('enabled' as const) : undefined;
	// A wire that refuses unadvertised thinking fields gets nothing to refuse.
	if (encoding.requiresFacts && !advertised) {
		return { mode: 'provider', display: false, ...(pick === 'auto' ? {} : { clamped: { pick, to: 'off' } }) };
	}
	if (pick === 'auto') {
		return { mode: 'provider', display, ...(shape ? { shape } : {}) };
	}
	const ladder = thinkingLadder(model, encoding);
	if (pick === 'none') {
		// A real off switch when one exists; otherwise the shallowest rung, said out loud. On a wire
		// that refuses unadvertised thinking, the switch has to be advertised, not merely unopposed.
		const canTurnOff = encoding.canDisable && (encoding.requiresFacts ? model?.toggle === true : model?.toggle !== false);
		if (canTurnOff) {
			return { mode: 'off', level: encoding.offEffort, display: false };
		}
		const lowest = ladder[0];
		return lowest
			? { mode: 'level', level: lowest, display, ...(shape ? { shape } : {}), clamped: { pick, to: lowest } }
			: { mode: 'provider', display, clamped: { pick, to: 'off' } };
	}
	if (!pick.trim()) {
		// Nothing usable to ask for; the provider default is the only honest answer.
		return { mode: 'provider', display, clamped: { pick, to: 'off' } };
	}
	if (!ladder.length) {
		return { mode: 'provider', display, clamped: { pick, to: 'off' } };
	}
	const level = nearest(ladder, pick);
	return {
		mode: 'level',
		level,
		display,
		...(shape ? { shape } : {}),
		...(level && level !== pick ? { clamped: { pick, to: level } } : {}),
	};
}
