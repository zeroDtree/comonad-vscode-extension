// SPDX-License-Identifier: AGPL-3.0-only
/** The contract version. Any incompatible change bumps this integer. */
export const PROTOCOL_VERSION = 1 as const;

export const CAPABILITIES = ['http.v1', 'sse.v1', 'credentials.v1'] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Hard limits shared by both ends; the local host is the final enforcer. */
export const PROTOCOL_LIMITS = {
	/** Maximum request/response body in bytes. */
	maxBodyBytes: 8 * 1024 * 1024,
	/** Maximum bytes in one http.next batch. */
	maxBatchBytes: 64 * 1024,
	/** Maximum SSE events in one http.next batch. */
	maxBatchEvents: 64,
	/** Maximum bytes of one SSE event. */
	maxEventBytes: 1024 * 1024,
	/** Maximum total bytes of one streamed response. */
	maxStreamBytes: 64 * 1024 * 1024,
	/** How long http.next may wait for data before returning an empty batch. */
	waitMs: 75,
	/** Maximum queued events per stream before reading stops (backpressure). */
	maxQueueEvents: 1024,
	/** Maximum concurrent HTTP requests per connection. */
	maxConcurrentRequests: 8,
	/** Maximum lifetime of one HTTP request. */
	maxRequestMs: 10 * 60 * 1000,
} as const;

/** The hello payload sent by the workspace extension. */
export interface HelloParams {
	clientVersion: string;
	/** Remote workspace identity, e.g. a vscode-remote URI. Used for workspace-scoped credentials only. */
	workspace?: string;
}

/** The hello response returned by the local host. */
export interface HelloResult {
	protocol: typeof PROTOCOL_VERSION;
	localVersion: string;
	connectionId: string;
	capabilities: Capability[];
	maxBodyBytes: number;
	maxBatchBytes: number;
	maxBatchEvents: number;
	waitMs: number;
}

export function hasCapability(result: Pick<HelloResult, 'capabilities'>, capability: Capability): boolean {
	return result.capabilities.includes(capability);
}
