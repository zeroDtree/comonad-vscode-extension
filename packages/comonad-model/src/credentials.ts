// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { normalizeEndpoint } from './transport/security';

/**
 * The user-scoped secret id for one provider endpoint. Two instances on the same endpoint share
 * one key. Hashed so a URL with a query does not become a huge keychain label.
 */
export function providerSecretKey(base: string | undefined): string {
	const identity = normalizeEndpoint(base ?? '');
	return identity ? `comonad.key.provider.${createHash('sha256').update(identity).digest('hex')}` : '';
}

/** The workspace-scoped secret id for one endpoint; a workspace key wins over the user key. */
export function workspaceProviderSecretKey(workspace: string, base: string | undefined): string {
	const identity = normalizeEndpoint(base ?? '');
	if (!identity || !workspace.trim()) {
		return '';
	}
	const scope = createHash('sha256').update(workspace).digest('hex');
	const endpoint = createHash('sha256').update(identity).digest('hex');
	return `comonad.key.workspace.${scope}.${endpoint}`;
}
