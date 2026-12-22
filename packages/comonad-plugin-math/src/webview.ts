// SPDX-License-Identifier: AGPL-3.0-only
import katex from 'katex';
import { installCopyHandler } from './copy';

/**
 * The browser half of the math plugin. It is loaded before `chat.js`, defines the renderer hook the
 * core calls, and installs the selection-copy handler. It never calls `acquireVsCodeApi`: the chat
 * script owns that bridge, and this script only needs the DOM.
 */

const cache = new Map<string, string | null>();

function render(tex: string, display: boolean): string | null {
	const key = (display ? 'D:' : 'I:') + tex;
	if (cache.has(key)) {
		return cache.get(key) ?? null;
	}
	let html: string | null = null;
	try {
		html = katex.renderToString(tex, {
			displayMode: display,
			throwOnError: true,
			strict: 'ignore',
			trust: false,
		});
	} catch {
		// Malformed or still-streaming TeX stays the literal source in the transcript.
		html = null;
	}
	if (cache.size >= 500) {
		cache.clear();
	}
	cache.set(key, html);
	return html;
}

declare global {
	interface Window {
		__comonadMath?: { render(tex: string, display: boolean): string | null };
	}
}

window.__comonadMath = { render };
installCopyHandler();
