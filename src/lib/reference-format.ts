// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How one reference is written back as text, and the structural shape every layer agrees on.
 *
 * Pure module: no `node:`, no `@comonad/model`, so a webview bundle can import the exact notation the
 * host records. Nothing here parses text: `@` opens a picker, a pick stays a request, and the notation
 * is display only.
 */

export type ReferenceKind = 'file' | 'folder' | 'symbol';

/** The structural part of one pick: `ReferenceRequest` in `@comonad/model` is this same shape. */
export interface ReferenceLike {
	kind: ReferenceKind;
	/** Workspace-relative, or absolute for a native selection. */
	path: string;
	/** 1-based; lines for text, pages for a document. Absent for folders and symbols. */
	range?: { start: number; end: number };
	/** Required when `kind` is `symbol`. */
	symbol?: string;
}

/** The most picks one prompt may carry; the composer and the host agree on this number. */
export const MAX_REFERENCES = 20;

/** A stable identity for one pick: kind, path and the requested range/symbol. */
export function referenceKey(reference: ReferenceLike): string {
	const range = reference.range ? `${reference.range.start}-${reference.range.end}` : '';
	return `${reference.kind}|${reference.path}|${range}|${reference.symbol ?? ''}`;
}

/**
 * The notation a chip or a picker row shows. Display only: the composer keeps the structured request,
 * and resolution never reads this string back.
 */
export function formatReference(reference: ReferenceLike): string {
	const path = quotePath(reference.path);
	if (reference.kind === 'symbol') {
		return `@symbol:${path}:${reference.symbol ?? ''}`;
	}
	const slash = reference.kind === 'folder' ? '/' : '';
	const range = reference.range
		? `:${reference.range.start}${reference.range.end === reference.range.start ? '' : `-${reference.range.end}`}`
		: '';
	return `@${path}${slash}${range}`;
}

/** A path needs quoting when a space, a quote or a colon would make the notation read as something else. */
export function quotePath(path: string): string {
	if (!/[\s":]/.test(path) && !path.startsWith('symbol:')) {
		return path;
	}
	return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * One untrusted value as a pick. The webview, a session file and a resumed turn all hand raw JSON
 * over: a malformed entry is dropped rather than repaired. Ranges belong to files, symbols carry a
 * name, and nothing is unbounded.
 */
export function asReferenceLike(value: unknown): ReferenceLike | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const kind = record.kind;
	if (kind !== 'file' && kind !== 'folder' && kind !== 'symbol') {
		return undefined;
	}
	const path = typeof record.path === 'string' ? record.path.trim() : '';
	if (!path || path.length > 1_024 || /[\u0000-\u001f\u007f]/.test(path)) {
		return undefined;
	}
	const range = requestRange(record.range);
	// A range is a file's lines or a document's pages; folders and symbols have neither.
	if (kind !== 'file' && record.range !== undefined) {
		return undefined;
	}
	if (kind === 'file' && record.range !== undefined && !range) {
		return undefined;
	}
	let symbol: string | undefined;
	if (kind === 'symbol') {
		symbol = typeof record.symbol === 'string' ? record.symbol.trim() : '';
		if (!symbol || symbol.length > 256 || /[\s"']/.test(symbol)) {
			return undefined;
		}
	}
	return {
		kind,
		path,
		...(range ? { range } : {}),
		...(symbol ? { symbol } : {}),
	};
}

function requestRange(value: unknown): { start: number; end: number } | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const start = record.start;
	const end = record.end;
	if (typeof start !== 'number' || typeof end !== 'number') {
		return undefined;
	}
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > 1_000_000) {
		return undefined;
	}
	return { start, end };
}
