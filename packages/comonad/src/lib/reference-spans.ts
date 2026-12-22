// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Pills: the reference notation a prompt carries inline, and the offsets that say where it sits.
 *
 * The composer writes a pick as its display notation into the prompt text, so a user message is
 * prose plus pills. The offsets are what survives: `text.slice(start, end)` is the notation, and the
 * structured request behind it is the truth. This module is pure — no `node:`, no `vscode`, no
 * `@comonad/model` — so the same rules run in the host and in a test.
 */

import { MAX_REFERENCES, asReferenceLike, formatReference, referenceKey, type ReferenceLike } from './reference-format';

/** One pill in a prompt: `text.slice(start, end)` is the notation the reader sees. */
export interface ReferenceSpanLike {
	start: number;
	end: number;
	request: ReferenceLike;
}

/**
 * How much a span is trusted. `ingest` is the boundary a live prompt crosses: the notation must be
 * exactly what the formatter writes today and the request must be one the turn actually carries.
 * `load` reads a stored prompt: the shape is checked, the notation is not, so changing the formatter
 * never invalidates a session written by an older build.
 */
export type ReferenceSpanMode = 'ingest' | 'load';

/** A prompt split for trimming: the text as it will be stored, and its pills inside it. */
export interface TrimmedSpans {
	text: string;
	spans: ReferenceSpanLike[];
}

/**
 * The prompt as it is stored: outer whitespace gone, with every span moved to where its notation
 * now sits. A span that the trim would cut is dropped — a half notation is not a pill, and a pill
 * carries no whitespace, so a kept span never straddles the cut.
 */
export function trimWithSpans(text: string, spans?: readonly unknown[]): TrimmedSpans {
	const source = typeof text === 'string' ? text : '';
	const lead = source.length - source.trimStart().length;
	const trimmed = source.slice(lead).trimEnd();
	const kept: ReferenceSpanLike[] = [];
	let end = 0;
	for (const value of Array.isArray(spans) ? spans : []) {
		if (kept.length >= MAX_REFERENCES) {
			break;
		}
		// Bounds are read against the untrimmed text the surface measured; structure only here.
		const span = asSpan(value, source, undefined, 'load');
		if (!span) {
			continue;
		}
		const start = span.start - lead;
		const stop = span.end - lead;
		if (start < 0 || stop > trimmed.length || start < end) {
			continue;
		}
		kept.push({ start, end: stop, request: span.request });
		end = stop;
	}
	return { text: trimmed, spans: kept };
}

/**
 * A stored or submitted span list, validated against the text it points into. Malformed entries are
 * dropped one by one rather than failing the whole list: the list is input from a webview or a
 * hand-edited session, never something to trust.
 *
 * The list must be ascending and non-overlapping, at most {@link MAX_REFERENCES} long, and (for
 * `ingest`) every notation must be the one the formatter writes and name a reference in `references`.
 */
export function asReferenceSpans(
	value: unknown,
	text: string,
	references: readonly ReferenceLike[],
	mode: ReferenceSpanMode,
): ReferenceSpanLike[] {
	const content = typeof text === 'string' ? text : '';
	const allowed = mode === 'ingest' ? new Set(references.map((reference) => referenceKey(reference))) : undefined;
	const spans: ReferenceSpanLike[] = [];
	let end = 0;
	for (const item of Array.isArray(value) ? value : []) {
		if (spans.length >= MAX_REFERENCES) {
			break;
		}
		const span = asSpan(item, content, allowed, mode);
		if (!span || span.start < end) {
			continue;
		}
		spans.push(span);
		end = span.end;
	}
	return spans;
}

/** The pill notations of a prompt, in order: what a chip row, a notice or an audit line shows. */
export function renderSpanSlices(text: string, spans: readonly ReferenceSpanLike[] | undefined): string[] {
	const content = typeof text === 'string' ? text : '';
	const slices: string[] = [];
	for (const span of spans ?? []) {
		if (span.start < 0 || span.start >= span.end || span.end > content.length) {
			continue;
		}
		slices.push(content.slice(span.start, span.end));
	}
	return slices;
}

/**
 * What the user wrote around the pills, whitespace collapsed. Empty when the prompt was only picks:
 * a title or an audit line then says so instead of echoing the notation back.
 */
export function proseOf(text: string, spans?: readonly ReferenceSpanLike[]): string {
	const content = typeof text === 'string' ? text : '';
	const parts: string[] = [];
	let at = 0;
	for (const span of spans ?? []) {
		if (span.start < at || span.start >= span.end || span.end > content.length) {
			continue;
		}
		parts.push(content.slice(at, span.start));
		at = span.end;
	}
	parts.push(content.slice(at));
	return parts.join(' ').replace(/\s+/gu, ' ').trim();
}

/**
 * One untrusted span: an object with integer offsets inside `content`, a notation with no line
 * break, and a request that parses. `allowed` adds the ingest-only check that the request is one the
 * prompt carries; it is `undefined` when only the shape matters.
 */
function asSpan(
	value: unknown,
	content: string,
	allowed: ReadonlySet<string> | undefined,
	mode: ReferenceSpanMode,
): ReferenceSpanLike | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const start = record.start;
	const end = record.end;
	if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
		return undefined;
	}
	if (start < 0 || end > content.length || start >= end) {
		return undefined;
	}
	const request = asReferenceLike(record.request);
	if (!request) {
		return undefined;
	}
	if (allowed && !allowed.has(referenceKey(request))) {
		return undefined;
	}
	// A pill is one line: a notation spanning a line break is not one the composer could have written.
	const slice = content.slice(start, end);
	if (/[\r\n]/.test(slice)) {
		return undefined;
	}
	if (mode === 'ingest' && slice !== formatReference(request)) {
		return undefined;
	}
	return { start, end, request };
}
