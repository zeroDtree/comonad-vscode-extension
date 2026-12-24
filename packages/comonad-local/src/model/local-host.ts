// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { ModelHost, type CompleteCall, type QuietCall } from '@comonad/model-host';
import {
	HttpTransport,
	ModelError,
	type ChatRequest,
	type ChatResult,
	type InvocationContext,
	type KeyProvider,
	type ProviderEntry,
	type RuntimeStreamEvent,
} from '@comonad/model';
import type { ModelCatalogResult, ModelContextWire, ModelNextResult, ModelStartParams } from '@comonad/protocol';
import { PROTOCOL_LIMITS } from '@comonad/protocol';
import { LocalKeys, type LocalKeyPrompt } from './keys';
import { LocalModelSettings } from './settings';

interface StreamState {
	controller: AbortController;
	queue: RuntimeStreamEvent[];
	done: boolean;
	result?: ChatResult;
	error?: Error;
	waiters: Array<() => void>;
}

/**
 * The local model authority. Provider settings, keys, runtime and streaming
 * all live here; the remote extension only sees model refs and events.
 */
export class LocalModelHost {
	private readonly host: ModelHost;
	private readonly streams = new Map<string, StreamState>();
	private readonly completes = new Map<string, AbortController>();

	constructor(
		private readonly settings: LocalModelSettings,
		private readonly keys: LocalKeys,
		transport = new HttpTransport(),
	) {
		const keyProvider: KeyProvider = {
			keyFor: async (baseURL, providerId) => {
				const entry = this.settings.entries().find((row) => row.id === providerId);
				return this.keys.resolve(baseURL, this.keyEnv(entry), 'keychain');
			},
			env: (name) => process.env[name],
		};
		this.host = new ModelHost({
			entries: () => this.settings.entries(),
			keys: keyProvider,
			transport,
			log: (line) => console.log(`[comonad-local model] ${line}`),
		});
	}

	async catalog(options: { refresh?: boolean } = {}): Promise<ModelCatalogResult> {
		const catalog = await this.host.catalog(options);
		const needsKey = new Map(catalog.choices.map((choice) => [choice.id, choice.needsKey]));
		for (const [ref, profile] of Object.entries(catalog.profiles)) {
			const need = needsKey.get(ref);
			if (need !== undefined) {
				profile.needsKey = need;
			}
		}
		return catalog;
	}

	async start(params: ModelStartParams): Promise<{ streamId: string }> {
		if (this.streams.size >= PROTOCOL_LIMITS.maxConcurrentStreams) {
			throw new ModelError('invalid_request', `local host already has ${PROTOCOL_LIMITS.maxConcurrentStreams} streams`);
		}
		const streamId = randomUUID();
		const controller = new AbortController();
		const state: StreamState = {
			controller,
			queue: [],
			done: false,
			waiters: [],
		};
		this.streams.set(streamId, state);
		const ctx = this.context(params.context, controller.signal);
		const request: ChatRequest = {
			model: params.model,
			messages: params.messages,
			tools: params.tools,
			options: params.options,
			ctx,
			onEvent: (event) => {
				if (state.queue.length >= PROTOCOL_LIMITS.maxQueueEvents) {
					state.error = new ModelError('transport', `stream queue exceeds ${PROTOCOL_LIMITS.maxQueueEvents} events`);
					state.done = true;
					controller.abort();
					this.notify(state);
					return;
				}
				state.queue.push(event);
				this.notify(state);
			},
		};
		void this.host.chat(request)
			.then((result) => {
				state.result = result;
				state.done = true;
			})
			.catch((error: unknown) => {
				state.error = error instanceof Error ? error : new Error(String(error));
				state.done = true;
			})
			.finally(() => this.notify(state));
		return { streamId };
	}

	async next(streamId: string, waitMs: number = PROTOCOL_LIMITS.waitMs): Promise<ModelNextResult> {
		const state = this.streams.get(streamId);
		if (!state) {
			throw new ModelError('invalid_request', `unknown model stream ${streamId}`);
		}
		const deadline = Date.now() + Math.min(waitMs, PROTOCOL_LIMITS.waitMs);
		while (!state.queue.length && !state.done) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				break;
			}
			await this.wait(state, remaining);
		}
		if (state.error) {
			throw state.error;
		}
		const events: RuntimeStreamEvent[] = [];
		let bytes = 0;
		while (state.queue.length && events.length < PROTOCOL_LIMITS.maxBatchEvents) {
			const event = state.queue[0]!;
			const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
			if (events.length && bytes + size > PROTOCOL_LIMITS.maxBatchBytes) {
				break;
			}
			state.queue.shift();
			events.push(event);
			bytes += size;
		}
		const done = state.done && state.queue.length === 0;
		const result = done ? state.result : undefined;
		if (done) {
			this.streams.delete(streamId);
		}
		return { events, done, ...(result ? { result } : {}) };
	}

	async cancel(streamId: string): Promise<void> {
		const complete = this.completes.get(streamId);
		if (complete) {
			complete.abort();
			this.completes.delete(streamId);
			return;
		}
		const state = this.streams.get(streamId);
		if (!state) {
			return;
		}
		state.controller.abort();
		state.done = true;
		this.notify(state);
		this.streams.delete(streamId);
	}

	async complete(call: CompleteCall): Promise<string> {
		return this.runComplete(call.ctx.requestId, call.ctx.signal, (signal) =>
			this.host.complete({ ...call, ctx: { ...call.ctx, signal } }),
		);
	}

	async completeQuiet(call: QuietCall): Promise<string> {
		return this.runComplete(call.ctx.requestId, call.ctx.signal, (signal) =>
			this.host.completeQuiet({ ...call, ctx: { ...call.ctx, signal } }),
		);
	}

	probe(providerId: string) {
		return this.host.probe(providerId);
	}

	probeEntry(entry: ProviderEntry) {
		return this.host.probeEntry(entry);
	}

	async keyStatusFor(base: string, providerId?: string) {
		const entry = providerId ? this.settings.entries().find((row) => row.id === providerId) : undefined;
		return this.keys.status(base, this.keyEnv(entry), entry?.keySource ?? 'keychain');
	}

	async keyStatus(base: string, providerId: string) {
		const entry = this.settings.entries().find((row) => row.id === providerId);
		return this.keys.status(base, this.keyEnv(entry), entry?.keySource ?? 'keychain');
	}

	async promptKey(base: string, providerId: string, label: string, prompt: LocalKeyPrompt) {
		const entry = this.settings.entries().find((row) => row.id === providerId);
		return this.keys.promptStore({
			base,
			providerId,
			label,
			keyEnv: this.keyEnv(entry),
			preferred: entry?.keySource ?? 'keychain',
		}, prompt);
	}

	async forgetKey(base: string, providerId: string) {
		const entry = this.settings.entries().find((row) => row.id === providerId);
		return this.keys.forget(base, this.keyEnv(entry), entry?.keySource ?? 'keychain');
	}

	dispose(): void {
		for (const state of this.streams.values()) {
			state.controller.abort();
		}
		this.streams.clear();
		for (const controller of this.completes.values()) {
			controller.abort();
		}
		this.completes.clear();
	}

	private async runComplete(requestId: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<string>): Promise<string> {
		const controller = new AbortController();
		const abort = (): void => controller.abort();
		if (signal.aborted) {
			controller.abort();
		} else {
			signal.addEventListener('abort', abort, { once: true });
		}
		this.completes.set(requestId, controller);
		try {
			return await run(controller.signal);
		} finally {
			signal.removeEventListener('abort', abort);
			this.completes.delete(requestId);
		}
	}

	private context(context: ModelContextWire, signal: AbortSignal): InvocationContext {
		return {
			conversationId: context.conversationId,
			turnId: context.turnId,
			requestId: context.requestId,
			...(context.attributes ? { attributes: context.attributes } : {}),
			signal,
		};
	}

	private keyEnv(entry: ProviderEntry | undefined): string[] {
		const value = entry?.keyEnv;
		if (Array.isArray(value)) {
			return value;
		}
		return typeof value === 'string' ? [value] : [];
	}

	private notify(state: StreamState): void {
		const waiters = state.waiters.splice(0);
		for (const wake of waiters) {
			wake();
		}
	}

	private wait(state: StreamState, ms: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			state.waiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}
