// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert');
const { test } = require('node:test');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CredentialStore, EndpointPolicy, HttpHost } = require('../dist/index.js');

function secrets() {
	const values = new Map();
	return {
		values,
		get: async (key) => values.get(key),
		store: async (key, value) => values.set(key, value),
		delete: async (key) => values.delete(key),
	};
}

test('credential status never returns the secret and honours workspace scope', async () => {
	const store = new CredentialStore(secrets(), () => undefined);
	await store.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', scope: 'workspace', workspace: 'vscode-remote://ssh-remote+host/work', providerId: 'local' },
		async () => 'sk-secret',
	);
	const status = await store.status({
		base: 'http://127.0.0.1:3425/v1',
		scope: 'workspace',
		workspace: 'vscode-remote://ssh-remote+host/work',
		providerId: 'local',
		keyEnv: [],
		preferred: 'keychain',
	});
	assert.equal(status.stored, true);
	assert.equal(status.storedScope, 'workspace');
	assert.equal('key' in status, false);
});

test('endpoint policy asks once and rejects non-http schemes', async () => {
	let asked = 0;
	const policy = new EndpointPolicy(join(mkdtempSync(join(tmpdir(), 'comonad-local-')), 'endpoints.json'), async () => {
		asked += 1;
		return true;
	});
	assert.equal(await policy.allow('http://127.0.0.1:3425/v1'), true);
	assert.equal(await policy.allow('http://127.0.0.1:3425/other'), true);
	assert.equal(asked, 1);
	assert.equal(await policy.allow('file:///etc/passwd'), false);
});

test('http host injects local auth and batches SSE events', async () => {
	const store = new CredentialStore(secrets(), () => undefined);
	await store.promptStore(
		{ base: 'http://127.0.0.1:3425/v1', scope: 'user', providerId: 'local' },
		async () => 'sk-local',
	);
	let seen;
	const transport = {
		async send(request) {
			seen = request;
			return {
				status: 200,
				headers: { 'content-type': 'text/event-stream' },
				text: async () => '',
				json: async () => ({}),
				sse: async function* () {
					yield { data: 'one' };
					yield { data: 'two' };
				},
			};
		},
	};
	const host = new HttpHost(store, transport);
	const started = await host.start(
		{
			url: 'http://127.0.0.1:3425/v1/chat',
			method: 'POST',
			headers: {},
			body: '{}',
			stream: true,
			delegatedAuth: {
				providerId: 'local',
				baseURL: 'http://127.0.0.1:3425/v1',
				origin: 'user',
				keyEnv: [],
				keySource: 'keychain',
				auth: { kind: 'bearer' },
			},
		},
		'connection',
	);
	assert.equal(started.status, 200);
	assert.equal(seen.headers.authorization, 'Bearer sk-local');
	const batch = await host.next({ requestId: started.requestId, waitMs: 200 });
	assert.deepEqual(batch.events.map((event) => event.data), ['one', 'two']);
	const end = await host.next({ requestId: started.requestId, waitMs: 200 });
	assert.equal(end.done, true);
	await host.release(started.requestId);
});
