// SPDX-License-Identifier: AGPL-3.0-only

/**
 * VS Code command ids the two extensions agree on. They are not part of the RPC wire: the local
 * host runs on the UI side, the workspace extension on the other, and a command is the only
 * cross-extension-host notification VS Code offers.
 */

/** Sent by `comonad-local` after `~/.comonad-local/settings.json` changed; received by `comonad`. */
export const LOCAL_CATALOG_CHANGED_COMMAND = 'comonad.remote.modelCatalogChanged';
