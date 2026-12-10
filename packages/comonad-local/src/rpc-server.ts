// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { ModelError } from '@comonad/model';
import {
	CAPABILITIES,
	PROTOCOL_LIMITS,
	PROTOCOL_VERSION,
	type CredentialForgetParams,
	type CredentialPromptParams,
	type CredentialStatusParams,
	type HelloParams,
	type HelloResult,
	type HttpCancelParams,
	type HttpNextParams,
	type HttpReleaseParams,
	type HttpStartParams,
	type RpcFailure,
	type RpcRequest,
	type RpcResponse,
	type RpcSuccess,
	isHttpUrl,
	isRpcRequest,
	validateBodySize,
} from '@comonad/protocol';
import { CredentialStore, type SecretPrompt } from './credential-store';
import { EndpointPolicy } from './endpoint-policy';
import { HttpHost } from './http-host';

interface Connection {
	id: string;
	workspace?: string;
	lastSeen: number;
}

export interface RpcServerOptions {
	credentials: CredentialStore;
	http: HttpHost;
	endpoints: EndpointPolicy;
	promptSecret: SecretPrompt;
	localVersion: string;
	/** Tests can shorten the stale-connection timeout. */
	connectionTtlMs?: number;
}

/**
 * The single local RPC endpoint. Every method is explicitly allowlisted and
 * every payload is validated here; `executeCommand` is not a security boundary
 * between extensions, so this class is.
 */
export class RpcServer {
	private readonly connections = new Map<string, Connection>();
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
					this.options.http.cancelConnection(request.connectionId);
					return this.success(request, { ok: true as const, protocol: PROTOCOL_VERSION });
				case 'http.start':
					return this.success(request, await this.startHttp(request, connection));
				case 'http.next':
					return this.success(request, await this.options.http.next(request.params as HttpNextParams));
				case 'http.cancel':
					await this.options.http.cancel((request.params as HttpCancelParams).requestId);
					return this.success(request, { ok: true as const });
				case 'http.release':
					await this.options.http.release((request.params as HttpReleaseParams).requestId);
					return this.success(request, { ok: true as const });
				case 'credentials.status':
					return this.success(request, await this.options.credentials.status(request.params as CredentialStatusParams));
				case 'credentials.prompt':
					return this.success(request, await this.options.credentials.promptStore(request.params as CredentialPromptParams, this.options.promptSecret));
				case 'credentials.forget':
					return this.success(request, await this.options.credentials.forget(request.params as CredentialForgetParams));
				default:
					return this.failure(request.requestId, 'method_not_found', `unknown method: ${String(request.method)}`);
			}
		} catch (error) {
			return this.failure(request.requestId, this.codeFor(error), error instanceof Error ? error.message : String(error));
		}
	}

	dispose(): void {
		clearInterval(this.cleanupTimer);
		for (const connection of this.connections.keys()) {
			this.options.http.cancelConnection(connection);
		}
		this.connections.clear();
		this.options.http.dispose();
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

	private async startHttp(request: RpcRequest, connection: Connection): Promise<unknown> {
		const params = (request.params ?? {}) as HttpStartParams;
		if (typeof params.url !== 'string' || !isHttpUrl(params.url)) {
			throw new Error('url must be an http(s) URL');
		}
		if (params.method !== 'GET' && params.method !== 'POST') {
			throw new Error('method must be GET or POST');
		}
		const bodyError = validateBodySize(params.body);
		if (bodyError) {
			throw new Error(bodyError.message);
		}
		if (params.delegatedAuth && typeof params.delegatedAuth.baseURL !== 'string') {
			throw new Error('delegatedAuth.baseURL is required');
		}
		if (params.delegatedAuth) {
			try {
				if (new URL(params.url).origin !== new URL(params.delegatedAuth.baseURL).origin) {
					throw new Error('url origin must match delegatedAuth.baseURL');
				}
			} catch (error) {
				if (error instanceof Error && error.message.includes('origin must match')) {
					throw error;
				}
				throw new Error('invalid delegatedAuth.baseURL');
			}
		}
		const allowed = await this.options.endpoints.allow(params.url, params.delegatedAuth?.providerId);
		if (!allowed) {
			throw new Error('origin_not_allowed');
		}
		if (params.stream === true && params.method !== 'POST') {
			throw new Error('streaming is only supported for POST requests');
		}
		return this.options.http.start({ ...params, ...(connection.workspace && params.delegatedAuth?.origin === 'workspace' ? { delegatedAuth: { ...params.delegatedAuth, workspace: connection.workspace } } : {}) }, connection.id);
	}

	private cleanup(): void {
		const now = Date.now();
		for (const [id, connection] of this.connections) {
			if (now - connection.lastSeen > (this.options.connectionTtlMs ?? 45_000)) {
				this.connections.delete(id);
				this.options.http.cancelConnection(id);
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
				default:
					return 'transport';
			}
		}
		const message = error instanceof Error ? error.message : String(error);
		if (message === 'origin_not_allowed') {
			return 'origin_not_allowed';
		}
		if (message === 'missing_key') {
			return 'missing_key';
		}
		if (message.includes('exceeds')) {
			return 'stream_limit_exceeded';
		}
		return 'internal';
	}
}
