// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Prompt-body HTML for the chat transcript. Pure: no DOM, so tests import it directly.
 */

import { MAX_REFERENCES, referenceKey, type ReferenceLike } from './reference-format';

export interface PromptSpan {
	start: number;
	end: number;
	request: ReferenceLike;
}

const esc = (value: unknown): string =>
	String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function referenceIsValid(reference: unknown): reference is ReferenceLike {
	if (!reference || typeof reference !== 'object') {
		return false;
	}
	const pick = reference as ReferenceLike;
	if (typeof pick.path !== 'string' || !pick.path) {
		return false;
	}
	if (pick.kind !== 'file' && pick.kind !== 'folder' && pick.kind !== 'symbol' && pick.kind !== 'skill') {
		return false;
	}
	return pick.kind !== 'symbol' || Boolean(pick.symbol);
}

export function validPromptSpans(text: unknown, spans: unknown): PromptSpan[] {
	const body = String(text ?? '');
	const kept: PromptSpan[] = [];
	for (const span of Array.isArray(spans) ? spans : []) {
		if (!span || !referenceIsValid((span as PromptSpan).request)) {
			continue;
		}
		const start = Number((span as PromptSpan).start);
		const end = Number((span as PromptSpan).end);
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.length) {
			continue;
		}
		const last = kept[kept.length - 1];
		if (last && start < last.end) {
			continue;
		}
		kept.push({ start, end, request: (span as PromptSpan).request });
		if (kept.length >= MAX_REFERENCES) {
			break;
		}
	}
	return kept;
}

export function promptPillHtml(reference: ReferenceLike, notation: string): string {
	const range = reference.kind === 'file' && reference.range ? reference.range : undefined;
	const target =
		reference.kind === 'skill'
			? ` data-ref-path="${esc(reference.path)}" data-ref-kind="skill"`
			: reference.kind === 'file' || reference.kind === 'symbol'
				? ` data-ref-path="${esc(reference.path)}"${range ? ` data-ref-start="${range.start}" data-ref-end="${range.end}"` : ''}`
				: '';
	const link = target ? ' role="link" tabindex="0"' : '';
	return (
		'<span class="ref-inline"' +
		target +
		link +
		' data-ref-key="' +
		esc(referenceKey(reference)) +
		'" title="' +
		esc(notation) +
		'">' +
		esc(notation) +
		'</span>'
	);
}

export function renderPromptHtml(text: unknown, spans?: readonly unknown[]): string {
	const body = String(text ?? '');
	const pills = validPromptSpans(body, spans);
	let html = '';
	let at = 0;
	for (const span of pills) {
		html += esc(body.slice(at, span.start)).replace(/\n/g, '<br/>');
		html += promptPillHtml(span.request, body.slice(span.start, span.end));
		at = span.end;
	}
	return html + esc(body.slice(at)).replace(/\n/g, '<br/>');
}
