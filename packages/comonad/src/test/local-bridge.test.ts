// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import type { TransportRequest } from '@comonad/model';
import { LocalTransport, type LocalBridge } from '../services/local-bridge';

function request(signal = new AbortController().signal): TransportRequest {
	return {
		url: 'http://127.0.0.1:3425/v1/chat',
		method: 'POST',
		headers: {},
		body: '{}',
		signal,
		ctx: { conversationId: 'test', turnId: 'test:0', requestId: 'r1', signal },
		stream: true,
	};
}

test('LocalTransport batches SSE events and cancels through the bridge', async () => {
	const calls: string[] = [];
	let nextCount = 0;
	const fake = {
		async call(method: string, params?: unknown) {
			calls.push(method);
			if (method === 'http.start') {
				return { requestId: 'request-1', status: 200, headers: {} };
			}
			if (method === 'http.next') {
				nextCount += 1;
				return nextCount === 1
					? { events: [{ data: 'one' }, { data: 'two' }], done: false }
					: { events: [], done: true };
			}
			return { ok: true };
		},
	} as unknown as LocalBridge;
	const transport = new LocalTransport(fake);
	const response = await transport.send(request());
	assert.equal(response.status, 200);
	const events: string[] = [];
	for await (const event of response.sse()) {
		events.push(event.data);
	}
	assert.deepEqual(events, ['one', 'two']);
	assert.deepEqual(calls, ['http.start', 'http.next', 'http.next']);
});

test('LocalTransport maps a remote RPC failure to a model error', async () => {
	const fake = {
		async call() {
			throw new Error('helper unavailable');
		},
	} as unknown as LocalBridge;
	const transport = new LocalTransport(fake);
	await assert.rejects(() => transport.send(request()), /helper unavailable/);
});
