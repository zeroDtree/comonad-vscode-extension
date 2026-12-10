// SPDX-License-Identifier: AGPL-3.0-only
import type { Capability } from './capabilities';

/** A serialisable description of how a provider authenticates. */
export type AuthDescriptor =
	| { kind: 'bearer' }
	| { kind: 'header'; name: string }
	| { kind: 'query'; name: string };

/** Everything the local host needs to inject a credential without receiving the secret from remote. */
export interface DelegatedAuth {
	providerId: string;
	baseURL: string;
	origin: 'user' | 'workspace';
	/** Workspace identity used to namespace workspace-scoped secrets. */
	workspace?: string;
	keyEnv: string[];
	keySource: 'keychain' | 'env';
	auth: AuthDescriptor;
}

export interface HttpStartParams {
	url: string;
	method: 'GET' | 'POST';
	headers: Record<string, string>;
	body?: string;
	stream?: boolean;
	timeoutMs?: number;
	delegatedAuth?: DelegatedAuth;
}

export interface HttpStartResult {
	requestId: string;
	status: number;
	headers: Record<string, string>;
}

export interface SseEventData {
	event?: string;
	data: string;
}

export interface HttpNextParams {
	requestId: string;
	/** Server-side long-poll wait, bounded by the hello waitMs. */
	waitMs?: number;
	maxEvents?: number;
	maxBytes?: number;
}

export interface HttpNextResult {
	events: SseEventData[];
	/** Present for non-streaming responses; mutually exclusive with `events`. */
	text?: string;
	done: boolean;
}

export interface HttpCancelParams {
	requestId: string;
}

export interface HttpReleaseParams {
	requestId: string;
}

export interface CredentialStatusParams {
	base: string;
	scope: 'user' | 'workspace';
	workspace?: string;
	providerId: string;
	keyEnv: string[];
	preferred: 'keychain' | 'env';
}

export interface CredentialStatusResult {
	stored: boolean;
	storedScope: 'user' | 'workspace' | 'none';
	env: boolean;
	envName?: string;
	source: 'stored' | 'env' | 'none';
}

export interface CredentialPromptParams {
	base: string;
	scope: 'user' | 'workspace';
	workspace?: string;
	providerId: string;
	/** Human-readable provider name shown in the local input box. */
	label?: string;
}

export interface CredentialForgetParams {
	base: string;
	scope: 'user' | 'workspace';
	workspace?: string;
	providerId: string;
}

export interface BridgePingResult {
	ok: true;
	protocol: 1;
	localVersion?: string;
	capabilities?: Capability[];
}
