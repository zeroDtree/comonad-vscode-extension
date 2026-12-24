// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A server-sent events parser over a byte stream. Spec-shaped (`event:`/`data:` fields,
 * multi-line data joined by newlines, blank-line dispatch) but forgiving: a stream that
 * ends on a complete `data:` line without its blank line still dispatches, and unknown
 * fields are ignored. `data: [DONE]` is passed through like any other payload — the
 * protocol decides what it means. Malformed JSON is the protocol's problem, not the
 * parser's; this layer only bounds the bytes.
 *
 * `idleMs` is the liveness clock for a body that stopped moving: a read that waits longer
 * throws `timeout(phase: idle)` and cancels the stream, so "quiet" and "dead" stop being
 * the same state. The consumer's own `return()` also cancels, which is what lets a
 * protocol stop at `[DONE]`/`message_stop` instead of waiting for the socket to close.
 */
import { ModelError } from '../errors';
import { DEFAULT_SSE_LIMITS, type SseLimits } from './security';
import type { SseEvent } from './transport';

/** Parses an SSE byte stream into events, one buffer at a time. */
export async function* parseSse(
	stream: ReadableStream<Uint8Array>,
	limits: SseLimits = DEFAULT_SSE_LIMITS,
	idleMs?: number,
): AsyncIterable<SseEvent> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const parts: string[] = [];
	let eventName: string | undefined;
	let data: string[] = [];
	let totalBytes = 0;

	const dispatch = (): SseEvent | undefined => {
		if (!data.length) {
			return undefined;
		}
		const event: SseEvent = { data: data.join('\n') };
		if (eventName) {
			event.event = eventName;
		}
		eventName = undefined;
		data = [];
		return event;
	};

	const feed = function* (chunk: string): Iterable<SseEvent> {
		parts.push(chunk);
		const buffer = parts.join('');
		parts.length = 0;
		const lines = buffer.split('\n');
		parts.push(lines.pop() ?? '');
		for (const raw of lines) {
			const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
			if (line === '') {
				const event = dispatch();
				if (event) {
					yield event;
				}
				continue;
			}
			if (line.startsWith(':')) {
				continue;
			}
			const colon = line.indexOf(':');
			const field = colon === -1 ? line : line.slice(0, colon);
			const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
			if (field === 'data') {
				data.push(value);
			} else if (field === 'event') {
				eventName = value;
			}
			// `id:` and `retry:` (and anything unknown) are ignored on purpose.
		}
	};

	/** One read, bounded by the idle clock when the wire declared one. */
	const read = async () => {
		if (idleMs === undefined) {
			return reader.read();
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new ModelError('timeout', `no stream data for ${idleMs}ms`, { phase: 'idle' })),
				idleMs,
			);
		});
		try {
			return await Promise.race([reader.read(), deadline]);
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
		}
	};

	try {
		for (;;) {
			const { done, value } = await read();
			if (done) {
				break;
			}
			totalBytes += value.byteLength;
			if (totalBytes > limits.maxTotalBytes) {
				throw new ModelError('protocol', `model stream exceeded ${limits.maxTotalBytes} bytes`);
			}
			for (const event of feed(decoder.decode(value, { stream: true }))) {
				if (event.data.length > limits.maxEventBytes) {
					throw new ModelError('protocol', `model stream event exceeded ${limits.maxEventBytes} bytes`);
				}
				yield event;
			}
		}
		// A trailing complete line without its dispatch blank line: forgive the missing blank.
		for (const event of feed(decoder.decode())) {
			yield event;
		}
		const pending = dispatch();
		if (pending) {
			yield pending;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
