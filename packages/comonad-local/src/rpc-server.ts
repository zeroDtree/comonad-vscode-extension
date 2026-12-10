// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { ModelError, type InvocationContext } from '@comonad/model';
import {
	CAPABILITIES,
	PROTOCOL_LIMITS,
	PROTOCOL_VERSION,
	type HelloParams,
	type HelloResult,
	type ModelCancelParams,
	type ModelChunkParams,
	type ModelCompleteParams,
	type ModelCompleteQuietParams,
	type ModelNextParams,
	type ModelOpenResult,
	type ModelStartParams,
	type RpcFailure,
	type RpcRequest,
	type RpcResponse,
	type RpcSuccess,
	isRpcRequest,
} from '@comonad/protocol';
import { LocalModelHost } from './model/local-host';

interface Connection {
	id: string;
	workspace?: string;
	lastSeen: number;
}

interface Buffer {
	chunks: Map<number, string>;
	size: number;
}

export interface RpcServerOptions {
	host: LocalModelHost;
	localVersion: string;
	connectionTtlMs?: number;
}

/**
 * The single local RPC endpoint. It accepts model refs and model messages only;
 * provider URLs, headers and credentials never cross this boundary.
 */
export class RpcServer {
	private readonly connections = new Map<string, Connection>();
	private readonly buffers = new Map<string, Buffer>();
	private readonly cleanupTimer: NodeJS.Timeout;

	constructor(private readonly options: RpcServerOptions) {
		this.cleanupTimer = setInterval(() => this.cleanup(), 15_000);
		this.cleanupTimer.unref?.();
	}

	async handle(value: unknown): Promise<RpcResponse> {
		if (!isRpcRequest(value)) {
			return this.failure('unknown', 'invalid_request', 'invalid RPC request');
		}
		const request = value as RpcRequest;
		try {
			if (request.method === 'bridge.hello') {
				return this.success(request, this.hello(request));
			}
			const connection = this.connections.get(request.connectionId);
			if (!connection) {
				return this.failure(request.requestId, 'connection_closed', 'connection is not open');
			}
			connection.lastSeen = Date.now();
			switch (request.method) {
				case 'bridge.ping':
					return this.success(request, { ok: true as const, protocol: PROTOCOL_VERSION });
				case 'bridge.close':
					this.connections.delete(request.connectionId);
					return this.success(request, { ok: true as const, protocol: PROTOCOL_VERSION });
				case 'model.catalog':
					return this.success(request, await this.options.host.catalog((request.params ?? {}) as { refresh?: boolean }));
				case 'model.open':
					return this.success(request, this.openBuffer());
				case 'model.chunk': {
					this.chunk((request.params ?? {}) as ModelChunkParams);
					return this.success(request, { ok: true as const });
				}
				case 'model.start':
					return this.success(request, await this.start(request));
				case 'model.next':
					return this.success(request, await this.options.host.next((request.params as ModelNextParams).streamId, (request.params as ModelNextParams).waitMs));
				case 'model.cancel':
					await this.options.host.cancel((request.params as ModelCancelParams).streamId);
					return this.success(request, { ok: true as const });
				case 'model.complete': {
					const params = request.params as ModelCompleteParams;
					return this.success(request, {
						text: await this.options.host.complete({
							model: params.model,
							system: params.system,
							prompt: params.prompt,
							options: params.options,
							timeoutMs: params.timeoutMs,
							rejectReasoningOnly: params.rejectReasoningOnly,
							ctx: this.context('complete'),
						}),
					});
				}
				case 'model.completeQuiet': {
					const params = request.params as ModelCompleteQuietParams;
					return this.success(request, {
						text: await this.options.host.completeQuiet({
							model: params.model,
							system: params.system,
							prompt: params.prompt,
							options: params.options,
							timeoutMs: params.timeoutMs,
							maxTokens: params.maxTokens,
							thinkingMaxTokens: params.thinkingMaxTokens,
							ctx: this.context('quiet'),
						}),
					});
				}
				default:
					return this.failure(request.requestId, 'method_not_found', `unknown method: ${String(request.method)}`);
			}
		} catch (error) {
			return this.failure(request.requestId, this.codeFor(error), error instanceof Error ? error.message : String(error));
		}
	}

	dispose(): void {
		clearInterval(this.cleanupTimer);
		this.connections.clear();
		this.buffers.clear();
		this.options.host.dispose();
	}

	private hello(request: RpcRequest): HelloResult {
		const params = (request.params ?? {}) as HelloParams;
		if (typeof params.clientVersion !== 'string' || !params.clientVersion) {
			throw new Error('clientVersion is required');
		}
		this.connections.set(request.connectionId, {
			id: request.connectionId,
			...(typeof params.workspace === 'string' && params.workspace ? { workspace: params.workspace } : {}),
			lastSeen: Date.now(),
		});
		return {
			protocol: PROTOCOL_VERSION,
			localVersion: this.options.localVersion,
			connectionId: request.connectionId,
			capabilities: [...CAPABILITIES],
			maxBodyBytes: PROTOCOL_LIMITS.maxBodyBytes,
			maxBatchBytes: PROTOCOL_LIMITS.maxBatchBytes,
			maxBatchEvents: PROTOCOL_LIMITS.maxBatchEvents,
			waitMs: PROTOCOL_LIMITS.waitMs,
		};
	}

	private openBuffer(): ModelOpenResult {
		const bufferId = randomUUID();
		this.buffers.set(bufferId, { chunks: new Map(), size: 0 });
		return { bufferId };
	}

	private chunk(params: ModelChunkParams): void {
		const buffer = this.buffers.get(params.bufferId);
		if (!buffer) {
			throw new Error(`unknown model buffer ${params.bufferId}`);
		}
		const size = Buffer.byteLength(params.data, 'utf8');
		if (size > PROTOCOL_LIMITS.maxChunkBytes) {
			throw new Error(`chunk exceeds ${PROTOCOL_LIMITS.maxChunkBytes} bytes`);
		}
		if (buffer.size + size > PROTOCOL_LIMITS.maxBodyBytes) {
			throw new Error('model request exceeds the payload limit');
		}
		buffer.chunks.set(params.index, params.data);
		buffer.size += size;
	}

	private async start(request: RpcRequest): Promise<{ streamId: string }> {
		const params = { ...(request.params as ModelStartParams) };
		if (params.bufferId) {
			const buffer = this.buffers.get(params.bufferId);
			if (!buffer) {
				throw new Error(`unknown model buffer ${params.bufferId}`);
			}
			const text = [...buffer.chunks.entries()]
				.sort(([a], [b]) => a - b)
				.map(([, chunk]) => chunk)
				.join('');
			this.buffers.delete(params.bufferId);
			const parsed = JSON.parse(text) as ModelStartParams;
			return this.options.host.start(parsed);
		}
		return this.options.host.start(params);
	}

	private context(requestId: string): InvocationContext {
		const controller = new AbortController();
		return {
			conversationId: 'comonad-local',
			turnId: 'comonad-local:0',
			requestId,
			signal: controller.signal,
		};
	}

	private cleanup(): void {
		const now = Date.now();
		for (const [id, connection] of this.connections) {
			if (now - connection.lastSeen > (this.options.connectionTtlMs ?? 45_000)) {
				this.connections.delete(id);
			}
		}
	}

	private success<R>(request: RpcRequest, result: R): RpcSuccess<R> {
		return { protocol: PROTOCOL_VERSION, requestId: request.requestId, ok: true, result };
	}

	private failure(requestId: string, code: RpcFailure['error']['code'], message: string): RpcFailure {
		return { protocol: PROTOCOL_VERSION, requestId: requestId || randomUUID(), ok: false, error: { code, message } };
	}

	private codeFor(error: unknown): RpcFailure['error']['code'] {
		if (error instanceof ModelError) {
			switch (error.code) {
				case 'aborted':
					return 'aborted';
				case 'timeout':
					return 'timeout';
				case 'transport':
					return 'transport';
				case 'invalid_request':
					return 'invalid_request';
				default:
					return 'transport';
			}
		}
		const message = error instanceof Error ? error.message : String(error);
		if (message.startsWith('No provider') || message === 'missing_key') {
			return message === 'missing_key' ? 'missing_key' : 'invalid_request';
		}
		if (message.includes('exceeds')) {
			return 'stream_limit_exceeded';
		}
		return 'internal';
	}
}
