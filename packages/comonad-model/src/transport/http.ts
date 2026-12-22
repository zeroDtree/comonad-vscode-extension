// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The fetch-based transport. Redirects are refused outright: a 3xx must never carry an
 * Authorization header (or a query key) to a host the user did not configure. Abort and
 * timeout surface as ModelError codes so no caller has to read a DOMException.
 *
 * Liveness starts here: `connectMs` bounds the wait for response headers, `idleMs` bounds
 * the gap between body chunks. Both abort the transport's own controller, never the
 * caller's signal — a deadline is a `timeout`, only the caller can cause `aborted`.
 */
import { ModelError, toTransportError } from '../errors';
import { parseSse } from './sse';
import { DEFAULT_SSE_LIMITS, type SseLimits } from './security';
import type { SseEvent, Transport, TransportRequest, TransportResponse } from './transport';

export class HttpTransport implements Transport {
	constructor(private readonly limits: SseLimits = DEFAULT_SSE_LIMITS) {}

	async send(request: TransportRequest): Promise<TransportResponse> {
		const controller = new AbortController();
		const forward = () => controller.abort(request.signal.reason);
		const listening = !request.signal.aborted;
		if (listening) {
			request.signal.addEventListener('abort', forward, { once: true });
		} else {
			forward();
		}
		const cleanup = (): void => {
			if (listening) {
				request.signal.removeEventListener('abort', forward);
			}
		};
		const connectMs = request.timeouts?.connectMs;
		let timedOut = false;
		const timer =
			connectMs === undefined
				? undefined
				: setTimeout(() => {
						timedOut = true;
						controller.abort();
					}, connectMs);
		let response: Response;
		try {
			response = await fetch(request.url, {
				method: request.method,
				headers: request.headers,
				body: request.body,
				signal: controller.signal,
				redirect: 'error',
			});
		} catch (error) {
			cleanup();
			if (timedOut) {
				throw new ModelError('timeout', `no response headers within ${connectMs}ms`, {
					phase: 'connect',
					cause: error,
				});
			}
			throw this.normalize(error, request);
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
		}
		// The user's signal keeps reaching the body: a Stop while tokens stream aborts the fetch,
		// not just the reader. The listener lives until the body is consumed (cleanup below).
		const headers: Record<string, string> = {};
		response.headers.forEach((value, name) => {
			headers[name.toLowerCase()] = value;
		});
		const limits = this.limits;
		return {
			status: response.status,
			headers,
			text: () =>
				response
					.text()
					.catch(() => '')
					.finally(cleanup),
			json: async () => {
				try {
					return await response.json();
				} catch (error) {
					throw new ModelError('protocol', 'model response was not JSON', { cause: error });
				} finally {
					cleanup();
				}
			},
			sse(): AsyncIterable<SseEvent> {
				if (!response.body) {
					cleanup();
					throw new ModelError('protocol', 'model response had no body');
				}
				const events = parseSse(response.body, limits, request.timeouts?.idleMs);
				return (async function* (): AsyncIterable<SseEvent> {
					try {
						yield* events;
					} finally {
						cleanup();
					}
				})();
			},
		};
	}

	/** Abort and timeout keep their own codes; anything else fetch threw is a transport failure. */
	private normalize(error: unknown, request: TransportRequest): ModelError {
		if (error instanceof ModelError) {
			return error;
		}
		const name = error instanceof Error ? error.name : '';
		if (name === 'TimeoutError') {
			return new ModelError('timeout', 'model request timed out', { cause: error });
		}
		if (request.signal.aborted || name === 'AbortError') {
			return new ModelError('aborted', 'model request aborted', { cause: error });
		}
		return toTransportError(error);
	}
}
