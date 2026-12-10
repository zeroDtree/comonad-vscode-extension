// SPDX-License-Identifier: AGPL-3.0-only
import { PROTOCOL_LIMITS, PROTOCOL_VERSION } from './capabilities';
import type { RpcFailure, RpcMethod, RpcRequest } from './rpc';

const METHODS: readonly RpcMethod[] = [
	'bridge.hello',
	'bridge.ping',
	'bridge.close',
	'http.start',
	'http.next',
	'http.cancel',
	'http.release',
	'credentials.status',
	'credentials.prompt',
	'credentials.forget',
];

export function isRpcMethod(value: unknown): value is RpcMethod {
	return typeof value === 'string' && (METHODS as readonly string[]).includes(value);
}

export function isRpcRequest(value: unknown): value is RpcRequest {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const candidate = value as Partial<RpcRequest>;
	return (
		candidate.protocol === PROTOCOL_VERSION &&
		typeof candidate.connectionId === 'string' &&
		candidate.connectionId.length > 0 &&
		typeof candidate.requestId === 'string' &&
		candidate.requestId.length > 0 &&
		isRpcMethod(candidate.method)
	);
}

export function bodyBytes(body: string | undefined): number {
	return body ? Buffer.byteLength(body, 'utf8') : 0;
}

export function validateBodySize(body: string | undefined): RpcFailure['error'] | undefined {
	if (bodyBytes(body) > PROTOCOL_LIMITS.maxBodyBytes) {
		return {
			code: 'request_limit',
			message: `request body exceeds ${PROTOCOL_LIMITS.maxBodyBytes} bytes`,
		};
	}
	return undefined;
}

export function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === 'http:' || url.protocol === 'https:';
	} catch {
		return false;
	}
}

export function protocolMismatch(): RpcFailure['error'] {
	return {
		code: 'protocol_mismatch',
		message: `protocol ${PROTOCOL_VERSION} required`,
	};
}
