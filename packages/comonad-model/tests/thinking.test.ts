// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Thinking resolution conformance: a pick is never silently rewritten. Either it survives to the
 * request, or `clamped` says what it became — and the ladder a menu offers is the same one the
 * resolver would accept.
 */
import * as assert from 'node:assert';
import { EFFORT_ORDER, resolveThinking, thinkingLadder, type ThinkingInput } from '../src/config/thinking';
import type { ThinkingEncoding } from '../src/config/schema';
import type { ThinkingCapability } from '../src/types';

const wide: ThinkingEncoding = { efforts: EFFORT_ORDER, canDisable: true, canDisplay: true };
const anthropic: ThinkingEncoding = { ...wide, offEffort: 'high' };
const noOff: ThinkingEncoding = { ...wide, canDisable: false };
const quiet: ThinkingEncoding = { ...wide, canDisplay: false };

const ladder = (efforts: ThinkingCapability['efforts']): ThinkingCapability => ({ supported: true, efforts });
const full = ladder(['low', 'medium', 'high', 'xhigh', 'max']);

function resolve(input: Partial<ThinkingInput> & { pick: string }): ReturnType<typeof resolveThinking> {
	return resolveThinking({ encoding: wide, ...input });
}

suite('thinking resolution', () => {
	test('auto sends nothing and is never a trim', () => {
		const out = resolve({ pick: 'auto', model: full });
		assert.strictEqual(out.mode, 'provider');
		assert.strictEqual(out.level, undefined);
		assert.strictEqual(out.clamped, undefined);
		assert.strictEqual(out.display, true);
	});

	test('none turns thinking off where a switch exists, and carries the companion level', () => {
		const out = resolve({ pick: 'none', model: { ...full, toggle: true }, encoding: anthropic });
		assert.strictEqual(out.mode, 'off');
		assert.strictEqual(out.level, 'high', 'the endpoint only accepts `disabled` at or below high');
		assert.strictEqual(out.display, false, 'nothing is displayed when nothing is thought');
	});

	test('none without a switch falls to the shallowest rung and says so', () => {
		const out = resolve({ pick: 'none', model: full, encoding: noOff });
		assert.strictEqual(out.mode, 'level');
		assert.strictEqual(out.level, 'low');
		assert.deepStrictEqual(out.clamped, { pick: 'none', to: 'low' });
	});

	test('none on an endpoint with no rungs at all sends the provider default', () => {
		const out = resolve({ pick: 'none', model: { supported: true }, encoding: noOff });
		assert.strictEqual(out.mode, 'provider');
		assert.deepStrictEqual(out.clamped, { pick: 'none', to: 'off' });
	});

	test('a pick the ladder reaches is sent unchanged', () => {
		const out = resolve({ pick: 'medium', model: full });
		assert.strictEqual(out.level, 'medium');
		assert.strictEqual(out.clamped, undefined);
	});

	test('a pick above the ladder runs at its top, out loud', () => {
		const out = resolve({ pick: 'max', model: ladder(['low', 'medium', 'high']) });
		assert.strictEqual(out.level, 'high');
		assert.deepStrictEqual(out.clamped, { pick: 'max', to: 'high' });
	});

	test('a pick below the ladder runs at its bottom', () => {
		const out = resolve({ pick: 'low', model: ladder(['high', 'max']) });
		assert.strictEqual(out.level, 'high');
		assert.deepStrictEqual(out.clamped, { pick: 'low', to: 'high' });
	});

	test('the model ladder and the wire ladder intersect', () => {
		const narrow: ThinkingEncoding = { efforts: ['low', 'high'], canDisable: true, canDisplay: true };
		const out = resolve({ pick: 'max', model: ladder(['low', 'medium', 'xhigh']), encoding: narrow });
		assert.strictEqual(out.level, 'low', 'only low survives both ladders');
		assert.deepStrictEqual(thinkingLadder(ladder(['low', 'medium', 'xhigh']), narrow), ['low']);
	});

	test('the shallowest rung can be a word we never shipped', () => {
		const withMinimal = ladder(['minimal', 'low', 'medium', 'high', 'xhigh']);
		assert.deepStrictEqual(thinkingLadder(withMinimal, wide), ['minimal', 'low', 'medium', 'high', 'xhigh']);
		assert.strictEqual(resolve({ pick: 'minimal', model: withMinimal }).level, 'minimal');
		assert.strictEqual(resolve({ pick: 'minimal', model: withMinimal }).clamped, undefined);
		// A pick above the shallowest rung still lands on the nearest one offered.
		assert.strictEqual(resolve({ pick: 'low', model: ladder(['minimal', 'high']) }).level, 'minimal');
	});

	test('a rung the ranking does not know is kept, and counts as the deepest', () => {
		// The wire must be able to encode it: the protocol allowlist is the only filter left.
		const open: ThinkingEncoding = { ...wide, efforts: [...EFFORT_ORDER, 'turbo'] };
		const exotic = ladder(['low', 'turbo']);
		assert.deepStrictEqual(thinkingLadder(exotic, open), ['low', 'turbo']);
		assert.strictEqual(resolve({ pick: 'turbo', model: exotic, encoding: open }).level, 'turbo');
		// A known pick at the deep end reaches it rather than dropping to the rung below.
		assert.strictEqual(resolve({ pick: 'max', model: exotic, encoding: open }).level, 'turbo');
	});

	test('`none` in a ladder is a switch, not a rung', () => {
		assert.deepStrictEqual(thinkingLadder(ladder(['none', 'high']), wide), ['high']);
		const out = resolve({ pick: 'none', model: { supported: true, toggle: true, efforts: ['high'] }, encoding: anthropic });
		assert.strictEqual(out.mode, 'off');
	});

	test('a model that declares no ladder offers none, even though the wire could', () => {
		const out = resolve({ pick: 'max', model: { supported: true, toggle: true } });
		assert.strictEqual(out.mode, 'provider');
		assert.deepStrictEqual(thinkingLadder({ supported: true, toggle: true }, wide), []);
	});

	test('a model that cannot think offers none', () => {
		assert.deepStrictEqual(thinkingLadder({ supported: false, efforts: EFFORT_ORDER }, wide), []);
		assert.strictEqual(resolve({ pick: 'high', model: { supported: false } }).mode, 'provider');
	});

	test('model facts absent means the wire ladder applies', () => {
		assert.deepStrictEqual(thinkingLadder(undefined, wide), [...EFFORT_ORDER]);
		assert.strictEqual(resolve({ pick: 'max' }).level, 'max');
	});

	test('a wire that refuses unadvertised thinking is never asked blind', () => {
		const strict: ThinkingEncoding = { ...wide, requiresFacts: true };
		assert.strictEqual(resolve({ pick: 'high', encoding: strict }).mode, 'provider');
		assert.strictEqual(resolve({ pick: 'high', encoding: strict }).display, false);
		assert.deepStrictEqual(resolve({ pick: 'high', encoding: strict }).clamped, { pick: 'high', to: 'off' });
		// Once the model advertises it, the same pick goes through.
		assert.strictEqual(resolve({ pick: 'high', model: full, encoding: strict }).level, 'high');
		// `auto` asks for nothing anyway, so it is not a trim.
		assert.strictEqual(resolve({ pick: 'auto', encoding: strict }).clamped, undefined);
	});

	test('a wire that refuses unadvertised thinking never sends `disabled` on a guess', () => {
		const strict: ThinkingEncoding = { ...wide, requiresFacts: true };
		// The model advertises thinking but not a toggle: the pick falls to the shallowest rung.
		const noToggle = { supported: true, efforts: ['low', 'high'] } as const;
		const out = resolve({ pick: 'none', model: { ...noToggle, efforts: ['low', 'high'] }, encoding: strict });
		assert.notStrictEqual(out.mode, 'off');
		assert.deepStrictEqual(out.clamped, { pick: 'none', to: 'low' });
		// With the switch advertised, off is real.
		assert.strictEqual(resolve({ pick: 'none', model: { supported: true, toggle: true }, encoding: { ...strict, offEffort: 'high' } }).mode, 'off');
	});

	test('display is off when the model or the wire cannot show thinking', () => {
		assert.strictEqual(resolve({ pick: 'high', model: { ...full, display: false } }).display, false);
		assert.strictEqual(resolve({ pick: 'high', model: full, encoding: quiet }).display, false);
	});

	test('a word nobody knows is asked at the deepest rung, and said so', () => {
		const out = resolve({ pick: 'turbo', model: full });
		assert.strictEqual(out.mode, 'level');
		assert.strictEqual(out.level, 'max');
		assert.deepStrictEqual(out.clamped, { pick: 'turbo', to: 'max' });
	});

	test('an empty pick asks for nothing', () => {
		const out = resolve({ pick: '  ', model: full });
		assert.strictEqual(out.mode, 'provider');
		assert.deepStrictEqual(out.clamped, { pick: '  ', to: 'off' });
	});
});
