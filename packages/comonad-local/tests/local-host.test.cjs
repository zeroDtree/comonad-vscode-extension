// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert');
const { test } = require('node:test');
const { mkdtempSync } = require('node:fs');
const { readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { LocalKeys, LocalModelHost, LocalModelSettings, RpcServer } = require('../dist/index.js');

function secrets() {
	const values = new Map();
	return {
		values,
		get: async (key) => values.get(key),
		store: async (key, value) => values.set(key, value),
		delete: async (key) => values.delete(key),
	};
}

test('local provider settings survive a round trip', async () => {
	const path = join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json');
	const settings = new LocalModelSettings(path);
	await settings.load();
	await settings.save({
		custom: { id: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	assert.equal(settings.entries().length, 1);
	assert.equal(settings.entries()[0].base, 'http://127.0.0.1:3425/v1');
});

test('provider validation rejects bad URLs and keeps advanced fields', async () => {
	const path = join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json');
	const settings = new LocalModelSettings(path);
	await settings.load();
	const bad = settings.validate({ id: 'Bad Id', base: 'file:///tmp/x' });
	assert.ok(bad.errors.length >= 2);
	const good = settings.validate({
		id: 'custom',
		provider: 'custom',
		base: 'http://127.0.0.1:3425/v1',
		model: 'qwen3',
		wire: 'chat-completions',
		keyEnv: ['CUSTOM_KEY'],
		headers: { 'x-test': 'yes' },
		options: { reasoningEffort: 'high' },
		fallback: ['local/deepseek'],
		modelRules: { prefix: 'qwen' },
	});
	assert.deepEqual(good.errors, []);
	assert.equal(good.entry.fallback[0], 'deepseek');
	assert.equal(good.entry.headers['x-test'], 'yes');
	await settings.saveOne(good.entry);
	assert.equal(settings.provider('custom').options.reasoningEffort, 'high');
	await settings.delete('custom');
	assert.equal(settings.provider('custom'), undefined);
});

test('local keys keep secrets out of status results', async () => {
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-secret',
	);
	const status = await keys.status('http://127.0.0.1:3425/v1', [], 'keychain');
	assert.equal(status.stored, true);
	assert.equal('key' in status, false);
});

test('local model host catalogs and streams a configured provider', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json'));
	await settings.load();
	await settings.save({
		custom: { id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-local',
	);
	const transport = {
		async send(request) {
			if (request.url.endsWith('/models')) {
				return {
					status: 200,
					headers: {},
					text: async () => '{"data":[{"id":"qwen3"}]}',
					json: async () => ({ data: [{ id: 'qwen3' }] }),
					sse: async function* () {},
				};
			}
			return {
				status: 200,
				headers: {},
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {
					yield { data: '{"id":"x","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}' };
					yield { data: '[DONE]' };
				},
			};
		},
	};
	const host = new LocalModelHost(settings, keys, transport);
	const catalog = await host.catalog({ refresh: true });
	const qwen = catalog.choices.find((choice) => choice.id === 'custom:qwen3');
	assert.ok(qwen);
	assert.equal(qwen.default, true, 'the configured model is marked as the default');
	const probe = await host.probeEntry({ id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' });
	assert.deepEqual(probe.ids, ['qwen3']);
	const key = await host.keyStatusFor('http://127.0.0.1:3425/v1', 'custom');
	assert.equal(key.source, 'stored');
	const stream = await host.start({
		model: 'custom:qwen3',
		messages: [{ role: 'user', content: 'hello' }],
		tools: [],
		context: { conversationId: 'c1', turnId: 'c1:0', requestId: 'r1' },
	});
	let done = false;
	let text = '';
	for (let i = 0; i < 20 && !done; i += 1) {
		const batch = await host.next(stream.streamId, 200);
		for (const event of batch.events) {
			if (event.type === 'text') {
				text += event.text;
			}
		}
		done = batch.done;
	}
	assert.equal(done, true);
	assert.equal(text, 'hi');
	host.dispose();
});

test('provider form puts save, reload and delete in the sticky editor header', () => {
	const html = require('node:fs').readFileSync(join(__dirname, '..', 'resources', 'model-settings.html'), 'utf8');
	const header = html.slice(html.indexOf('class="editor-head"'), html.indexOf('id="form-errors"'));
	assert.match(header, /id="save"/);
	assert.match(header, /id="reload"/);
	assert.match(header, /id="delete"/);
	assert.ok(!html.includes('class="actions"'), 'the old bottom action row is gone');
	assert.match(html, /id="empty-add"/);
	assert.match(html, /Default model/);
	assert.match(html, /id="model-combo"/);
	assert.match(html, /id="model-menu"/);
	assert.ok(!html.includes('datalist'), 'the native datalist is gone');
	assert.ok(!html.includes('id="model-pick"'), 'the duplicate model select is gone');
});

test('rpc handshake advertises model v2 and refuses unconfigured catalogs', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json'));
	await settings.load();
	const keys = new LocalKeys(secrets(), () => undefined);
	const host = new LocalModelHost(settings, keys);
	const server = new RpcServer({ host, localVersion: '0.1.0' });
	const hello = await server.handle({
		protocol: 3,
		connectionId: 'c1',
		requestId: 'r1',
		method: 'bridge.hello',
		params: { clientVersion: 'test' },
	});
	assert.equal(hello.ok, true);
	assert.equal(hello.result.protocol, 3);
	assert.ok(hello.result.capabilities.includes('model.v1'));
	const catalog = await server.handle({
		protocol: 3,
		connectionId: 'c1',
		requestId: 'r2',
		method: 'model.catalog',
	});
	assert.equal(catalog.ok, false);
	assert.equal(catalog.error.code, 'invalid_request');
	server.dispose();
});

function rpc(method, connectionId, params = {}) {
	return {
		protocol: 3,
		connectionId,
		requestId: 'r-' + Math.random().toString(36).slice(2),
		method,
		params,
	};
}

test('a lease survives an in-flight request and is re-helloable after it expires', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json'));
	await settings.load();
	const keys = new LocalKeys(secrets(), () => undefined);
	let release;
	const host = {
		catalog: () => new Promise((resolve) => {
			release = () => resolve({ choices: [], setup: [], profiles: {} });
		}),
		dispose() {},
	};
	const server = new RpcServer({ host, localVersion: 'test', connectionTtlMs: 10 });
	const hello = await server.handle(rpc('bridge.hello', 'c1', { clientVersion: 'test' }));
	assert.equal(hello.ok, true);
	const pending = server.handle(rpc('model.catalog', 'c1'));
	await new Promise((resolve) => setTimeout(resolve, 30));
	// The wall clock is past the TTL, but a request is still running: the lease must stay.
	server.cleanup();
	release();
	const catalog = await pending;
	assert.equal(catalog.ok, true);
	assert.equal((await server.handle(rpc('bridge.ping', 'c1'))).ok, true);
	// Idle now: the next sweep retires the lease, and the same id is accepted again by hello.
	await new Promise((resolve) => setTimeout(resolve, 30));
	server.cleanup();
	const closed = await server.handle(rpc('bridge.ping', 'c1'));
	assert.equal(closed.ok, false);
	assert.equal(closed.error.code, 'connection_closed');
	assert.equal((await server.handle(rpc('bridge.hello', 'c1', { clientVersion: 'test' }))).ok, true);
	assert.equal((await server.handle(rpc('bridge.ping', 'c1'))).ok, true);
	server.dispose();
});

test('chunked uploads stay bound to the connection that opened them', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json'));
	await settings.load();
	const keys = new LocalKeys(secrets(), () => undefined);
	const host = new LocalModelHost(settings, keys);
	const server = new RpcServer({ host, localVersion: 'test' });
	assert.equal((await server.handle(rpc('bridge.hello', 'c1', { clientVersion: 'test' }))).ok, true);
	assert.equal((await server.handle(rpc('bridge.hello', 'c2', { clientVersion: 'test' }))).ok, true);
	const opened = await server.handle(rpc('model.open', 'c1'));
	assert.equal(opened.ok, true);
	const stolen = await server.handle(rpc('model.chunk', 'c2', { bufferId: opened.result.bufferId, index: 0, data: '{}' }));
	assert.equal(stolen.ok, false);
	server.dispose();
});

test('the local host refuses a ninth concurrent stream', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json'));
	await settings.load();
	await settings.save({
		custom: { id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-local',
	);
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const transport = {
		async send(request) {
			if (request.url.endsWith('/models')) {
				return {
					status: 200,
					headers: {},
					text: async () => '{"data":[{"id":"qwen3"}]}',
					json: async () => ({ data: [{ id: 'qwen3' }] }),
					sse: async function* () {},
				};
			}
			await held;
			return {
				status: 200,
				headers: {},
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {
					yield { data: '[DONE]' };
				},
			};
		},
	};
	const host = new LocalModelHost(settings, keys, transport);
	const start = () =>
		host.start({
			model: 'custom:qwen3',
			messages: [{ role: 'user', content: 'hello' }],
			tools: [],
			context: { conversationId: 'c1', turnId: 'c1:0', requestId: 'r1' },
		});
	for (let i = 0; i < 8; i += 1) {
		await start();
	}
	await assert.rejects(start, /8 streams/);
	release();
	host.dispose();
});

test('cancelling a complete aborts the in-flight local request', async () => {
	const settings = new LocalModelSettings(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json'));
	await settings.load();
	await settings.save({
		custom: { id: 'custom', provider: 'custom', base: 'http://127.0.0.1:3425/v1', model: 'qwen3' },
	});
	const keys = new LocalKeys(secrets(), () => undefined);
	await keys.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', providerId: 'custom', label: 'custom', keyEnv: [], preferred: 'keychain' },
		async () => 'sk-local',
	);
	let seen;
	const transport = {
		async send(request) {
			if (request.url.endsWith('/models')) {
				return {
					status: 200,
					headers: {},
					text: async () => '{"data":[{"id":"qwen3"}]}',
					json: async () => ({ data: [{ id: 'qwen3' }] }),
					sse: async function* () {},
				};
			}
			seen = request.signal;
			await new Promise((resolve, reject) => {
				request.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
			});
			return {
				status: 200,
				headers: {},
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {},
			};
		},
	};
	const host = new LocalModelHost(settings, keys, transport);
	const pending = host.complete({
		model: 'custom:qwen3',
		system: 'sys',
		prompt: 'hello',
		ctx: {
			conversationId: 'c1',
			turnId: 'c1:0',
			requestId: 'complete-1',
			signal: new AbortController().signal,
		},
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	await host.cancel('complete-1');
	await assert.rejects(pending);
	assert.equal(seen?.aborted, true);
	host.dispose();
});

test('settings revision tells a real change from our own write', async () => {
	const path = join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'settings.json');
	const settings = new LocalModelSettings(path);
	assert.equal(await settings.load(), true, 'the first read establishes the hash');
	assert.equal(await settings.load(), false, 'a re-read of the same file is not a change');
	await settings.saveOne({
		id: 'custom',
		provider: 'custom',
		base: 'http://127.0.0.1:3425/v1',
		model: 'qwen3',
	});
	const revision = settings.revision();
	assert.equal(await settings.load(), false, 'the write already moved the hash; the watcher must not notify again');
	const external = JSON.parse(await readFile(path, 'utf8'));
	external.providers.custom.model = 'qwen4';
	await writeFile(path, JSON.stringify(external), 'utf8');
	assert.equal(await settings.load(), true, 'an external edit is a change');
	assert.notEqual(settings.revision(), revision);
	await settings.delete('custom');
	assert.equal(await settings.load(), false);
	assert.equal(settings.entries().length, 0);
});
