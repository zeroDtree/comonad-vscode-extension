// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { Service, type Context } from 'cordis';
import {
	HttpTransport,
	ModelError,
	type SseEvent,
	type Transport,
	type TransportRequest,
	type TransportResponse,
} from '@comonad/model';
import {
	PROTOCOL_VERSION,
	RpcRemoteError,
	type CredentialForgetParams,
	type CredentialPromptParams,
	type CredentialStatusParams,
	type CredentialStatusResult,
	type HttpNextResult,
	type RpcRequest,
	type RpcResponse,
} from '@comonad/protocol';

export type BridgeState = 'idle' | 'connecting' | 'ready' | 'degraded' | 'incompatible' | 'missing';

export interface BridgeStatus {
	state: BridgeState;
	localVersion?: string;
	error?: string;
}

/**
 * The remote side of the local model host. It turns `vscode.commands.executeCommand`
 * into a small, validated RPC client. When no helper is available, `active` stays
 * false and the normal direct `HttpTransport` is used.
 */
export class LocalBridge extends Service {
	static inject = ['host', 'log', 'settings'];

	private readonly connectionId = randomUUID();
	private state: BridgeState = 'idle';
	private localVersion: string | undefined;
	private lastError: string | undefined;
	private pending: Promise<boolean> | undefined;
	private readonly direct = new HttpTransport();
	private readonly transport: Transport;

	constructor(ctx: Context) {
		super(ctx, 'localBridge');
		this.transport = {
			send: (request) => this.send(request),
		};
		if (ctx.host.remoteName() && ctx.settings.get().modelHost !== 'direct') {
			void this.ensureReady();
		}
	}

	/** Whether requests should currently be delegated to the local extension. */
	get active(): boolean {
		return this.state === 'ready';
	}

	isRemote(): boolean {
		return Boolean(this.ctx.host.remoteName());
	}

	status(): BridgeStatus {
		return {
			state: this.state,
			...(this.localVersion ? { localVersion: this.localVersion } : {}),
			...(this.lastError ? { error: this.lastError } : {}),
		};
	}

	modelTransport(): Transport {
		return this.transport;
	}

	async ensureReady(): Promise<boolean> {
		if (!this.isRemote() || this.ctx.settings.get().modelHost === 'direct') {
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

	async call<T>(method: RpcRequest['method'], params?: unknown): Promise<T> {
		if (!(await this.ensureReady())) {
			throw new ModelError('transport', this.lastError || 'Comonad Local is not available', { retryable: true });
		}
		const response = await this.raw({
			protocol: PROTOCOL_VERSION,
			connectionId: this.connectionId,
			requestId: randomUUID(),
			method,
			params,
		});
		if (!response.ok) {
			throw new RpcRemoteError(response.error.code, response.error.message, response.error.retryable);
		}
		return response.result as T;
	}

	async credentialStatus(params: CredentialStatusParams): Promise<CredentialStatusResult> {
		return this.call<CredentialStatusResult>('credentials.status', params);
	}

	async promptStore(params: CredentialPromptParams): Promise<CredentialStatusResult> {
		return this.call<CredentialStatusResult>('credentials.prompt', params);
	}

	async forget(params: CredentialForgetParams): Promise<CredentialStatusResult> {
		return this.call<CredentialStatusResult>('credentials.forget', params);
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
			this.ctx.log.message(`local model host unavailable: ${this.lastError}`);
			return false;
		}
	}

	private async send(request: TransportRequest): Promise<TransportResponse> {
		if (!(await this.ensureReady())) {
			if (this.ctx.settings.get().modelHost === 'local') {
				throw new ModelError('transport', this.lastError || 'Comonad Local is required but unavailable', { retryable: true });
			}
			return this.direct.send(request);
		}
		const local = new LocalTransport(this);
		return local.send(request);
	}

	private async raw(request: RpcRequest): Promise<RpcResponse> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				vscode.commands.executeCommand<RpcResponse>('comonad.local.rpc', request),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('Comonad Local did not answer')), 5_000);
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
			throw new ModelError('transport', error instanceof Error ? error.message : String(error), { retryable: true });
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
		}
	}
}

/** Transport implementation that talks to `comonad.local.rpc` instead of `fetch`. */
export class LocalTransport implements Transport {
	constructor(private readonly bridge: LocalBridge) {}

	async send(request: TransportRequest): Promise<TransportResponse> {
		const started = await this.bridge.call<{ requestId: string; status: number; headers: Record<string, string> }>('http.start', {
			url: request.url,
			method: request.method,
			headers: request.headers,
			body: request.body,
			stream: request.stream === true,
			delegatedAuth: request.delegatedAuth,
		});
		const requestId = started.requestId;
		const abort = (): void => {
			void this.bridge.call('http.cancel', { requestId }).catch(() => undefined);
		};
		if (request.signal.aborted) {
			abort();
		} else {
			request.signal.addEventListener('abort', abort, { once: true });
		}
		const drain = async (): Promise<string> => {
			let text = '';
			for (;;) {
				const next = await this.bridge.call<HttpNextResult>('http.next', { requestId });
				if (next.text !== undefined) {
					text += next.text;
				}
				for (const event of next.events) {
					text += event.data;
				}
				if (next.done) {
					break;
				}
			}
			return text;
		};
		return {
			status: started.status,
			headers: started.headers,
			text: drain,
			json: async () => JSON.parse(await drain()),
			sse: async function* (this: LocalTransport): AsyncIterable<SseEvent> {
				for (;;) {
					const next = await this.bridge.call<HttpNextResult>('http.next', { requestId });
					for (const event of next.events) {
						yield { data: event.data, ...(event.event ? { event: event.event } : {}) };
					}
					if (next.done) {
						return;
					}
				}
			}.bind(this),
		};
	}
}

declare module 'cordis' {
	interface Context {
		localBridge: LocalBridge;
	}
}

export const localBridgePlugin = LocalBridge;
