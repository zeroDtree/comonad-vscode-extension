// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import type { SseEvent, Transport, TransportRequest, TransportResponse } from '@comonad/model';
import { applyAuth, HttpTransport } from '@comonad/model';
import { PROTOCOL_LIMITS } from '@comonad/protocol';
import type {
	CredentialStatusParams,
	DelegatedAuth,
	HttpNextParams,
	HttpNextResult,
	HttpStartParams,
	HttpStartResult,
	SseEventData,
} from '@comonad/protocol';
import { CredentialStore } from './credential-store';

interface StreamState {
	connectionId: string;
	controller: AbortController;
	response?: TransportResponse;
	iterator?: AsyncIterator<SseEvent>;
	queue: SseEventData[];
	done: boolean;
	error?: Error;
	textPromise?: Promise<string>;
	reading?: Promise<void>;
	waiters: Array<() => void>;
	totalBytes: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The local half of the HTTP transport. It owns fetch, auth injection and the
 * bounded SSE queue. Remote callers only receive status/headers and batches of
 * events; secrets never cross the RPC boundary.
 */
export class HttpHost {
	private readonly states = new Map<string, StreamState>();

	constructor(
		private readonly credentials: CredentialStore,
		private readonly transport: Transport = new HttpTransport(),
	) {}

	async start(params: HttpStartParams, connectionId: string): Promise<HttpStartResult> {
		if (this.states.size >= PROTOCOL_LIMITS.maxConcurrentRequests) {
			throw new Error(`at most ${PROTOCOL_LIMITS.maxConcurrentRequests} concurrent requests`);
		}
		const state: StreamState = {
			connectionId,
			controller: new AbortController(),
			queue: [],
			done: false,
			waiters: [],
			totalBytes: 0,
		};
		const requestId = randomUUID();
		this.states.set(requestId, state);
		try {
			const request = await this.prepareRequest(params, requestId, state.controller.signal);
			const response = await this.transport.send(request);
			state.response = response;
			if (!params.stream) {
				state.textPromise = response.text();
			} else {
				state.iterator = response.sse()[Symbol.asyncIterator]();
			}
			return { requestId, status: response.status, headers: response.headers };
		} catch (error) {
			this.states.delete(requestId);
			throw this.asError(error);
		}
	}

	async next(params: HttpNextParams): Promise<HttpNextResult> {
		const state = this.requireState(params.requestId);
		if (!state.response) {
			throw new Error('http request has no response');
		}
		if (!state.iterator) {
			const text = await (state.textPromise ?? state.response.text());
			return { events: [], text, done: true };
		}
		const maxEvents = Math.max(1, Math.min(params.maxEvents ?? PROTOCOL_LIMITS.maxBatchEvents, PROTOCOL_LIMITS.maxBatchEvents));
		const maxBytes = Math.max(1, Math.min(params.maxBytes ?? PROTOCOL_LIMITS.maxBatchBytes, PROTOCOL_LIMITS.maxBatchBytes));
		const waitMs = Math.max(0, Math.min(params.waitMs ?? PROTOCOL_LIMITS.waitMs, PROTOCOL_LIMITS.waitMs));
		const events: SseEventData[] = [];
		let bytes = 0;
		const deadline = Date.now() + waitMs;
		while (events.length < maxEvents && bytes < maxBytes) {
			if (state.queue.length) {
				const event = state.queue.shift()!;
				events.push(event);
				bytes += Buffer.byteLength(event.data, 'utf8');
				continue;
			}
			if (state.error) {
				throw state.error;
			}
			if (state.done) {
				break;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				break;
			}
			await Promise.race([this.pullOne(state), sleep(remaining)]);
		}
		return { events, done: state.done && state.queue.length === 0 };
	}

	async cancel(requestId: string): Promise<void> {
		const state = this.states.get(requestId);
		if (!state) {
			return;
		}
		state.done = true;
		state.controller.abort();
		try {
			await state.iterator?.return?.();
		} catch {
			// The response may already be closed.
		}
		this.notify(state);
	}

	async release(requestId: string): Promise<void> {
		const state = this.states.get(requestId);
		if (!state) {
			return;
		}
		await this.cancel(requestId);
		this.states.delete(requestId);
	}

	cancelConnection(connectionId: string): void {
		for (const [requestId, state] of this.states) {
			if (state.connectionId === connectionId) {
				void this.cancel(requestId);
				this.states.delete(requestId);
			}
		}
	}

	dispose(): void {
		for (const state of this.states.values()) {
			state.controller.abort();
			state.done = true;
			this.notify(state);
		}
		this.states.clear();
	}

	private async prepareRequest(params: HttpStartParams, requestId: string, signal: AbortSignal): Promise<TransportRequest> {
		let url = params.url;
		const headers = { ...params.headers };
		// A remote caller must not be able to pass a secret in headers under the
		// delegation path; auth is injected here from local SecretStorage.
		if (params.delegatedAuth) {
			const auth = params.delegatedAuth;
			const statusParams: CredentialStatusParams = {
				base: auth.baseURL,
				scope: auth.origin,
				workspace: auth.workspace,
				providerId: auth.providerId,
				keyEnv: auth.keyEnv,
				preferred: auth.keySource,
			};
			const credential = await this.credentials.resolve(statusParams);
			if (!credential.key) {
				throw new Error('missing_key');
			}
			for (const [name] of Object.entries(headers)) {
				if (name.toLowerCase() === 'authorization') {
					delete headers[name];
				}
			}
			const authed = applyAuth({ url, headers }, auth.auth, credential.key);
			url = authed.url;
			Object.assign(headers, authed.headers);
		}
		return {
			url,
			method: params.method,
			headers,
			body: params.body,
			signal,
			ctx: {
				conversationId: 'comonad-local',
				turnId: 'comonad-local:0',
				requestId,
				signal,
			},
			stream: params.stream,
		};
	}

	private async pullOne(state: StreamState): Promise<void> {
		if (state.reading || !state.iterator || state.done) {
			await state.reading;
			return;
		}
		state.reading = (async () => {
			try {
				const result = await state.iterator!.next();
				if (result.done) {
					state.done = true;
				} else {
					const event = result.value;
					const size = Buffer.byteLength(event.data, 'utf8');
					if (size > PROTOCOL_LIMITS.maxEventBytes) {
						state.error = new Error(`SSE event exceeds ${PROTOCOL_LIMITS.maxEventBytes} bytes`);
						state.done = true;
					} else {
						state.totalBytes += size;
						if (state.totalBytes > PROTOCOL_LIMITS.maxStreamBytes) {
							state.error = new Error(`stream exceeds ${PROTOCOL_LIMITS.maxStreamBytes} bytes`);
							state.done = true;
						} else {
							state.queue.push({ ...(event.event ? { event: event.event } : {}), data: event.data });
						}
					}
				}
			} catch (error) {
				state.error = this.asError(error);
				state.done = true;
			} finally {
				state.reading = undefined;
				this.notify(state);
			}
		})();
		await state.reading;
	}

	private notify(state: StreamState): void {
		const waiters = state.waiters.splice(0);
		for (const wake of waiters) {
			wake();
		}
	}

	private requireState(requestId: string): StreamState {
		const state = this.states.get(requestId);
		if (!state) {
			throw new Error(`unknown request ${requestId}`);
		}
		return state;
	}

	private asError(error: unknown): Error {
		return error instanceof Error ? error : new Error(String(error));
	}
}
