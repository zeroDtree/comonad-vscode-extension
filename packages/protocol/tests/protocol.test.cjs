// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert');
const { test } = require('node:test');
const protocol = require('../dist/index.js');

test('protocol version and model methods are stable', () => {
	assert.equal(protocol.PROTOCOL_VERSION, 2);
	assert.equal(protocol.isRpcMethod('bridge.hello'), true);
	assert.equal(protocol.isRpcMethod('model.catalog'), true);
	assert.equal(protocol.isRpcMethod('model.start'), true);
	assert.equal(protocol.isRpcMethod('http.start'), false);
	assert.equal(protocol.isRpcMethod('credentials.status'), false);
});

test('rpc request validation rejects malformed and wrong-version messages', () => {
	const valid = {
		protocol: 2,
		connectionId: 'c1',
		requestId: 'r1',
		method: 'model.catalog',
	};
	assert.equal(protocol.isRpcRequest(valid), true);
	assert.equal(protocol.isRpcRequest({ ...valid, protocol: 1 }), false);
	assert.equal(protocol.isRpcRequest({ ...valid, method: 'http.start' }), false);
	assert.equal(protocol.isRpcRequest({ ...valid, connectionId: '' }), false);
});

test('payload limits are shared by both ends', () => {
	assert.ok(protocol.PROTOCOL_LIMITS.maxChunkBytes > 0);
	assert.equal(protocol.validateBodySize('hello'), undefined);
	assert.equal(protocol.validateBodySize('x'.repeat(protocol.PROTOCOL_LIMITS.maxBodyBytes + 1)).code, 'request_limit');
});
