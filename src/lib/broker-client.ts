// SPDX-License-Identifier: AGPL-3.0-only
import { connect, type Socket } from 'node:net';
import type { BrokerExecRequest, BrokerHandle, BrokerResponse } from './broker-protocol';
import type { RunResult } from './sandbox';

/**
 * The client side of the broker, used by a Comonad running inside a sandbox. It cannot apply an OS
 * sandbox itself; it asks the unsandboxed extension host to do so and streams the result back.
 */

export class BrokerError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = 'BrokerError';
	}
}

/** The endpoint the outer test shell exported, if this process is a brokered child. */
export function brokerFromEnv(env: NodeJS.ProcessEnv = process.env): BrokerHandle | undefined {
	const socket = env.COMONAD_BROKER_SOCKET?.trim();
	const token = env.COMONAD_BROKER_TOKEN?.trim();
	return socket && token ? { socket, token } : undefined;
}

/**
 * Runs one command through the broker. The broker enforces the capability; this function only
 * transports the request and mirrors the exit status, output and cancellation.
 */
export function runBrokerExec(
	broker: BrokerHandle,
	request: BrokerExecRequest,
	signal?: AbortSignal,
): Promise<RunResult> {
	return new Promise<RunResult>((resolve, reject) => {
		let stdout = '';
		let stderr = '';
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let buffer = '';
		let timer: NodeJS.Timeout | undefined;
		let drain: NodeJS.Timeout | undefined;
		const socket: Socket = connect(broker.socket);
		const finish = (result: RunResult): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			clearTimeout(drain);
			signal?.removeEventListener('abort', onAbort);
			socket.destroy();
			resolve(result);
		};
		const fail = (error: Error): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			clearTimeout(drain);
			signal?.removeEventListener('abort', onAbort);
			socket.destroy();
			reject(error);
		};
		const cancel = (why: 'timeout' | 'abort'): void => {
			if (settled) {
				return;
			}
			if (why === 'timeout') {
				timedOut = true;
			} else {
				aborted = true;
			}
			if (!socket.destroyed) {
				socket.write(`${JSON.stringify({ type: 'cancel' })}\n`);
			}
			// A broker that dies without answering must not hold the turn forever.
			drain = setTimeout(() => finish({ code: 1, stdout, stderr, timedOut, aborted }), 2_000);
		};
		const onAbort = (): void => cancel('abort');
		socket.setEncoding('utf8');
		socket.on('connect', () => {
			socket.write(`${JSON.stringify({ type: 'auth', token: broker.token })}\n`);
		});
		socket.on('data', (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const end = buffer.indexOf('\n');
				if (end < 0) {
					break;
				}
				const line = buffer.slice(0, end).trim();
				buffer = buffer.slice(end + 1);
				if (!line) {
					continue;
				}
				let message: BrokerResponse;
				try {
					message = JSON.parse(line) as BrokerResponse;
				} catch {
					fail(new BrokerError('BrokerRequestInvalid', 'broker sent invalid JSON'));
					return;
				}
				if (message.type === 'ready') {
					socket.write(`${JSON.stringify(request)}\n`);
					if (request.timeoutMs && request.timeoutMs > 0) {
						timer = setTimeout(() => cancel('timeout'), request.timeoutMs + 5_000);
						timer.unref();
					}
				} else if (message.type === 'stdout') {
					stdout += message.data;
				} else if (message.type === 'stderr') {
					stderr += message.data;
				} else if (message.type === 'exit') {
					finish({
						code: message.code,
						stdout,
						stderr,
						timedOut: Boolean(message.timedOut) || timedOut,
						aborted: Boolean(message.aborted) || aborted,
					});
				} else if (message.type === 'error') {
					fail(new BrokerError(message.code, message.message));
				}
			}
		});
		socket.on('error', (error) => fail(error));
		socket.on('close', () => {
			if (!settled) {
				finish({ code: 1, stdout, stderr, timedOut, aborted });
			}
		});
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}
