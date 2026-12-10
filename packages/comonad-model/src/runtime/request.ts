// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Resolved wire → transport request: the one place hooks, headers and auth compose, so
 * every protocol implementation sends the same shaped request without re-implementing
 * the layering's tail. Key material stays out of anything a log could reach.
 */
import type { ResolvedProvider } from '../config/schema';
import { applyAuth } from '../transport/auth';
import type { DelegatedAuth, TransportRequest } from '../transport/transport';
import type { InvocationContext } from '../types';

/** Build the metadata a local transport needs without ever materialising a secret here. */
function delegatedAuth(wire: ResolvedProvider): DelegatedAuth | undefined {
	if (wire.keySource !== 'delegated') {
		return undefined;
	}
	return {
		providerId: wire.providerId,
		baseURL: wire.baseURL,
		origin: wire.origin ?? 'user',
		keyEnv: wire.keyEnvNames,
		keySource: wire.keyPreference ?? 'keychain',
		auth: wire.auth,
	};
}

/**
 * Builds a POST against the provider's chat URL: body hooks run first (they may rewrite the
 * body), then header hooks see the accumulated headers, then the auth scheme applies.
 */
export function chatRequest(
	wire: ResolvedProvider,
	ctx: InvocationContext,
	body: Record<string, unknown>,
	/** A same-origin override for wires whose chat endpoint carries the model in the path. */
	url?: string,
): TransportRequest {
	for (const hook of wire.requestHooks) {
		hook(body, wire, ctx);
	}
	const headers = { ...wire.headers };
	for (const hook of wire.headerHooks) {
		hook(headers, ctx);
	}
	const authed = wire.key
		? applyAuth({ url: url ?? wire.chatURL, headers }, wire.auth, wire.key)
		: { url: url ?? wire.chatURL, headers };
	return {
		url: authed.url,
		method: 'POST',
		headers: authed.headers,
		body: JSON.stringify(body),
		signal: ctx.signal,
		ctx,
		...(delegatedAuth(wire) ? { delegatedAuth: delegatedAuth(wire) } : {}),
		stream: true,
	};
}

/**
 * Builds a GET against the provider's models URL, with the same hook and auth order.
 * A keyless instance sends no Authorization header at all: an empty bearer is rejected by
 * providers (OpenCode answers 401), while their public catalog answers a plain GET.
 */
export function modelsRequest(wire: ResolvedProvider, ctx: InvocationContext): TransportRequest {
	const headers = { ...wire.headers };
	for (const hook of wire.headerHooks) {
		hook(headers, ctx);
	}
	const authed = wire.key
		? applyAuth({ url: wire.modelsURL, headers }, wire.auth, wire.key)
		: { url: wire.modelsURL, headers };
	return {
		url: authed.url,
		method: 'GET',
		headers: authed.headers,
		signal: ctx.signal,
		ctx,
		...(delegatedAuth(wire) ? { delegatedAuth: delegatedAuth(wire) } : {}),
		stream: false,
	};
}
