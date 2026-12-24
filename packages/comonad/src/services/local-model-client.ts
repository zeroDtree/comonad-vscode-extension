// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { Service, type Context } from 'cordis';
import { ModelError, type ChatRequest, type ChatResult, type InvocationContext, type RuntimeStreamEvent } from '@comonad/model';
import {
	PROTOCOL_LIMITS,
	PROTOCOL_VERSION,
	RpcRemoteError,
	type ModelCatalogResult,
	type ModelCompleteParams,
	type ModelCompleteQuietParams,
	type ModelContextWire,
	type ModelNextResult,
	type ModelStartParams,
	type RpcRequest,
	type RpcResponse,
} from '@comonad/protocol';

export type LocalModelState = 'idle' | 'connecting' | 'ready' | 'degraded' | 'incompatible' | 'missing';

export interface LocalModelStatus {
	state: LocalModelState;
	localVersion?: string;
	error?: string;
	/** When a request last reached the local host; the UI shows it as "last ok". */
	lastOkAt?: number;
	/** How many times the lease had to be re-established after the first hello. */
	reconnects: number;
}

/** A lease is refreshed by every request; this much idleness earns a ping before a call. */
const LEASE_GUARD_MS = 20_000;
const PING_TIMEOUT_MS = 8_000;

/**
 * RPC client for the local model host. It knows model refs and stream events,
 * never provider URLs or credentials.
 */
export class LocalModelClient extends Service {
	static inject = ['host', 'log'];

	private readonly connectionId = randomUUID();
	private state: LocalModelState = 'idle';
	private localVersion: string | undefined;
	private lastError: string | undefined;
	private pending: Promise<boolean> | undefined;
	private reconnectInFlight: Promise<boolean> | undefined;
	private lastRequestAt = 0;
	private lastOkAt: number | undefined;
	private hellos = 0;
	private reconnects = 0;
	private closed = false;

	constructor(ctx: Context) {
		super(ctx, 'localModelClient');
		// A laptop that slept or an SSH window that lost its host comes back focused: the next
		// request must not be the first thing that discovers the lease is gone.
		this.ctx.effect(() => {
			const focusListener = vscode.window.onDidChangeWindowState((event) => {
				if (event.focused) {
					void this.check().catch(() => undefined);
				}
			});
			if (ctx.host.remoteName() || vscode.extensions.getExtension('zeroDtree.comonad-local')) {
				void this.ensureReady().catch(() => undefined);
			}
			return () => {
				focusListener.dispose();
				void this.dispose();
			};
		}, 'localModelClient');
	}

	get active(): boolean {
		return this.state === 'ready';
	}

	status(): LocalModelStatus {
		return {
			state: this.state,
			...(this.localVersion ? { localVersion: this.localVersion } : {}),
			...(this.lastError ? { error: this.lastError } : {}),
			...(this.lastOkAt ? { lastOkAt: this.lastOkAt } : {}),
			reconnects: this.reconnects,
		};
	}

	/** Liveness check for the UI: cheap when the lease is fresh, a re-hello when it is not. */
	async check(): Promise<boolean> {
		if (!(await this.ensureReady())) {
			return false;
		}
		return this.ensureLease();
	}

	async ensureReady(): Promise<boolean> {
		if (!this.ctx.host.remoteName() && !vscode.extensions.getExtension('zeroDtree.comonad-local')) {
			this.state = 'idle';
			return false;
		}
		if (this.reconnectInFlight) {
			return this.reconnectInFlight;
		}
		if (this.state === 'ready') {
			return true;
		}
		if (this.pending) {
			return this.pending;
		}
		this.state = 'connecting';
		this.pending = this.hello().finally(() => {
			this.pending = undefined;
		});
		return this.pending;
	}

	async catalog(options: { refresh?: boolean } = {}): Promise<ModelCatalogResult> {
		return this.call<ModelCatalogResult>('model.catalog', options, 60_000);
	}

	async chat(request: ChatRequest): Promise<ChatResult> {
		if (!(await this.ensureReady())) {
			throw new ModelError('transport', 'Comonad Local is not available');
		}
		const context: ModelContextWire = {
			conversationId: request.ctx.conversationId,
			turnId: request.ctx.turnId,
			requestId: request.ctx.requestId,
			...(request.ctx.attributes ? { attributes: request.ctx.attributes } : {}),
		};
		const start = {
			model: request.model,
			messages: request.messages,
			tools: request.tools,
			options: request.options,
			context,
		} satisfies ModelStartParams;
		const payload = JSON.stringify(start);
		let streamId: string;
		if (Buffer.byteLength(payload, 'utf8') > PROTOCOL_LIMITS.maxChunkBytes) {
			const opened = await this.call<{ bufferId: string }>('model.open', {});
			const chunks = splitUtf8(payload, PROTOCOL_LIMITS.maxChunkBytes);
			await mapPool(chunks.length, 4, (index) => this.call('model.chunk', { bufferId: opened.bufferId, index, data: chunks[index] }));
			streamId = (await this.call<{ streamId: string }>('model.start', {
				model: request.model,
				messages: [],
				tools: [],
				context,
				bufferId: opened.bufferId,
			})).streamId;
		} else {
			streamId = (await this.call<{ streamId: string }>('model.start', start)).streamId;
		}
		const abort = (): void => {
			void this.call('model.cancel', { streamId }).catch(() => undefined);
		};
		if (request.ctx.signal.aborted) {
			abort();
		} else {
			request.ctx.signal.addEventListener('abort', abort, { once: true });
		}
		try {
			for (;;) {
				const next = await this.call<ModelNextResult>(
					'model.next',
					{ streamId, waitMs: PROTOCOL_LIMITS.waitMs },
					PROTOCOL_LIMITS.waitMs + 9_000,
				);
				for (const event of next.events) {
					request.onEvent?.(event as RuntimeStreamEvent);
				}
				if (next.error) {
					throw new ModelError('transport', next.error.message, { retryable: next.error.retryable });
				}
				if (next.done) {
					if (next.result) {
						return next.result;
					}
					throw new ModelError('transport', 'local model stream ended without a result');
				}
			}
		} catch (error) {
			// connection_closed is retried by `call` itself; a stream that vanished means the local
			// extension host restarted, which only a fresh turn can recover from.
			if (error instanceof RpcRemoteError && /unknown model stream/i.test(error.message)) {
				throw new ModelError('transport', 'Comonad Local restarted and the stream was lost — retry this turn.', { retryable: true });
			}
			throw error;
		} finally {
			request.ctx.signal.removeEventListener('abort', abort);
		}
	}

	async complete(params: Omit<ModelCompleteParams, 'requestId' | 'context'> & { ctx: InvocationContext }): Promise<string> {
		return this.completeCall('model.complete', params);
	}

	async completeQuiet(params: Omit<ModelCompleteQuietParams, 'requestId' | 'context'> & { ctx: InvocationContext }): Promise<string> {
		return this.completeCall('model.completeQuiet', params);
	}

	async dispose(): Promise<void> {
		if (this.closed) {
			return;
		}
		this.closed = true;
		if (this.active) {
			try {
				await this.raw({
					protocol: PROTOCOL_VERSION,
					connectionId: this.connectionId,
					requestId: randomUUID(),
					method: 'bridge.close',
				});
			} catch {
				// The local extension may already be gone.
			}
		}
		this.state = 'idle';
	}

	private async hello(): Promise<boolean> {
		try {
			const response = await this.raw({
				protocol: PROTOCOL_VERSION,
				connectionId: this.connectionId,
				requestId: randomUUID(),
				method: 'bridge.hello',
				params: {
					clientVersion: String(vscode.extensions.getExtension('zeroDtree.comonad')?.packageJSON?.version ?? '0.0.0'),
					workspace: vscode.workspace.workspaceFolders?.[0]?.uri.toString(),
				},
			});
			if (!response.ok) {
				this.state = response.error.code === 'protocol_mismatch' ? 'incompatible' : 'degraded';
				this.lastError = response.error.message;
				return false;
			}
			const result = response.result as { protocol?: number; localVersion?: string };
			if (result.protocol !== PROTOCOL_VERSION) {
				this.state = 'incompatible';
				this.lastError = `local protocol ${String(result.protocol)} does not match ${PROTOCOL_VERSION}`;
				return false;
			}
			const now = Date.now();
			this.state = 'ready';
			this.localVersion = result.localVersion;
			this.lastError = undefined;
			this.lastRequestAt = now;
			this.lastOkAt = now;
			this.hellos += 1;
			if (this.hellos === 1) {
				this.ctx.log.message(`local model host connected: ${result.localVersion ?? 'unknown version'}`);
			} else {
				this.reconnects += 1;
				this.ctx.log.message(`local model host reconnected: ${result.localVersion ?? 'unknown version'} (${this.reconnects})`);
			}
			return true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.state = /comonad\.local\.rpc.*not found|command .*not found/i.test(message) ? 'missing' : 'degraded';
			this.lastError = message;
			return false;
		}
	}

	/**
	 * The local server forgets a lease after 45 s of idleness. Any call made on a cold lease first
	 * pings it; a rejected ping re-hellos, so the caller sees a working connection, not a stale id.
	 */
	private async ensureLease(): Promise<boolean> {
		if (this.state !== 'ready') {
			return false;
		}
		if (Date.now() - this.lastRequestAt < LEASE_GUARD_MS) {
			return true;
		}
		if (await this.ping()) {
			return true;
		}
		return this.reconnect();
	}

	private async ping(): Promise<boolean> {
		try {
			const response = await this.raw({
				protocol: PROTOCOL_VERSION,
				connectionId: this.connectionId,
				requestId: randomUUID(),
				method: 'bridge.ping',
			}, PING_TIMEOUT_MS);
			if (response.ok) {
				this.lastRequestAt = Date.now();
				this.lastOkAt = this.lastRequestAt;
				return true;
			}
			this.lastError = response.error.message;
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error);
		}
		return false;
	}

	/** Re-hello on the same connection id. Concurrent callers share one attempt. */
	async reconnect(): Promise<boolean> {
		if (this.reconnectInFlight) {
			return this.reconnectInFlight;
		}
		this.reconnectInFlight = (async () => {
			this.state = 'connecting';
			this.pending = undefined;
			const ok = await this.hello();
			const after = this.state as LocalModelState;
			if (!ok && after !== 'missing' && after !== 'incompatible') {
				this.state = 'degraded';
				this.ctx.log.message(`local model host unavailable: ${this.lastError ?? 'unknown error'}`);
			}
			return ok;
		})().finally(() => {
			this.reconnectInFlight = undefined;
		});
		return this.reconnectInFlight;
	}

	private wireContext(ctx: InvocationContext): ModelContextWire {
		return {
			conversationId: ctx.conversationId,
			turnId: ctx.turnId,
			requestId: ctx.requestId,
			...(ctx.attributes ? { attributes: ctx.attributes } : {}),
		};
	}

	private async completeCall(
		method: 'model.complete' | 'model.completeQuiet',
		params: Omit<ModelCompleteParams, 'requestId' | 'context'> & { ctx: InvocationContext } & Partial<Pick<ModelCompleteQuietParams, 'maxTokens' | 'thinkingMaxTokens'>>,
	): Promise<string> {
		const requestId = params.ctx.requestId || randomUUID();
		const abort = (): void => {
			void this.call('model.cancel', { streamId: requestId }).catch(() => undefined);
		};
		if (params.ctx.signal.aborted) {
			abort();
			throw new ModelError('aborted', 'local completion was cancelled');
		}
		params.ctx.signal.addEventListener('abort', abort, { once: true });
		try {
			const { ctx, ...rest } = params;
			const result = await this.call<{ text: string }>(
				method,
				{ ...rest, requestId, context: this.wireContext(ctx) },
				PROTOCOL_LIMITS.maxRequestMs,
			);
			return result.text;
		} catch (error) {
			if (params.ctx.signal.aborted) {
				throw new ModelError('aborted', 'local completion was cancelled');
			}
			throw error;
		} finally {
			params.ctx.signal.removeEventListener('abort', abort);
		}
	}

	private async call<T>(method: RpcRequest['method'], params?: unknown, timeoutMs = 5_000): Promise<T> {
		if (!(await this.ensureReady())) {
			throw new ModelError('transport', this.lastError || 'Comonad Local is not available');
		}
		if (!(await this.ensureLease())) {
			throw new ModelError('transport', this.lastError || 'Comonad Local is not available');
		}
		let response = await this.send(method, params, timeoutMs);
		// A forgotten lease is harmless to retry: the server refused the request before running it.
		// Timeouts are never retried — a completion may have run and charging twice is worse.
		if (!response.ok && response.error.code === 'connection_closed') {
			if (await this.reconnect()) {
				response = await this.send(method, params, timeoutMs);
			}
		}
		if (!response.ok) {
			throw new RpcRemoteError(response.error.code, response.error.message, response.error.retryable);
		}
		this.lastRequestAt = Date.now();
		this.lastOkAt = this.lastRequestAt;
		return response.result as T;
	}

	private send(method: RpcRequest['method'], params: unknown, timeoutMs: number): Promise<RpcResponse> {
		return this.raw({
			protocol: PROTOCOL_VERSION,
			connectionId: this.connectionId,
			requestId: randomUUID(),
			method,
			params,
		}, timeoutMs);
	}

	private async raw(request: RpcRequest, timeoutMs = 5_000): Promise<RpcResponse> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				this.invoke(request),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('Comonad Local did not answer')), timeoutMs);
				}),
			]);
			if (!response || typeof response !== 'object') {
				throw new Error('Comonad Local returned an empty RPC response');
			}
			return response;
		} catch (error) {
			if (error instanceof RpcRemoteError) {
				throw error;
			}
			throw new ModelError('transport', error instanceof Error ? error.message : String(error));
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
		}
	}

	/** The one place the bridge crosses into another extension host; tests replace it. */
	private async invoke(request: RpcRequest): Promise<RpcResponse> {
		return vscode.commands.executeCommand<RpcResponse>('comonad.local.rpc', request);
	}
}

function splitUtf8(text: string, maxBytes: number): string[] {
	const buffer = Buffer.from(text, 'utf8');
	const chunks: string[] = [];
	let offset = 0;
	while (offset < buffer.length) {
		let end = Math.min(offset + maxBytes, buffer.length);
		while (end > offset && end < buffer.length && (buffer[end]! & 0xc0) === 0x80) {
			end -= 1;
		}
		if (end === offset) {
			end = Math.min(offset + maxBytes, buffer.length);
		}
		chunks.push(buffer.subarray(offset, end).toString('utf8'));
		offset = end;
	}
	return chunks;
}

async function mapPool(count: number, limit: number, worker: (index: number) => Promise<unknown>): Promise<void> {
	let next = 0;
	const run = async (): Promise<void> => {
		while (next < count) {
			const index = next;
			next += 1;
			await worker(index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, count) }, () => run()));
}

declare module 'cordis' {
	interface Context {
		localModelClient: LocalModelClient;
	}
}

export const localModelClientPlugin = LocalModelClient;
