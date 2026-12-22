// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { resolveProviderLayers } from '../src/config/provider-layers';
import type { ProviderEntry, ProviderLayer } from '../src/config/schema';

function entry(id: string, model = `${id}-model`): ProviderEntry {
	return { id, base: `https://${id}.test`, model };
}

suite('provider layers', () => {
	test('user first, workspace overrides in place, new ids append', () => {
		const user: ProviderLayer = { a: entry('a'), b: entry('b') };
		const workspace: ProviderLayer = { c: entry('c'), a: entry('a', 'a-workspace') };
		const resolved = resolveProviderLayers(user, workspace);
		assert.deepStrictEqual(Object.keys(resolved.providers), ['a', 'b', 'c']);
		assert.strictEqual(resolved.providers.a?.model, 'a-workspace');
		assert.strictEqual(resolved.providers.a?.origin, 'workspace');
		assert.strictEqual(resolved.providers.b?.origin, 'user');
		assert.deepStrictEqual(resolved.origins, { a: 'workspace', b: 'user', c: 'workspace' });
	});

	test('a null tombstone hides an inherited provider', () => {
		const res = resolveProviderLayers(
			{ a: entry('a'), b: entry('b') },
			{ a: null },
		);
		assert.deepStrictEqual(Object.keys(res.providers), ['b']);
		assert.strictEqual(res.providers.a, undefined);
	});

	test('workspace can re-enable a user tombstone', () => {
		const res = resolveProviderLayers({ a: null }, { a: entry('a') });
		assert.strictEqual(res.providers.a?.origin, 'workspace');
		assert.deepStrictEqual(Object.keys(res.providers), ['a']);
	});

	test('empty layers are an empty provider set', () => {
		const res = resolveProviderLayers({}, {});
		assert.deepStrictEqual(res.providers, {});
		assert.deepStrictEqual(res.origins, {});
	});

	test('override never moves auto; a new provider goes after the user list', () => {
		const res = resolveProviderLayers(
			{ first: entry('first'), second: entry('second') },
			{ first: entry('first', 'changed'), third: entry('third') },
		);
		assert.strictEqual(Object.keys(res.providers)[0], 'first');
		assert.strictEqual(Object.keys(res.providers)[2], 'third');
	});
});
