// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	defaultWriteScope,
	ensureSettingsFile,
	mergeSettings,
	readSettings,
	settingsDisplayPath,
	settingsFile,
	workspaceFirstScope,
	writeSettings,
} from '../lib/settings-file';
import { sanitizeProviderLayer } from '../services/settings';

const parsed = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8')) as unknown;

suite('Settings files', () => {
	let root: string;

	setup(() => {
		root = mkdtempSync(join(tmpdir(), 'comonad-settings-'));
	});

	teardown(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test('the paths follow the user and workspace conventions', () => {
		assert.strictEqual(settingsFile('/home/me', '/ws', 'user'), join('/home/me', '.comonad', 'settings.json'));
		assert.strictEqual(settingsFile('/home/me', '/ws', 'workspace'), join('/ws', '.comonad', 'settings.json'));
		assert.strictEqual(settingsFile('/home/me', '', 'workspace'), '', 'no folder means no workspace file');
	});

	test('a missing file reads as an empty object', () => {
		assert.deepStrictEqual(readSettings(join(root, 'nope.json')), { data: {} });
	});

	test('a malformed file reads as empty with the reason kept', () => {
		const file = join(root, 'settings.json');
		writeFileSync(file, '{ not json', 'utf8');
		const result = readSettings(file);
		assert.deepStrictEqual(result.data, {});
		assert.match(String(result.error), /settings\.json: /);
	});

	test('a top level that is not an object is refused', () => {
		const file = join(root, 'settings.json');
		writeFileSync(file, '[]', 'utf8');
		assert.match(String(readSettings(file).error), /must hold a JSON object/);
		writeFileSync(file, 'null', 'utf8');
		assert.match(String(readSettings(file).error), /must hold a JSON object/);
	});

	test('a byte-order mark does not defeat the parser', () => {
		const file = join(root, 'settings.json');
		writeFileSync(file, `﻿{"model":"auto"}`, 'utf8');
		assert.deepStrictEqual(readSettings(file).data, { model: 'auto' });
	});

	test('unsafe keys are dropped while reading', () => {
		const file = join(root, 'settings.json');
		writeFileSync(file, '{"__proto__":{"polluted":true},"ok":1}', 'utf8');
		const data = readSettings(file).data;
		assert.strictEqual(data.ok, 1);
		assert.ok(!Object.hasOwn(data, '__proto__'));
		assert.strictEqual(({} as Record<string, unknown>).polluted, undefined);
	});

	test('the workspace layer wins per key', () => {
		const merged = mergeSettings({ model: 'user', network: true }, { model: 'workspace' });
		assert.deepStrictEqual(merged, { model: 'workspace', network: true });
		// Nested values are replaced whole, not deep-merged.
		const permissions = mergeSettings(
			{ permissions: { allow: ['a'], ask: [], deny: [] } },
			{ permissions: { allow: [], ask: [], deny: ['b'] } },
		);
		assert.deepStrictEqual(permissions.permissions, { allow: [], ask: [], deny: ['b'] });
	});

	test('a write creates folders, sorts keys and ends with a newline', () => {
		const file = join(root, 'nested', 'settings.json');
		writeSettings(file, { z: 1, a: { y: 2, x: 3 } });
		assert.strictEqual(readFileSync(file, 'utf8'), '{\n  "a": {\n    "y": 2,\n    "x": 3\n  },\n  "z": 1\n}\n');
		assert.deepStrictEqual(parsed(file), { a: { y: 2, x: 3 }, z: 1 });
	});

	test('a malformed file is copied aside before it is replaced', () => {
		const file = join(root, 'settings.json');
		writeFileSync(file, '{ broken', 'utf8');
		const result = writeSettings(file, { model: 'auto' });
		assert.ok(result.backup, 'a backup path is reported');
		assert.strictEqual(readFileSync(result.backup!, 'utf8'), '{ broken');
		assert.deepStrictEqual(parsed(file), { model: 'auto' });
	});

	test('ensureSettingsFile creates an empty object and leaves existing text alone', () => {
		const file = join(root, 'settings.json');
		ensureSettingsFile(file);
		assert.strictEqual(readFileSync(file, 'utf8'), '{}\n');
		writeFileSync(file, '{ broken', 'utf8');
		ensureSettingsFile(file);
		assert.strictEqual(readFileSync(file, 'utf8'), '{ broken', 'an existing file is never truncated');
	});

	test('the implicit write scope follows the key', () => {
		assert.strictEqual(defaultWriteScope('model', undefined), 'user');
		assert.strictEqual(defaultWriteScope('model', {}), 'user');
		assert.strictEqual(defaultWriteScope('model', { model: 'auto' }), 'workspace');
	});

	test('the workspace-first default needs an open, trusted folder', () => {
		assert.strictEqual(workspaceFirstScope('', true), 'user', 'no folder');
		assert.strictEqual(workspaceFirstScope('/ws', false), 'user', 'untrusted');
		assert.strictEqual(workspaceFirstScope('', false), 'user');
		assert.strictEqual(workspaceFirstScope('/ws', true), 'workspace');
	});

	test('display paths abbreviate only the user file', () => {
		const home = join(root, 'home');
		assert.strictEqual(settingsDisplayPath(join(home, '.comonad', 'settings.json'), home), '~/.comonad/settings.json');
		assert.strictEqual(settingsDisplayPath(join(root, 'ws', '.comonad', 'settings.json'), home), join(root, 'ws', '.comonad', 'settings.json'));
		assert.strictEqual(settingsDisplayPath('', home), '');
	});

});

suite('Provider wire settings', () => {
	test('wire and per-clock timeouts parse', () => {
		const { providers, errors } = sanitizeProviderLayer({
			opencode: { base: 'https://opencode.ai', model: 'claude-haiku-5-5', wire: 'messages', timeouts: { idleMs: 5_000 } },
		});
		assert.deepStrictEqual(errors, []);
		assert.strictEqual(providers.opencode?.wire, 'messages');
		assert.deepStrictEqual(providers.opencode?.timeouts, { idleMs: 5_000 });
	});

	test('the retired protocol field reports the rename instead of being ignored', () => {
		const { errors } = sanitizeProviderLayer({
			legacy: { base: 'https://x.test', model: 'm', protocol: 'openai-chat' },
		});
		assert.ok(errors.some((error) => /renamed to "wire"/.test(error)));
	});

	test('a non-positive clock is refused', () => {
		const { errors } = sanitizeProviderLayer({
			bad: { base: 'https://x.test', model: 'm', timeouts: { connectMs: 0 } },
		});
		assert.ok(errors.some((error) => /timeouts\.connectMs/.test(error)));
	});
});
