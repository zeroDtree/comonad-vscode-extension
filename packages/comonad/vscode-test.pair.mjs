// SPDX-License-Identifier: AGPL-3.0-only
// Run the host suite with both the workspace extension and the local UI counterpart loaded.
// This exercises command routing in one extension host; real Remote-SSH validation stays manual.
import base from './.vscode-test.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(packageDir, '..', '..');

export default {
	...base,
	extensionDevelopmentPath: [packageDir, join(repo, 'packages', 'comonad-local')],
};
