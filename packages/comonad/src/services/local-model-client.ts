// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { Service, type Context } from 'cordis';
import { ModelError, type ChatRequest, type ChatResult, type RuntimeStreamEvent } from '@comonad/model';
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
}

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

	constructor(ctx: Context) {
		super(ctx, 'localModelClient');
		if (ctx.host.remoteName() || vscode.extensions.getExtension('zeroDtree.comonad-local')) {
			void this.ensureReady();
		}
	}

	get active(): boolean {
		return this.state === 'ready';
	}

	status(): LocalModelStatus {
		return {
			state: this.state,
			...(this.localVersion ? { localVersion: this.localVersion } : {}),
			...(this.lastError ? { error: this.lastError } : {}),
		};
	}

	async ensureReady(): Promise<boolean> {
		if (!this.ctx.host.remoteName() && !vscode.extensions.getExtension('zeroDtree.comonad-local')) {
			this.state = 'idle';
			return false;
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
		const payload = JSON.stringify({
			model: request.model,
			messages: request.messages,
			tools: request.tools,
			options: request.options,
			context,
		} satisfies ModelStartParams);
		let streamId: string;
		if (Buffer.byteLength(payload, 'utf8') > PROTOCOL_LIMITS.maxChunkBytes) {
			const opened = await this.call<{ bufferId: string }>('model.open', {});
			const chunks = splitUtf8(payload, PROTOCOL_LIMITS.maxChunkBytes);
			for (let index = 0; index < chunks.length; index += 1) {
				await this.call('model.chunk', { bufferId: opened.bufferId, index, data: chunks[index] });
			}
			streamId = (await this.call<{ streamId: string }>('model.start', {
				model: request.model,
				messages: [],
				tools: [],
				context,
				bufferId: opened.bufferId,
			})).streamId;
		} else {
			streamId = (await this.call<{ streamId: string }>('model.start', JSON.parse(payload))).streamId;
		}
		const abort = (): void => {
			void this.call('model.cancel', { streamId }).catch(() => undefined);
		};
		if (request.ctx.signal.aborted) {
			abort();
		} else {
			request.ctx.signal.addEventListener('abort', abort, { once: true });
		}
		for (;;) {
			const next = await this.call<ModelNextResult>('model.next', { streamId });
			for (const event of next.events) {
				request.onEvent?.(event as RuntimeStreamEvent);
			}
			if (next.error) {
				throw new ModelError('transport', next.error.message, { retryable: next.error.retryable });
			}
			if (next.done) {
				request.ctx.signal.removeEventListener('abort', abort);
				if (next.result) {
					return next.result;
				}
				throw new ModelError('transport', 'local model stream ended without a result');
			}
		}
	}

	async complete(params: ModelCompleteParams): Promise<string> {
		const result = await this.call<{ text: string }>('model.complete', params, PROTOCOL_LIMITS.maxRequestMs);
		return result.text;
	}

	async completeQuiet(params: ModelCompleteQuietParams): Promise<string> {
		const result = await this.call<{ text: string }>('model.completeQuiet', params, PROTOCOL_LIMITS.maxRequestMs);
		return result.text;
	}

	async dispose(): Promise<void> {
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
				this.state = response.error.code === 'protocol_mismatch' ? 'incompatible' : 'missing';
				this.lastError = response.error.message;
				return false;
			}
			const result = response.result as { protocol?: number; localVersion?: string };
			if (result.protocol !== PROTOCOL_VERSION) {
				this.state = 'incompatible';
				this.lastError = `local protocol ${String(result.protocol)} does not match ${PROTOCOL_VERSION}`;
				return false;
			}
			this.state = 'ready';
			this.localVersion = result.localVersion;
			this.lastError = undefined;
			this.ctx.log.message(`local model host connected: ${result.localVersion ?? 'unknown version'}`);
			return true;
		} catch (error) {
			this.state = 'missing';
			this.lastError = error instanceof Error ? error.message : String(error);
			return false;
		}
	}

	private async call<T>(method: RpcRequest['method'], params?: unknown, timeoutMs = 5_000): Promise<T> {
		if (!(await this.ensureReady())) {
			throw new ModelError('transport', this.lastError || 'Comonad Local is not available');
		}
		const response = await this.raw({
			protocol: PROTOCOL_VERSION,
			connectionId: this.connectionId,
			requestId: randomUUID(),
			method,
			params,
		}, timeoutMs);
		if (!response.ok) {
			throw new RpcRemoteError(response.error.code, response.error.message, response.error.retryable);
		}
		return response.result as T;
	}

	private async raw(request: RpcRequest, timeoutMs = 5_000): Promise<RpcResponse> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				vscode.commands.executeCommand<RpcResponse>('comonad.local.rpc', request),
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
}

function splitUtf8(text: string, maxBytes: number): string[] {
	const chunks: string[] = [];
	let current = '';
	let bytes = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, 'utf8');
		if (bytes + size > maxBytes && current) {
			chunks.push(current);
			current = '';
			bytes = 0;
		}
		current += char;
		bytes += size;
	}
	if (current) {
		chunks.push(current);
	}
	return chunks;
}

declare module 'cordis' {
	interface Context {
		localModelClient: LocalModelClient;
	}
}

export const localModelClientPlugin = LocalModelClient;
