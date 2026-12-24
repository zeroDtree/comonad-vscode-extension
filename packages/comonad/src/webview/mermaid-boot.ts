// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Settings webview Mermaid boot. Bundled to resources/mermaid.js so Inspect can draw offline.
 */
import mermaid from 'mermaid';

(globalThis as { mermaid?: unknown }).mermaid = mermaid;
