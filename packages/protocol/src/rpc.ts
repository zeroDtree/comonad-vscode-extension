// SPDX-License-Identifier: AGPL-3.0-only
import type { PROTOCOL_VERSION } from './capabilities';

export type RpcMethod =
	| 'bridge.hello'
	| 'bridge.ping'
	| 'bridge.close'
	| 'model.catalog'
	| 'model.open'
	| 'model.chunk'
	| 'model.start'
	| 'model.next'
	| 'model.cancel'
	| 'model.complete'
	| 'model.completeQuiet';

export type RpcErrorCode =
	| 'invalid_request'
	| 'protocol_mismatch'
	| 'method_not_found'
	| 'connection_closed'
	| 'model_unavailable'
	| 'missing_key'
	| 'request_limit'
	| 'stream_limit_exceeded'
	| 'aborted'
	| 'timeout'
	| 'transport'
	| 'internal';

export interface RpcRequest<M extends RpcMethod = RpcMethod, P = unknown> {
	protocol: typeof PROTOCOL_VERSION;
	connectionId: string;
	requestId: string;
	method: M;
	params?: P;
}

export interface RpcError {
	code: RpcErrorCode;
	message: string;
	retryable?: boolean;
}

export interface RpcSuccess<R = unknown> {
	protocol: typeof PROTOCOL_VERSION;
	requestId: string;
	ok: true;
	result: R;
}

export interface RpcFailure {
	protocol: typeof PROTOCOL_VERSION;
	requestId: string;
	ok: false;
	error: RpcError;
}

export type RpcResponse<R = unknown> = RpcSuccess<R> | RpcFailure;

export class RpcRemoteError extends Error {
	constructor(
		readonly code: RpcErrorCode,
		message: string,
		readonly retryable = false,
	) {
		super(message);
		this.name = 'RpcRemoteError';
	}
}
