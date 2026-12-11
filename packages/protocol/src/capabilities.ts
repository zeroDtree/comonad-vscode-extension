// SPDX-License-Identifier: AGPL-3.0-only
/** The contract version. Any incompatible change bumps this integer. */
export const PROTOCOL_VERSION = 2 as const;

export const CAPABILITIES = ['model.v1', 'model.streaming', 'model.complete'] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Hard limits shared by both ends; the local host is the final enforcer. */
export const PROTOCOL_LIMITS = {
	/** Maximum request payload in bytes. */
	maxBodyBytes: 16 * 1024 * 1024,
	/** Maximum bytes in one model.next batch. */
	maxBatchBytes: 64 * 1024,
	/** Maximum stream events in one model.next batch. */
	maxBatchEvents: 64,
	/** Maximum bytes of one streamed event. */
	maxEventBytes: 1024 * 1024,
	/** Maximum total bytes of one streamed response. */
	maxStreamBytes: 64 * 1024 * 1024,
	/**
	 * How long model.next may wait for data before returning an empty batch. The local host wakes as
	 * soon as an event arrives, so a longer wait does not add first-token latency; it only turns the
	 * 13-a-second command-bridge poll into one request per second.
	 */
	waitMs: 1_000,
	/** Maximum queued events per stream before reading stops (backpressure). */
	maxQueueEvents: 1024,
	/** Maximum concurrent model streams per connection. */
	maxConcurrentStreams: 8,
	/** Maximum lifetime of one model request. */
	maxRequestMs: 10 * 60 * 1000,
	/** One chunk of a large model.start payload. */
	maxChunkBytes: 256 * 1024,
} as const;

/** The hello payload sent by the workspace extension. */
export interface HelloParams {
	clientVersion: string;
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
