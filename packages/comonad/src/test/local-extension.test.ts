// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import * as vscode from 'vscode';

suite('Comonad Local extension', () => {
	test('answers the private RPC handshake when the local extension is present', async () => {
		const extension = vscode.extensions.getExtension('zeroDtree.comonad-local');
		if (!extension) {
			// The normal single-extension suite does not install the UI half; `test:pair` does.
			return;
		}
		await extension.activate();
		const response = await vscode.commands.executeCommand<{
			ok: boolean;
			result?: { protocol: number; capabilities: string[]; localVersion: string };
		}>('comonad.local.rpc', {
			protocol: 2,
			connectionId: 'test-connection',
			requestId: 'test-request',
			method: 'bridge.hello',
			params: { clientVersion: 'test' },
		});
		assert.equal(response.ok, true);
		assert.equal(response.result?.protocol, 2);
		assert.ok(response.result?.capabilities.includes('model.v1'));
		assert.equal(typeof response.result?.localVersion, 'string');
		const ping = await vscode.commands.executeCommand<{ ok: boolean }>('comonad.local.rpc', {
			protocol: 2,
			connectionId: 'test-connection',
			requestId: 'test-ping',
			method: 'bridge.ping',
		});
		assert.equal(ping.ok, true, 'the lease answers a ping while it is open');
		const close = await vscode.commands.executeCommand<{ ok: boolean }>('comonad.local.rpc', {
			protocol: 2,
			connectionId: 'test-connection',
			requestId: 'test-close',
			method: 'bridge.close',
		});
		assert.equal(close.ok, true, 'the test leaves no lease behind');
	});
});
