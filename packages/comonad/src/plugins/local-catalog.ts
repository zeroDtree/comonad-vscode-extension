// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import { LOCAL_CATALOG_CHANGED_COMMAND } from '@comonad/protocol';

/**
 * The workspace half of the local catalog notification. It lives in a plugin rather than an
 * `app.ts` effect because the app context injects nothing: `ctx.log` / `ctx.model` throw
 * "cannot get property … without inject" there, and the sender's rejection is swallowed.
 */
export function localCatalog(ctx: Context): void {
	ctx.effect(() => {
		let timer: NodeJS.Timeout | undefined;
		const disposable = vscode.commands.registerCommand(
			LOCAL_CATALOG_CHANGED_COMMAND,
			(payload?: { revision?: string }) => {
				const revision = typeof payload?.revision === 'string' ? payload.revision : '';
				ctx.log.message(`local model catalog changed${revision ? ` (${revision})` : ''}`);
				if (timer) {
					clearTimeout(timer);
				}
				timer = setTimeout(() => {
					timer = undefined;
					ctx.model.invalidateLocalCatalog();
				}, 120);
			},
		);
		return () => {
			if (timer) {
				clearTimeout(timer);
			}
			disposable.dispose();
		};
	});
}

localCatalog.inject = ['model', 'log'];
