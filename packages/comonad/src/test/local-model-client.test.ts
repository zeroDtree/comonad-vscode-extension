// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import {
	LOCAL_CATALOG_CHANGED_COMMAND,
	PROTOCOL_VERSION,
	RpcRemoteError,
	type ModelCatalogResult,
	type RpcRequest,
	type RpcResponse,
} from '@comonad/protocol';
import { localCatalog } from '../plugins/local-catalog';
import type { LocalModelClient } from '../services/local-model-client';
import { createTestKernel, waitFor, type TestKernel } from './harness';

/**
 * The local bridge is a command RPC with an in-memory lease. These tests replace the one call that
 * crosses the extension-host boundary, so the lease logic (ping, re-hello, retry, stale catalog) is
 * exercised without a second VS Code host.
 */
suite('Local model bridge', () => {
	let kernel: TestKernel;
	let client: LocalModelClient;

	setup(async () => {
		kernel = await createTestKernel();
		// The bridge is only consulted in a remote window or when the UI half is installed; tests
		// replace the command itself, so they stand in a remote window.
		kernel.host.remoteValue = 'ssh-remote';
		client = kernel.ctx.localModelClient;
	});

	teardown(async () => {
		await kernel.dispose();
	});

	const hello = (request: RpcRequest): RpcResponse => ({
		protocol: PROTOCOL_VERSION,
		requestId: request.requestId,
		ok: true,
		result: {
			protocol: PROTOCOL_VERSION,
			localVersion: 'test',
			connectionId: request.connectionId,
			capabilities: ['model.v1'],
			maxBodyBytes: 1,
			maxBatchBytes: 1,
			maxBatchEvents: 1,
			waitMs: 1_000,
		},
	});

	const catalog = (request: RpcRequest): RpcResponse => ({
		protocol: PROTOCOL_VERSION,
		requestId: request.requestId,
		ok: true,
		result: { choices: [], setup: [], profiles: {} } satisfies ModelCatalogResult,
	});

	const closed = (request: RpcRequest): RpcResponse => ({
		protocol: PROTOCOL_VERSION,
		requestId: request.requestId,
		ok: false,
		error: { code: 'connection_closed', message: 'connection is not open' },
	});

	test('a forgotten lease is re-helloed and the call is retried once', async () => {
		const seen: string[] = [];
		let refused = false;
		(client as unknown as { invoke: (request: RpcRequest) => Promise<RpcResponse> }).invoke = async (request) => {
			seen.push(request.method);
			if (request.method === 'bridge.hello') {
				return hello(request);
			}
			if (request.method === 'model.catalog') {
				if (!refused) {
					refused = true;
					return closed(request);
				}
				return catalog(request);
			}
			throw new Error(`unexpected ${request.method}`);
		};
		assert.equal(await client.reconnect(), true);
		const result = await client.catalog({ refresh: true });
		assert.deepEqual(result.choices, []);
		assert.deepEqual(seen, ['bridge.hello', 'model.catalog', 'bridge.hello', 'model.catalog']);
		assert.equal(client.status().state, 'ready');
		assert.equal(client.status().reconnects, 1, 'the second hello is counted as a reconnect');
	});

	test('a cold lease pings first and re-hellos when the ping is refused', async () => {
		const seen: string[] = [];
		(client as unknown as { invoke: (request: RpcRequest) => Promise<RpcResponse> }).invoke = async (request) => {
			seen.push(request.method);
			if (request.method === 'bridge.hello') {
				return hello(request);
			}
			if (request.method === 'bridge.ping') {
				return closed(request);
			}
			if (request.method === 'model.catalog') {
				return catalog(request);
			}
			throw new Error(`unexpected ${request.method}`);
		};
		assert.equal(await client.reconnect(), true);
		// Simulate a call after more than the guard window without changing the clock.
		(client as unknown as { lastRequestAt: number }).lastRequestAt = 0;
		await client.catalog();
		assert.deepEqual(seen, ['bridge.hello', 'bridge.ping', 'bridge.hello', 'model.catalog']);
		assert.equal(client.status().state, 'ready');
	});

	test('a missing command is reported as "not installed", not as a bad protocol', async () => {
		(client as unknown as { invoke: (request: RpcRequest) => Promise<RpcResponse> }).invoke = async () => {
			throw new Error("command 'comonad.local.rpc' not found");
		};
		assert.equal(await client.reconnect(), false);
		assert.equal(client.status().state, 'missing');
		assert.match(client.status().error ?? '', /not found/);
	});

	test('a failed catalog read keeps the last known local models as stale', async () => {
		const local = kernel.ctx.localModelClient as unknown as {
			active: boolean;
			ensureReady: () => Promise<boolean>;
			catalog: () => Promise<ModelCatalogResult>;
		};
		Object.defineProperty(local, 'active', { configurable: true, value: true });
		local.ensureReady = async () => true;
		local.catalog = async () => ({
			choices: [
				{
					id: 'custom:qwen3',
					label: 'Qwen3',
					modelId: 'qwen3',
					description: 'custom:qwen3',
					needsKey: false,
					definitionId: 'custom',
					providerLabel: 'Custom',
				},
			],
			setup: [],
			profiles: {
				'custom:qwen3': {
					providerId: 'custom',
					providerLabel: 'Custom',
					base: 'http://127.0.0.1:3425/v1',
					model: 'qwen3',
					needsKey: false,
				},
			},
		});
		const models = await kernel.ctx.model.availableModels({ refresh: true });
		assert.ok(models.some((choice) => choice.id === 'local/custom:qwen3'));
		assert.equal(kernel.ctx.model.known('local/custom:qwen3'), true);
		assert.equal(kernel.ctx.model.localStatus().stale, false);

		local.catalog = async () => {
			throw new RpcRemoteError('connection_closed', 'connection is not open');
		};
		const stale = await kernel.ctx.model.availableModels({ refresh: true });
		assert.ok(stale.some((choice) => choice.id === 'local/custom:qwen3'), 'the row survives a disconnect');
		assert.equal(kernel.ctx.model.known('local/custom:qwen3'), true);
		assert.equal(kernel.ctx.model.localStatus().stale, true);
		assert.equal(kernel.ctx.model.localStatus().catalogError, 'connection is not open');
		assert.equal(kernel.ctx.model.unavailableReason('local/custom:qwen3'), 'none');
	});

	test('a local catalog notification forces one fresh read', async () => {
		const local = kernel.ctx.localModelClient as unknown as {
			active: boolean;
			ensureReady: () => Promise<boolean>;
			catalog: (options?: { refresh?: boolean }) => Promise<ModelCatalogResult>;
		};
		Object.defineProperty(local, 'active', { configurable: true, value: true });
		local.ensureReady = async () => true;
		const refreshes: Array<boolean | undefined> = [];
		let extended = false;
		const choice = (id: string) => ({
			id,
			label: id,
			modelId: id,
			description: id,
			needsKey: false,
			definitionId: 'custom',
			providerLabel: 'Custom',
		});
		local.catalog = async (options) => {
			refreshes.push(options?.refresh);
			return {
				choices: extended ? [choice('custom:qwen3'), choice('custom:qwen4')] : [choice('custom:qwen3')],
				setup: [],
				profiles: {},
			};
		};
		const runtime = (kernel.ctx.model as unknown as { runtime: { invalidateCatalog: (providerId?: string) => void } }).runtime;
		let invalidations = 0;
		const originalInvalidate = runtime.invalidateCatalog.bind(runtime);
		runtime.invalidateCatalog = (providerId?: string) => {
			invalidations += 1;
			return originalInvalidate(providerId);
		};
		const before = await kernel.ctx.model.availableModels({ refresh: true });
		assert.equal(before.some((choice) => choice.id === 'local/custom:qwen4'), false);
		assert.ok(invalidations > 0, 'a full refresh invalidates remote caches');
		invalidations = 0;
		extended = true;
		let events = 0;
		const off = kernel.ctx.on('model/local-catalog-changed', () => {
			events += 1;
		});
		kernel.ctx.model.invalidateLocalCatalog();
		await waitFor('the notified catalog to land', () => refreshes.length >= 2, { timeoutMs: 2_000 });
		off();
		assert.equal(refreshes[1], true, 'the notification must ask for a forced read');
		assert.equal(events, 1, 'one edit, one catalog event');
		const after = await kernel.ctx.model.availableModels({ refreshLocal: true });
		assert.ok(after.some((choice) => choice.id === 'local/custom:qwen4'), 'the refreshed catalog reaches the menu');
		assert.equal(invalidations, 0, 'a local-only read leaves remote provider caches alone');
	});

	test('the catalog notification is debounced and runs outside the app context', async () => {
		const original = vscode.commands.registerCommand;
		let id = '';
		let handler: ((payload?: { revision?: string }) => void) | undefined;
		(vscode.commands as unknown as {
			registerCommand: (command: string, callback: (payload?: { revision?: string }) => void) => { dispose(): void };
		}).registerCommand = (command, callback) => {
			id = command;
			handler = callback;
			return { dispose() {} };
		};
		let invalidations = 0;
		const fake = {
			effect: (callback: () => () => void) => {
				callback();
			},
			log: { message() {} },
			model: {
				invalidateLocalCatalog: () => {
					invalidations += 1;
				},
			},
		} as unknown as Context;
		try {
			localCatalog(fake);
			assert.equal(id, LOCAL_CATALOG_CHANGED_COMMAND);
			assert.deepEqual((localCatalog as unknown as { inject: string[] }).inject, ['model', 'log']);
			handler?.({ revision: 'a' });
			handler?.({ revision: 'b' });
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(invalidations, 1, 'two notifications in one debounce window are one refresh');
		} finally {
			(vscode.commands as unknown as { registerCommand: typeof original }).registerCommand = original;
		}
	});

	test('a local provider row names the configured default model', async () => {
		const local = kernel.ctx.localModelClient as unknown as {
			active: boolean;
			ensureReady: () => Promise<boolean>;
			catalog: () => Promise<ModelCatalogResult>;
		};
		Object.defineProperty(local, 'active', { configurable: true, value: true });
		local.ensureReady = async () => true;
		const profile = (model: string) => ({
			providerId: 'custom',
			providerLabel: 'Custom',
			base: 'http://127.0.0.1:3425/v1',
			model,
			needsKey: false,
		});
		const choice = (model: string, isDefault = false) => ({
			id: `custom:${model}`,
			label: model,
			modelId: model,
			description: model,
			needsKey: false,
			definitionId: 'custom',
			providerLabel: 'Custom',
			default: isDefault,
		});
		local.catalog = async () => ({
			choices: [choice('agy-cli'), choice('glm-5.3-flash', true), choice('other')],
			setup: [],
			profiles: {
				'custom:agy-cli': profile('agy-cli'),
				'custom:glm-5.3-flash': profile('glm-5.3-flash'),
				'custom:other': profile('other'),
			},
		});
		await kernel.ctx.model.availableModels({ refresh: true });
		const rows = kernel.ctx.model.localProviders();
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.model, 'glm-5.3-flash', 'the configured default wins over the first listed model');
		assert.equal(rows[0]?.models, 3, 'the row says how many models the provider lists');
	});

	test('only usable models reach the chat menu; Settings keeps the full list', async () => {
		const local = kernel.ctx.localModelClient as unknown as {
			active: boolean;
			ensureReady: () => Promise<boolean>;
			catalog: () => Promise<ModelCatalogResult>;
		};
		Object.defineProperty(local, 'active', { configurable: true, value: true });
		local.ensureReady = async () => true;
		const choice = (model: string, needsKey: boolean) => ({
			id: `custom:${model}`,
			label: model,
			modelId: model,
			description: model,
			needsKey,
			definitionId: 'custom',
			providerLabel: 'Custom',
		});
		const profile = (model: string, needsKey: boolean) => ({
			providerId: 'custom',
			providerLabel: 'Custom',
			base: 'http://127.0.0.1:3425/v1',
			model,
			needsKey,
		});
		local.catalog = async () => ({
			choices: [choice('qwen3', false), choice('qwen4', true)],
			setup: [],
			profiles: { 'custom:qwen3': profile('qwen3', false), 'custom:qwen4': profile('qwen4', true) },
		});
		const all = await kernel.ctx.model.availableModels({ refresh: true });
		assert.ok(all.some((row) => row.id === 'local/custom:qwen3' && !row.needsKey));
		assert.ok(all.some((row) => row.id === 'local/custom:qwen4' && row.needsKey), 'Settings still sees the no-key model');

		const usable = await kernel.ctx.model.availableModels({ usableOnly: true });
		assert.ok(usable.some((row) => row.id === 'local/custom:qwen3'));
		assert.ok(!usable.some((row) => row.needsKey), 'a row that cannot run does not reach the menu');
		assert.ok(!usable.some((row) => row.id === 'local/custom:qwen4'));

		local.catalog = async () => ({
			choices: [choice('qwen4', true)],
			setup: [],
			profiles: { 'custom:qwen4': profile('qwen4', true) },
		});
		const none = await kernel.ctx.model.availableModels({ usableOnly: true });
		assert.deepEqual(none, [], 'with no usable candidate the menu offers only the configure entry');
	});
});
