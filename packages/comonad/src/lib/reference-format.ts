// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How one reference is written back as text, and the structural shape every layer agrees on.
 *
 * Pure module: no `node:`, no `@comonad/model`, so a webview bundle can import the exact notation the
 * host records. Nothing here parses text: `@` opens a picker, a pick stays a request, and the notation
 * is display only.
 */

export type ReferenceKind = 'file' | 'folder' | 'symbol' | 'skill';

/** The structural part of one pick: `ReferenceRequest` in `@comonad/model` is this same shape. */
export interface ReferenceLike {
	kind: ReferenceKind;
	/**
	 * Workspace-relative, or absolute for a native selection. When `kind` is `skill` this is a skill
	 * ref — `name` or `source:name` — not a filesystem path.
	 */
	path: string;
	/** 1-based; lines for text, pages for a document. Absent for folders, symbols and skills. */
	range?: { start: number; end: number };
	/** Required when `kind` is `symbol`. */
	symbol?: string;
}

/**
 * The one grammar a skill ref speaks: `name` or `source:name`, lowercase, no spaces or quotes. The
 * mention scanner in `skill-mentions` builds its regex from this, so the pill types and the parser
 * can never drift apart.
 */
export const SKILL_REF_PATTERN = '[a-z0-9][a-z0-9-]*(?::[a-z0-9-]+)?';

const SKILL_REF = new RegExp(`^(?:${SKILL_REF_PATTERN})$`);

/** Whether the whole string is exactly one skill ref. */
export function isSkillRef(ref: string): boolean {
	return SKILL_REF.test(ref);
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
	// A skill ref forbids spaces and quotes, so its notation is the sigil plus the bare ref — never
	// quoted, and never a range or a symbol.
	if (reference.kind === 'skill') {
		return '$' + reference.path;
	}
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
	if (kind !== 'file' && kind !== 'folder' && kind !== 'symbol' && kind !== 'skill') {
		return undefined;
	}
	const path = typeof record.path === 'string' ? record.path.trim() : '';
	if (!path || path.length > 1_024 || /[\u0000-\u001f\u007f]/.test(path)) {
		return undefined;
	}
	const range = requestRange(record.range);
	// A range is a file's lines or a document's pages; folders, symbols and skills have neither.
	if (kind !== 'file' && record.range !== undefined) {
		return undefined;
	}
	if (kind === 'file' && record.range !== undefined && !range) {
		return undefined;
	}
	// A skill's `path` is a skill ref — `name` or `source:name` — and it carries neither a range
	// nor a symbol: the ref grammar is the only thing a skill pick may name.
	if (kind === 'skill' && (record.symbol !== undefined || !isSkillRef(path))) {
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
