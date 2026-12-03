// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { EditorState, type Transaction } from '@codemirror/state';
import { redo, undo } from '@codemirror/commands';
import { MAX_REFERENCES, formatReference, referenceKey, type ReferenceLike } from '../lib/reference-format';
import { asReferenceSpans, proseOf, renderSpanSlices, trimWithSpans } from '../lib/reference-spans';
import {
	createState,
	insertReference,
	normalizeSpans,
	queryAt,
	replaceRange,
	serialize,
	setSpans,
	spansOf,
	trimSpans,
	type ComposerSpan,
} from '../webview/composer-state';

/**
 * The composer's headless half: a CodeMirror state without a view, so the pills, the picker query
 * and the trim rules are tested in Node instead of through a webview. The editor bundle itself
 * (DOM widgets, keymaps, paste) is exercised only by the built guest.
 */

const note: ReferenceLike = { kind: 'file', path: 'note.txt' };
const ranged: ReferenceLike = { kind: 'file', path: 'src/a.ts', range: { start: 2, end: 3 } };

/** A state with the caret where a reader's would be: `EditorState.create` starts at offset 0. */
function type(text: string, caret = text.length, spans: readonly ComposerSpan[] = []): EditorState {
	return createState(text, spans).update({ selection: { anchor: caret } }).state;
}

/** Runs one CodeMirror command the way the editor does: it dispatches exactly one transaction. */
function run(state: EditorState, command: (target: { state: EditorState; dispatch: (transaction: Transaction) => void }) => boolean): { state: EditorState; handled: boolean } {
	let next = state;
	const handled = command({
		state,
		dispatch: (transaction) => {
			next = transaction.state;
		},
	});
	return { state: next, handled };
}

function spanOf(text: string, notation: string, request: ReferenceLike): ComposerSpan {
	const start = text.indexOf(notation);
	assert.ok(start >= 0, `${notation} is in the text`);
	return { start, end: start + notation.length, request };
}

suite('Composer state', () => {
	test('a state serializes its trimmed text with every span moved onto it', () => {
		// The composer stores the prompt trimmed; a span measured on the box's text moves with it.
		const text = '  看 @src/a.ts:2-3  ';
		const state = createState(text, [spanOf(text, '@src/a.ts:2-3', ranged)]);
		assert.deepStrictEqual(serialize(state), {
			text: '看 @src/a.ts:2-3',
			spans: [{ start: 2, end: 15, request: ranged }],
			references: [ranged],
		});
		// Whitespace alone is an empty prompt, not a prompt with a space in it.
		assert.deepStrictEqual(serialize(createState('  \n\t ')), { text: '', spans: [], references: [] });
		// A span that does not fit its document is never drawn and never reaches the host.
		assert.deepStrictEqual(normalizeSpans('ab', [{ start: 0, end: 9, request: note }]), []);
		assert.deepStrictEqual(normalizeSpans('ab', [{ start: 1, end: 1, request: note }]), []);
		assert.deepStrictEqual(normalizeSpans('ab', [{ start: -1, end: 1, request: note }]), []);
		assert.deepStrictEqual(normalizeSpans('a\nb', [{ start: 0, end: 3, request: note }]), [], 'a pill is one line');
	});

	test('offsets are UTF-16 code units, so CJK and emoji keep their place', () => {
		const text = 'line one 🎉\n看 @b.ts 和 @src/a.ts:2-3\n';
		const state = createState(text, [spanOf(text, '@b.ts', { kind: 'file', path: 'b.ts' }), spanOf(text, '@src/a.ts:2-3', ranged)]);
		const document = serialize(state);
		assert.strictEqual(document.text, 'line one 🎉\n看 @b.ts 和 @src/a.ts:2-3', 'the trailing newline is not part of the prompt');
		// The emoji is two units, `看` and the space one each: an offset is a string index, not a glyph.
		assert.deepStrictEqual(document.spans, [
			{ start: 14, end: 19, request: { kind: 'file', path: 'b.ts' } },
			{ start: 22, end: 35, request: ranged },
		]);
		assert.deepStrictEqual(document.references, [{ kind: 'file', path: 'b.ts' }, ranged], 'one request per pick, in order');
		for (const span of document.spans) {
			assert.strictEqual(document.text.slice(span.start, span.end), formatReference(span.request));
		}
	});

	test('a multi-line prompt keeps one span per line, in order, and drops a cut one', () => {
		const text = 'first\nsecond @b.ts\nthird @src/a.ts:2-3';
		const spans = [spanOf(text, '@b.ts', { kind: 'file', path: 'b.ts' }), spanOf(text, '@src/a.ts:2-3', ranged)];
		const kept = trimWithSpans(text, spans);
		assert.strictEqual(kept.text, text, 'nothing to trim');
		assert.deepStrictEqual(kept.spans, spans, 'a span on each line survives the trim unchanged');
		// The list is a document: an entry before one already kept is dropped, not reordered.
		assert.deepStrictEqual(
			trimWithSpans(text, [spans[1]!, spans[0]!]).spans.map((span) => span.request.path),
			['src/a.ts'],
		);
		// A leading blank line is trimmed like any other margin, and the pill's offsets follow.
		assert.deepStrictEqual(trimSpans('  \n@b.ts  ', [{ start: 3, end: 8, request: { kind: 'file', path: 'b.ts' } }]), {
			text: '@b.ts',
			spans: [{ start: 0, end: 5, request: { kind: 'file', path: 'b.ts' } }],
		});
		// A pill the trim would cut loses its span; the prose around it is still the prompt.
		assert.deepStrictEqual(trimSpans('  @b.ts  ', [{ start: 1, end: 7, request: { kind: 'file', path: 'b.ts' } }]), { text: '@b.ts', spans: [] });
		assert.deepStrictEqual(trimSpans('   ', []), { text: '', spans: [] });
	});

	test('insertReference replaces the query in one transaction', () => {
		const state = type('look @a');
		assert.deepStrictEqual(queryAt(state), { kind: 'mention', start: 5, end: 7, text: 'a' });
		const spec = insertReference(state, 5, 7, ranged, formatReference(ranged));
		// The span list travels in the same transaction as the text: one undo step, one state.
		const effects = Array.isArray(spec.effects) ? spec.effects : [spec.effects];
		assert.strictEqual(effects.length, 1);
		assert.ok(effects[0]!.is(setSpans));
		const applied = state.update(spec);
		assert.strictEqual(applied.state.doc.toString(), 'look @src/a.ts:2-3');
		assert.deepStrictEqual(spansOf(applied.state), [{ start: 5, end: 18, request: ranged }]);
		assert.strictEqual(applied.state.selection.main.head, 18, 'the caret lands after the pill');
		assert.strictEqual(applied.state.doc.sliceString(5, 18), formatReference(ranged), 'the pill is the notation');
		// An insert with no query under the caret still writes a pill at the selection.
		const plain = type('see ', 4);
		const atCaret = plain.update(insertReference(plain, 4, 4, note, formatReference(note))).state;
		assert.strictEqual(atCaret.doc.toString(), 'see @note.txt');
		assert.deepStrictEqual(spansOf(atCaret), [{ start: 4, end: 13, request: note }]);
	});

	test('deleting or overwriting a notation drops its span, never the text around it', () => {
		const text = '@src/a.ts:2-3 and prose';
		const pill = spanOf(text, '@src/a.ts:2-3', ranged);
		const state = type(text, text.length, [pill]);
		assert.deepStrictEqual(spansOf(state), [pill]);

		const deleted = state.update({ changes: { from: 3, to: 4 } }).state;
		assert.strictEqual(deleted.doc.toString(), '@sr/a.ts:2-3 and prose', 'the text is what the user typed');
		assert.deepStrictEqual(spansOf(deleted), [], 'the notation no longer says what the request says');

		const typedInside = state.update({ changes: { from: 4, insert: 'x' } }).state;
		assert.deepStrictEqual(spansOf(typedInside), [], 'an insertion inside a pill breaks it too');

		// An edit outside every pill keeps the pill: only its offsets move.
		const before = state.update({ changes: { from: 0, insert: '> ' } }).state;
		assert.deepStrictEqual(spansOf(before), [{ start: 2, end: 15, request: ranged }]);

		// A whole-document rewrite (a draft, a clear) has no pill left to map.
		const rewritten = state.update({ changes: { from: 0, to: state.doc.length, insert: 'plain' }, effects: setSpans.of([]) }).state;
		assert.deepStrictEqual(spansOf(rewritten), []);
		assert.strictEqual(rewritten.doc.toString(), 'plain');
	});

	test('undo and redo bring a picked pill back', () => {
		const state = type('read @a');
		const picked = state.update(insertReference(state, 5, 7, note, formatReference(note))).state;
		assert.strictEqual(picked.doc.toString(), 'read @note.txt');
		assert.deepStrictEqual(spansOf(picked), [{ start: 5, end: 14, request: note }]);

		const undone = run(picked, undo);
		assert.strictEqual(undone.handled, true);
		assert.strictEqual(undone.state.doc.toString(), 'read @a', 'one undo puts the query back');
		assert.deepStrictEqual(spansOf(undone.state), [], 'and takes the pill with it');

		const redone = run(undone.state, redo);
		assert.strictEqual(redone.handled, true);
		assert.strictEqual(redone.state.doc.toString(), 'read @note.txt');
		assert.deepStrictEqual(spansOf(redone.state), [{ start: 5, end: 14, request: note }], 'redo restores the pick, not just the text');

		// A deletion that dropped a pill is undoable as well: the field's effect is inverted.
		const deleted = picked.update({ changes: { from: 5, to: 6 } }).state;
		assert.deepStrictEqual(spansOf(deleted), []);
		const restored = run(deleted, undo).state;
		assert.strictEqual(restored.doc.toString(), 'read @note.txt');
		assert.deepStrictEqual(spansOf(restored), [{ start: 5, end: 14, request: note }], 'the pill comes back with its notation');
		assert.deepStrictEqual(spansOf(run(restored, redo).state), []);
	});

	test('typing before a pill keeps it through undo', () => {
		const base = createState('read @note.txt', [{ start: 5, end: 14, request: note }]);
		const typed = base.update({ changes: { from: 0, insert: 'xy' } }).state;
		assert.deepStrictEqual(spansOf(typed), [{ start: 7, end: 16, request: note }], 'the span shifts with the text');
		const undone = run(typed, undo).state;
		assert.strictEqual(undone.doc.toString(), 'read @note.txt');
		assert.deepStrictEqual(spansOf(undone), [{ start: 5, end: 14, request: note }], 'the pill survives the undo');
		const redone = run(undone, redo).state;
		const redoneSpans = spansOf(redone);
		assert.strictEqual(redoneSpans.length, 1, 'redo restores the pill too');
		assert.strictEqual(redone.doc.sliceString(redoneSpans[0]!.start, redoneSpans[0]!.end), '@note.txt');

		// History may group adjacent keystrokes; whichever way it groups, the pill stays on its notation.
		let twice = base.update({ changes: { from: 0, insert: 'x' } }).state;
		twice = twice.update({ changes: { from: 1, insert: 'y' } }).state;
		const back = run(twice, undo).state;
		const spans = spansOf(back);
		assert.strictEqual(spans.length, 1);
		assert.strictEqual(back.doc.sliceString(spans[0]!.start, spans[0]!.end), '@note.txt');
		assert.strictEqual(referenceKey(spans[0]!.request), referenceKey(note));
	});

	test('queryAt opens on @ and ＠, after CJK prose, and on / only at a line start', () => {
		assert.deepStrictEqual(queryAt(type('hi @a')), { kind: 'mention', start: 3, end: 5, text: 'a' });
		// A full-width at sign is the same trigger: a Chinese IME writes it without switching.
		assert.deepStrictEqual(queryAt(type('＠a')), { kind: 'mention', start: 0, end: 2, text: 'a' });
		// A user writes `看@a.ts` without a space; the picker must still open.
		assert.deepStrictEqual(queryAt(type('看@a')), { kind: 'mention', start: 1, end: 3, text: 'a' });
		// Prose punctuation ends the run, so the trigger after it is the one that counts.
		assert.deepStrictEqual(queryAt(type('你好，@a')), { kind: 'mention', start: 3, end: 5, text: 'a' });
		// A trigger inside a pill's notation is the pill, not an unaccepted pick.
		const text = '@src/a.ts:2-3';
		assert.strictEqual(queryAt(type(text, text.length, [spanOf(text, text, ranged)])), null);
		// A selection is not a query: accepting a row must never replace selected code by accident.
		assert.strictEqual(queryAt(type('@a', 2).update({ selection: { anchor: 0, head: 2 } }).state), null);

		assert.deepStrictEqual(queryAt(type('/com')), { kind: 'command', start: 0, end: 4, text: 'com' });
		assert.deepStrictEqual(queryAt(type('／com')), { kind: 'command', start: 0, end: 4, text: 'com' });
		assert.deepStrictEqual(queryAt(type('first\n/re')), { kind: 'command', start: 6, end: 9, text: 're' }, 'a command opens on its own line');
		assert.strictEqual(queryAt(type('hi /com')), null, 'a slash in the middle of a line is prose');
		// A path with a slash is not a command: the trigger follows the at sign.
		assert.deepStrictEqual(queryAt(type('@src/li')), { kind: 'mention', start: 0, end: 7, text: 'src/li' });
		// `replaceQuery` writes the completion over the same range.
		const commandState = type('/com');
		const completed = commandState.update(replaceRange(commandState, 0, 4, '/compact ')).state;
		assert.strictEqual(completed.doc.toString(), '/compact ');
		assert.strictEqual(queryAt(completed), null);
	});

	test('queryAt opens on $ and ＄ for skills, escapes the $ right after a sigil, and takes the rightmost trigger', () => {
		assert.deepStrictEqual(queryAt(type('$de')), { kind: 'skill', start: 0, end: 3, text: 'de' });
		// The full-width sigil is the same trigger: a Chinese IME writes it without switching.
		assert.deepStrictEqual(queryAt(type('＄de')), { kind: 'skill', start: 0, end: 3, text: 'de' });
		assert.deepStrictEqual(queryAt(type('看$de')), { kind: 'skill', start: 1, end: 4, text: 'de' }, 'a skill query opens after CJK prose');
		assert.deepStrictEqual(queryAt(type('$')), { kind: 'skill', start: 0, end: 1, text: '' }, 'the picker opens on the trigger alone');
		// `$$` spells one literal `$`: the `$` right after another sigil is escaped and never becomes
		// the trigger — the run falls back to the unescaped `$` before it, whose query reaches the caret.
		assert.deepStrictEqual(queryAt(type('$$de')), { kind: 'skill', start: 0, end: 4, text: '$de' }, 'the escaped $ does not trigger');
		assert.deepStrictEqual(queryAt(type('＄$de')), { kind: 'skill', start: 0, end: 4, text: '$de' }, 'the full-width sigil escapes the one after it');
		// Coexistence: the rightmost legal trigger of the run wins, whatever kind it is.
		assert.deepStrictEqual(queryAt(type('@a$de')), { kind: 'skill', start: 2, end: 5, text: 'de' }, 'a $ wins over an earlier @');
		assert.deepStrictEqual(queryAt(type('$de@a')), { kind: 'mention', start: 3, end: 5, text: 'a' }, 'an @ wins over an earlier $');
		assert.deepStrictEqual(queryAt(type('/re$de')), { kind: 'skill', start: 3, end: 6, text: 'de' }, 'a $ wins over an earlier command trigger');
		assert.deepStrictEqual(queryAt(type('hi /com $de')), { kind: 'skill', start: 8, end: 11, text: 'de' }, 'each run keeps its own trigger');
		// A pill's notation never reads as a query, whatever trigger sits inside it.
		const text = '$de';
		assert.strictEqual(queryAt(type(text, text.length, [spanOf(text, text, note)])), null);
		// `replaceQuery` writes the completion over the same range.
		const skillState = type('$de');
		const completed = skillState.update(replaceRange(skillState, 0, 3, '$demo ')).state;
		assert.strictEqual(completed.doc.toString(), '$demo ');
		assert.strictEqual(queryAt(completed), null, 'a completed mention is prose');
	});

	test('asReferenceSpans ingests a live prompt and loads a stored one', () => {
		const text = '把 @src/a.ts:2-3 改成中文';
		const live = [spanOf(text, '@src/a.ts:2-3', ranged)];
		assert.deepStrictEqual(asReferenceSpans(live, text, [ranged], 'ingest'), live);
		// Ingest is the boundary: the notation must be the one written today and the request must be
		// one the turn actually carries.
		const other: ReferenceLike = { kind: 'file', path: 'src/b.ts' };
		assert.deepStrictEqual(asReferenceSpans([{ start: 2, end: 15, request: other }], text, [other], 'ingest'), [], 'the notation is not the one the formatter writes');
		assert.deepStrictEqual(asReferenceSpans(live, text, [], 'ingest'), [], 'a pill whose pick the turn does not carry is dropped');
		// Out of bounds, fractional, unsorted and overlapping spans are dropped in both modes.
		assert.deepStrictEqual(asReferenceSpans([{ start: 0, end: 999, request: ranged }], text, [ranged], 'ingest'), []);
		assert.deepStrictEqual(asReferenceSpans([{ start: 4.5, end: 8, request: ranged }], text, [ranged], 'ingest'), []);
		assert.deepStrictEqual(
			asReferenceSpans([{ start: 2, end: 15, request: ranged }, { start: 3, end: 9, request: note }], text, [ranged, note], 'ingest'),
			[{ start: 2, end: 15, request: ranged }],
			'overlapping spans keep the first',
		);
		// Load is a stored prompt: the shape is checked, the notation is not — a formatter change
		// must not invalidate a session written by an older build.
		const stored = asReferenceSpans([{ start: 2, end: 6, request: ranged }], text, [], 'load');
		assert.deepStrictEqual(stored, [{ start: 2, end: 6, request: ranged }]);
		assert.strictEqual(text.slice(2, 7), '@src/');
		// A prompt carries at most MAX_REFERENCES pills.
		const long = Array.from({ length: MAX_REFERENCES + 1 }, () => '@a').join(' ');
		const capped = asReferenceSpans(
			Array.from({ length: MAX_REFERENCES + 1 }, (_unused, index) => ({ start: index * 3, end: index * 3 + 2, request: note })),
			long,
			[note],
			'load',
		);
		assert.strictEqual(capped.length, MAX_REFERENCES);
		assert.strictEqual(capped.at(-1)?.start, (MAX_REFERENCES - 1) * 3, 'the extras are truncated, not clamped together');
	});

	test('trimWithSpans moves pills with the text and drops the one the trim would cut', () => {
		const text = '  see @note.txt  ';
		assert.deepStrictEqual(trimWithSpans(text, [spanOf(text, '@note.txt', note)]), {
			text: 'see @note.txt',
			spans: [{ start: 4, end: 13, request: note }],
		});
		// Only whitespace is an empty prompt, and no pill survives it.
		assert.deepStrictEqual(trimWithSpans(' \n\t ', [{ start: 0, end: 1, request: note }]), { text: '', spans: [] });
		// A span in the trimmed margin is not clamped onto the kept body.
		assert.deepStrictEqual(trimWithSpans('  @note.txt  ', [{ start: 0, end: 2, request: note }]), { text: '@note.txt', spans: [] });
		assert.deepStrictEqual(trimWithSpans('x @note.txt ', [{ start: 0, end: 1, request: note }]), {
			text: 'x @note.txt',
			spans: [{ start: 0, end: 1, request: note }],
		});
		// A malformed entry from a webview is dropped one at a time, never the whole list.
		assert.deepStrictEqual(trimWithSpans('a @b.ts c', [null, { start: 2, end: 7, request: { kind: 'file', path: 'b.ts' } }, 'x'] as unknown[]), {
			text: 'a @b.ts c',
			spans: [{ start: 2, end: 7, request: { kind: 'file', path: 'b.ts' } }],
		});
	});

	test('renderSpanSlices and proseOf read a prompt without parsing it back', () => {
		const text = '把 @src/a.ts:2-3 改成 @b.ts';
		const spans = [spanOf(text, '@src/a.ts:2-3', ranged), spanOf(text, '@b.ts', { kind: 'file', path: 'b.ts' })];
		assert.deepStrictEqual(renderSpanSlices(text, spans), ['@src/a.ts:2-3', '@b.ts'], 'the pills, in order');
		assert.strictEqual(proseOf(text, spans), '把 改成');
		assert.strictEqual(proseOf('@src/a.ts:2-3', [spanOf('@src/a.ts:2-3', '@src/a.ts:2-3', ranged)]), '', 'a prompt made only of picks has no prose');
		// The title rule: whitespace collapsed, the pills cut out, the prose left as written.
		assert.strictEqual(proseOf('a @b.ts\nc', [spanOf('a @b.ts\nc', '@b.ts', { kind: 'file', path: 'b.ts' })]), 'a c');
		assert.strictEqual(proseOf('  spaced   '), 'spaced');
		// A span that cannot be sliced is skipped, not thrown.
		assert.deepStrictEqual(renderSpanSlices('short', [{ start: 0, end: 99, request: note }]), []);
		assert.strictEqual(proseOf('short', [{ start: 0, end: 99, request: note }]), 'short');
		assert.strictEqual(referenceKey(note), 'file|note.txt||');
	});

	test('a skill pick becomes a pill: the query is replaced and Backspace takes it whole', () => {
		const skill: ReferenceLike = { kind: 'skill', path: 'demo' };
		const notation = formatReference(skill);
		assert.strictEqual(notation, '$demo', 'the notation is the sigil plus the bare ref');
		// The picker hands the query range over: the typed ref leaves, the notation arrives.
		const state = type('$de');
		const query = queryAt(state);
		assert.deepStrictEqual(query, { kind: 'skill', start: 0, end: 3, text: 'de' });
		const applied = state.update(insertReference(state, query!.start, query!.end, skill, notation)).state;
		assert.strictEqual(applied.doc.toString(), '$demo', 'the query becomes the notation');
		const pill = spansOf(applied);
		assert.deepStrictEqual(pill, [{ start: 0, end: 5, request: skill }], 'one span covers the notation exactly');
		assert.strictEqual(applied.doc.sliceString(pill[0]!.start, pill[0]!.end), formatReference(skill), 'the pill is the notation, verbatim');
		assert.strictEqual(applied.selection.main.head, 5, 'the caret lands after the pill');

		// The editor's Backspace handler: a caret at the pill's end deletes span.start..span.end as
		// one change and takes the span with it.
		const spans = spansOf(applied);
		const at = spans.find((item) => item.end === applied.selection.main.head);
		assert.ok(at, 'the caret sits at the pill boundary');
		const gone = applied.update({
			changes: { from: at.start, to: at.end },
			effects: setSpans.of(spans.filter((item) => item !== at)),
			selection: { anchor: at.start },
		}).state;
		assert.strictEqual(gone.doc.toString(), '', 'the pill leaves as one unit');
		assert.deepStrictEqual(spansOf(gone), []);

		// A ref that names its source round-trips the same way.
		const named: ReferenceLike = { kind: 'skill', path: 'comonad:demo' };
		const source = type('$comonad:de');
		const picked = source.update(insertReference(source, 0, 11, named, formatReference(named))).state;
		assert.strictEqual(picked.doc.toString(), '$comonad:demo');
		assert.deepStrictEqual(spansOf(picked), [{ start: 0, end: 13, request: named }]);
	});

	test('a skill pill coexists with the mention and command queries', () => {
		const skill: ReferenceLike = { kind: 'skill', path: 'demo' };
		// A pill's notation never reads as a query, whatever trigger sits inside it.
		assert.strictEqual(queryAt(type('$demo', 5, [spanOf('$demo', '$demo', skill)])), null);
		// An @ after a skill pill still opens the picker.
		const text = 'run $demo then @fi';
		const state = type(text, text.length, [spanOf(text, '$demo', skill)]);
		assert.deepStrictEqual(queryAt(state), { kind: 'mention', start: 15, end: 18, text: 'fi' });
		// A slash on its own line still opens the command menu beside a skill pill.
		const slash = type('$demo\n/re', 9, [spanOf('$demo\n/re', '$demo', skill)]);
		assert.deepStrictEqual(queryAt(slash), { kind: 'command', start: 6, end: 9, text: 're' });
	});
});
