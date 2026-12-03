// SPDX-License-Identifier: AGPL-3.0-only
import { ChangeSet, EditorState, StateEffect, StateField, type Extension, type Text, type TransactionSpec } from '@codemirror/state';
import { history, invertedEffects, isolateHistory } from '@codemirror/commands';
import { referenceKey, type ReferenceLike } from '../lib/reference-format';

/**
 * The composer's document is its text: a reference sits in the prose as the notation the formatter
 * writes (`@src/a.ts:18-20`), and a span only records where that notation is and which structured
 * request it stands for. Nothing here reads a notation back — resolution eats the requests, and the
 * spans exist for painting pills, trimming and the undo stack.
 *
 * No DOM: this half is testable in Node. The editor half is `composer.ts`.
 */

/**
 * One pick, written the way `ReferenceRequest` writes it: the shared structural type, not the model
 * package's, because a webview bundle carries no node types and resolution needs no more than this.
 */
export type ComposerReference = ReferenceLike;

/** A reference and the half-open range of `state.doc` that spells it out. */
export interface ComposerSpan {
	start: number;
	end: number;
	request: ComposerReference;
}

/** What the composer submits: the trimmed text, the spans inside it, and the picks once each. */
export interface ComposerDocument {
	text: string;
	spans: ComposerSpan[];
	references: ComposerReference[];
}

/** A pending `@` (mention picker), `/` (command menu) or `$` (skill picker) query at the caret. */
export interface ComposerQuery {
	kind: 'mention' | 'command' | 'skill';
	/** The edit range the picker replaces: the `@`/`/`/`$` included, the caret excluded. */
	start: number;
	end: number;
	/** What was typed after the trigger, without the trigger itself. */
	text: string;
}

/** A document is either a `Text` (an editor state's) or a plain string (a transaction being built). */
type DocumentLike = string | Pick<Text, 'length' | 'sliceString'>;

/** Where a picker query stops: whitespace, CJK prose marks and quoting, so `看@a.ts` still opens. */
const breaks = new Set(['，', '。', '；', '：', '！', '？', '、', ',', ';', '!', '?', '…', '（', '）', '【', '】', '「', '」', '《', '》', '“', '”', '‘', '’', '·', '"', "'", '`']);

function lengthOf(doc: DocumentLike): number {
	return typeof doc === 'string' ? doc.length : doc.length;
}

function sliceOf(doc: DocumentLike, from: number, to: number): string {
	return typeof doc === 'string' ? doc.slice(from, to) : doc.sliceString(from, to);
}

function isBreak(char: string | undefined): boolean {
	return char === undefined || /\s/.test(char) || breaks.has(char);
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.trunc(value) || 0));
}

/** The trigger sigils: `$` and its fullwidth twin, the same pair the mention parser treats as one. */
const isSigil = (char: string | undefined): boolean => char === '$' || char === '\uFF04';

/** The last index whose character matches, or -1. */
function lastIndex(text: string, matches: (char: string, index: number) => boolean): number {
	for (let index = text.length - 1; index >= 0; index--) {
		if (matches(text[index], index)) {
			return index;
		}
	}
	return -1;
}

/**
 * Keep only the spans that can be drawn: integers inside the document, non-empty, one line, and
 * never overlapping. A bad span loses its pill, never the text around it.
 */
export function normalizeSpans(doc: DocumentLike, spans: readonly ComposerSpan[] | undefined): ComposerSpan[] {
	const length = lengthOf(doc);
	const kept: ComposerSpan[] = [];
	for (const span of spans ?? []) {
		if (!span || !span.request) {
			continue;
		}
		const start = Math.trunc(span.start);
		const end = Math.trunc(span.end);
		if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > length || end <= start) {
			continue;
		}
		if (sliceOf(doc, start, end).includes('\n')) {
			continue;
		}
		kept.push({ start, end, request: span.request });
	}
	kept.sort((a, b) => a.start - b.start || a.end - b.end);
	const result: ComposerSpan[] = [];
	for (const span of kept) {
		const last = result[result.length - 1];
		if (last && span.start < last.end) {
			continue;
		}
		result.push(span);
	}
	return result;
}

/**
 * Move spans through a change set. A span whose length changed lost or gained text — the notation no
 * longer says what the request says — so it is dropped rather than silently kept.
 */
export function mapSpans(changes: ChangeSet, spans: readonly ComposerSpan[]): ComposerSpan[] {
	const mapped: ComposerSpan[] = [];
	for (const span of spans) {
		const start = changes.mapPos(span.start, 1);
		const end = changes.mapPos(span.end, -1);
		if (end - start !== span.end - span.start || end <= start) {
			continue;
		}
		mapped.push({ start, end, request: span.request });
	}
	return mapped;
}

/** Replace the span list; always part of the same transaction as the text it describes. */
export const setSpans = StateEffect.define<ComposerSpan[]>();

/** The spans of the document being edited. */
export const spanField = StateField.define<ComposerSpan[]>({
	create: (state) => normalizeSpans(state.doc, []),
	update(spans, tr) {
		let next = spans;
		let replaced = false;
		for (const effect of tr.effects) {
			if (effect.is(setSpans)) {
				// A history event can carry several inverted effects; the last one is the state the
				// whole undone group started from.
				next = normalizeSpans(tr.newDoc, effect.value);
				replaced = true;
			}
		}
		if (replaced) {
			return next;
		}
		return tr.docChanged ? mapSpans(tr.changes, spans) : spans;
	},
});

/** The spans an editor state carries; an empty list when the field was never installed. */
export function spansOf(state: EditorState): ComposerSpan[] {
	return state.field(spanField, false) ?? [];
}

/**
 * A change that removes or shortens a pill takes the span with it. Recording that as a real effect is
 * what lets undo put the pill back: an effect is inverted by `invertedEffects`, a bare mapping of the
 * old field is not.
 */
export const transactionExtender: Extension = EditorState.transactionExtender.of((tr) => {
	if (!tr.docChanged || tr.effects.some((effect) => effect.is(setSpans))) {
		return null;
	}
	const before = spansOf(tr.startState);
	const after = normalizeSpans(tr.newDoc, mapSpans(tr.changes, before));
	// A pure shift needs no effect: the field maps every span through the change, and undo maps it
	// back. Only a span that was dropped or clipped must enter the history as an effect, or the
	// inversion would not know which list to restore.
	const unchanged =
		after.length === before.length &&
		after.every((span, index) => span.end - span.start === before[index].end - before[index].start);
	return unchanged ? null : { effects: setSpans.of(after) };
});

/** Undo/redo restore the pill list a transaction replaced, alongside the text around it. */
export const spanHistory: Extension = invertedEffects.of((tr) => {
	for (const effect of tr.effects) {
		if (effect.is(setSpans)) {
			return [setSpans.of(spansOf(tr.startState))];
		}
	}
	return [];
});

/** The extensions every composer state carries: the field, its undo hooks and the history stack. */
export const composerStateExtensions: Extension = [spanField, transactionExtender, spanHistory, history()];

/**
 * A composer state. `extensions` are extras — keymaps, decorations, listeners — because history and
 * the span plumbing are installed here, once, for both the editor and the headless tests. The spans
 * are the state's initial field value, not a transaction: restoring a draft must not be undoable.
 */
export function createState(text = '', spans: readonly ComposerSpan[] = [], extensions: Extension = []): EditorState {
	return EditorState.create({
		doc: text,
		extensions: [composerStateExtensions, spanField.init(() => normalizeSpans(text, spans)), extensions],
	});
}

/**
 * The document, trimmed the way the composer submits it, with the spans shifted by the same amount.
 * A pill that fell into the trimmed margin is gone; text that only lost surroundings keeps its pills.
 */
export function trimSpans(text: string, spans: readonly ComposerSpan[]): { text: string; spans: ComposerSpan[] } {
	const start = text.length - text.trimStart().length;
	const end = text.trimEnd().length;
	if (end <= start) {
		return { text: '', spans: [] };
	}
	const body = text.slice(start, end);
	const kept: ComposerSpan[] = [];
	for (const span of spans) {
		if (span.start < start || span.end > end) {
			continue;
		}
		kept.push({ start: span.start - start, end: span.end - start, request: span.request });
	}
	return { text: body, spans: normalizeSpans(body, kept) };
}

/** The picks a span list stands for, one entry per `referenceKey`, in document order. */
export function uniqueReferences(spans: readonly ComposerSpan[]): ComposerReference[] {
	const seen = new Set<string>();
	const references: ComposerReference[] = [];
	for (const span of spans) {
		const key = referenceKey(span.request);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		references.push(span.request);
	}
	return references;
}

/** What the composer submits and what the transcript can be rebuilt from. */
export function serialize(state: EditorState): ComposerDocument {
	const { text, spans } = trimSpans(state.doc.toString(), spansOf(state));
	return { text, spans, references: uniqueReferences(spans) };
}

/**
 * The transaction that turns a typed query into a pill: the query goes, the notation arrives and the
 * span list is replaced — one transaction, so one undo step puts the query back. The history is cut
 * on both sides so the pick is its own step, never merged with the typing that led to it.
 */
export function insertReference(state: EditorState, from: number, to: number, request: ComposerReference, notation: string): TransactionSpec {
	const start = clamp(from, 0, state.doc.length);
	const end = clamp(to, start, state.doc.length);
	const changes = ChangeSet.of({ from: start, to: end, insert: notation }, state.doc.length);
	// A span the replaced range overlapped is not remapped: its notation is gone.
	const kept = spansOf(state).filter((span) => span.end <= start || span.start >= end);
	const pill: ComposerSpan = { start, end: start + notation.length, request };
	const text = state.sliceDoc(0, start) + notation + state.sliceDoc(end);
	return {
		changes,
		effects: setSpans.of(normalizeSpans(text, [...mapSpans(changes, kept), pill])),
		selection: { anchor: start + notation.length },
		annotations: isolateHistory.of('full'),
	};
}

/** Replace a range (a query, a completion) and let the span field map itself through the change. */
export function replaceRange(state: EditorState, from: number, to: number, text: string): TransactionSpec {
	const start = clamp(from, 0, state.doc.length);
	const end = clamp(to, start, state.doc.length);
	return { changes: { from: start, to: end, insert: text }, selection: { anchor: start + text.length } };
}

/**
 * The picker query under the caret, if any. `@` opens mentions, `/` at the start of a line opens
 * commands, `$` opens skills; all three stop at whitespace and prose marks, and none fires inside a
 * pill.
 *
 * The trigger is the rightmost legal one of the run under the caret rather than the run's first
 * character: a user writes `看@a.ts` without a space, and a picker that only opened after whitespace
 * would never open on CJK prose. A path that itself contains CJK keeps working because the run is
 * not cut there. `/` is legal only where a command can start (the line's own beginning), `@` and `$`
 * anywhere, and a `$` right after another `$`/`＄` is the escape that spells a literal `$` — it never
 * triggers.
 */
export function queryAt(state: EditorState): ComposerQuery | null {
	const range = state.selection.main;
	if (!range.empty) {
		return null;
	}
	const pos = range.head;
	const line = state.doc.lineAt(pos);
	const before = state.sliceDoc(line.from, pos);
	let run = before.length;
	while (run > 0 && !isBreak(before[run - 1])) {
		run--;
	}
	const token = before.slice(run);
	const mention = lastIndex(token, (char) => char === '@' || char === '＠');
	const command = lastIndex(token, (char) => char === '/' || char === '／');
	const commandStart = command < 0 ? -1 : run + command;
	// A command opens only where a command can start: the line's own beginning.
	const commandValid = commandStart >= 0 && before.slice(0, commandStart).trim() === '';
	// `$` opens a skill query anywhere in the run — except right after another `$`/`＄`, which is the
	// escape that spells a literal `$` and never triggers.
	const skill = lastIndex(token, (char, index) => isSigil(char) && !isSigil(token[index - 1]));
	// The rightmost legal trigger of the run wins, whatever kind it is.
	const useCommand = commandValid && command > Math.max(mention, skill);
	const useSkill = skill > mention;
	const at = useCommand ? commandStart : useSkill ? run + skill : mention < 0 ? -1 : run + mention;
	if (at < 0) {
		return null;
	}
	const start = line.from + at;
	// A pill's notation must never read as a query: `@a.ts` is a span, not an unaccepted pick.
	if (spansOf(state).some((span) => span.start < pos && span.end > start)) {
		return null;
	}
	return { kind: useCommand ? 'command' : useSkill ? 'skill' : 'mention', start, end: pos, text: before.slice(at + 1) };
}
