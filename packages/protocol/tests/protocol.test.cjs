// SPDX-License-Identifier: AGPL-3.0-only
const assert = require('node:assert');
const { test } = require('node:test');
const protocol = require('../dist/index.js');

test('protocol version and methods are stable', () => {
	assert.equal(protocol.PROTOCOL_VERSION, 1);
	assert.equal(protocol.isRpcMethod('bridge.hello'), true);
	assert.equal(protocol.isRpcMethod('http.start'), true);
	assert.equal(protocol.isRpcMethod('shell.exec'), false);
});

test('rpc request validation rejects malformed and wrong-version messages', () => {
	const valid = {
		protocol: 1,
		connectionId: 'c1',
		requestId: 'r1',
		method: 'bridge.ping',
	};
	assert.equal(protocol.isRpcRequest(valid), true);
	assert.equal(protocol.isRpcRequest({ ...valid, protocol: 2 }), false);
	assert.equal(protocol.isRpcRequest({ ...valid, method: 'unknown' }), false);
	assert.equal(protocol.isRpcRequest({ ...valid, connectionId: '' }), false);
});

test('body limits and URL validation are enforced', () => {
	assert.equal(protocol.validateBodySize('hello'), undefined);
	assert.equal(protocol.isHttpUrl('http://127.0.0.1:3425/v1'), true);
	assert.equal(protocol.isHttpUrl('https://example.com'), true);
	assert.equal(protocol.isHttpUrl('file:///etc/passwd'), false);
	assert.equal(protocol.isHttpUrl('not a url'), false);
	assert.equal(protocol.validateBodySize('x'.repeat(protocol.PROTOCOL_LIMITS.maxBodyBytes + 1)).code, 'request_limit');
});
