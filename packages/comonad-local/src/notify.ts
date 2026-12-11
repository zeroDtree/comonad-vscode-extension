// SPDX-License-Identifier: AGPL-3.0-only
import * as vscode from 'vscode';
import { LOCAL_CATALOG_CHANGED_COMMAND } from '@comonad/protocol';

let sink: ((line: string) => void) | undefined;

/** Route delivery failures somewhere visible (the Comonad Local output channel). */
export function setCatalogNotifyLog(write: (line: string) => void): void {
	sink = write;
}

/**
 * Tell the workspace extension (the other extension host of this window) that the local provider
 * set moved. Fire-and-forget: an older remote has no such command, and a window that is closing is
 * not an error either — the remote's next catalog read is the fallback. A rejection is logged so a
 * broken receiver is visible instead of silently degrading.
 */
export function notifyRemoteCatalogChanged(revision?: string): void {
	void vscode.commands
		.executeCommand(LOCAL_CATALOG_CHANGED_COMMAND, revision ? { revision } : undefined)
		.then(undefined, (error) => {
			sink?.(`local catalog notification failed: ${error instanceof Error ? error.message : String(error)}`);
		});
}
