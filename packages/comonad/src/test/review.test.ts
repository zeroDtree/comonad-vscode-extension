// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { isComonadPath, type FileChange, type JournalEntry, type JournalFile } from '../lib/journal';
import { diffLines, hunkKey, sameDocumentText } from '../lib/line-diff';
import {
	fileReviewBlocked,
	fileReviewIdle,
	fileReviewState,
	hunkAnchorLine,
	hunkStartLine,
	hunkViews,
	nextHunkAfterAction,
} from '../lib/file-review-model';
import { fileSummary, findHunk, reviewBlocks, reviewedPaths, reviewState } from '../lib/review-model';
import type { ReviewBlock } from '../lib/review-protocol';

function changeOf(path: string, baseline: string, current: string, extra: Partial<FileChange> = {}): FileChange {
	const diff = diffLines(baseline, current);
	return {
		path,
		baseline,
		current,
		hunks: diff.hunks,
		created: false,
		deleted: false,
		changedOutside: false,
		truncated: diff.truncated,
		binary: false,
		...extra,
	};
}

function journalFile(path: string, additions: number, deletions: number, extra: Partial<JournalFile> = {}): JournalFile {
	return {
		path,
		additions,
		deletions,
		created: false,
		deleted: false,
		changedOutside: false,
		dirty: false,
		hunks: [],
		...extra,
	};
}

const kinds = (blocks: ReviewBlock[]): ReviewBlock['kind'][] => blocks.map((block) => block.kind);

suite('Review view model', () => {
	test('a replacement shows context on both sides and line numbers from each file', () => {
		const baseline = Array.from({ length: 10 }, (_, index) => `line ${index + 1}\n`).join('');
		const current = baseline.replace('line 5\n', 'changed 5\n');
		const change = changeOf('a.txt', baseline, current);
		const { blocks, more } = reviewBlocks(change);

		assert.strictEqual(more, 0);
		assert.deepStrictEqual(kinds(blocks), ['gap', 'context', 'hunk', 'context', 'gap']);
		const leading = blocks[0] as Extract<ReviewBlock, { kind: 'gap' }>;
		assert.strictEqual(leading.omitted, 1);
		const before = blocks[1] as Extract<ReviewBlock, { kind: 'context' }>;
		assert.deepStrictEqual(before.rows.map((row) => [row.oldLine, row.newLine, row.text]), [
			[2, 2, 'line 2'],
			[3, 3, 'line 3'],
			[4, 4, 'line 4'],
		]);
		const hunk = blocks[2] as Extract<ReviewBlock, { kind: 'hunk' }>;
		assert.strictEqual(hunk.key, hunkKey(change.hunks[0]!));
		assert.strictEqual(hunk.header, '@@ -5,1 +5,1 @@');
		assert.strictEqual(hunk.targetLine, 5);
		assert.deepStrictEqual(hunk.rows.map((row) => [row.kind, row.oldLine, row.newLine, row.targetLine, row.text]), [
			['del', 5, null, 5, 'line 5'],
			['add', null, 5, 5, 'changed 5'],
		]);
		const after = blocks[3] as Extract<ReviewBlock, { kind: 'context' }>;
		assert.deepStrictEqual(after.rows.map((row) => [row.oldLine, row.newLine]), [
			[6, 6],
			[7, 7],
			[8, 8],
		]);
		const trailing = blocks[4] as Extract<ReviewBlock, { kind: 'gap' }>;
		assert.strictEqual(trailing.omitted, 2);
	});

	test('two distant changes keep their own context and omit the middle', () => {
		const baseline = Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`).join('');
		const current = baseline.replace('line 5\n', 'changed 5\n').replace('line 25\n', 'changed 25\n');
		const change = changeOf('a.txt', baseline, current);
		const { blocks } = reviewBlocks(change);

		assert.deepStrictEqual(kinds(blocks), ['gap', 'context', 'hunk', 'context', 'gap', 'context', 'hunk', 'context', 'gap']);
		const middleGap = blocks[4] as Extract<ReviewBlock, { kind: 'gap' }>;
		assert.strictEqual(middleGap.omitted, 13, 'lines 9–21 are omitted between the two windows');
		assert.deepStrictEqual((blocks[3] as Extract<ReviewBlock, { kind: 'context' }>).rows.map((row) => row.newLine), [6, 7, 8]);
		assert.deepStrictEqual((blocks[5] as Extract<ReviewBlock, { kind: 'context' }>).rows.map((row) => row.newLine), [22, 23, 24]);
	});

	test('a created file is all additions, numbered on the new side', () => {
		const change = changeOf('new.txt', '', 'a\nb\n', { created: true });
		const { blocks } = reviewBlocks(change);

		assert.deepStrictEqual(kinds(blocks), ['hunk']);
		const hunk = blocks[0] as Extract<ReviewBlock, { kind: 'hunk' }>;
		assert.deepStrictEqual(hunk.rows.map((row) => [row.kind, row.oldLine, row.newLine, row.text]), [
			['add', null, 1, 'a'],
			['add', null, 2, 'b'],
		]);
	});

	test('a deleted file is all deletions, anchored on the line that followed it', () => {
		const change = changeOf('gone.txt', 'a\nb\n', '', { deleted: true });
		const { blocks } = reviewBlocks(change);

		assert.deepStrictEqual(kinds(blocks), ['hunk']);
		const hunk = blocks[0] as Extract<ReviewBlock, { kind: 'hunk' }>;
		assert.deepStrictEqual(hunk.rows.map((row) => [row.kind, row.oldLine, row.newLine, row.targetLine, row.text]), [
			['del', 1, null, 1, 'a'],
			['del', 2, null, 1, 'b'],
		]);
	});

	test('CRLF text is displayed without its terminator', () => {
		const change = changeOf('crlf.txt', 'a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n');
		const { blocks } = reviewBlocks(change);
		const texts = blocks.flatMap((block) => (block.kind === 'gap' ? [] : block.rows.map((row) => row.text)));

		assert.ok(texts.every((text) => !text.includes('\r')));
		assert.deepStrictEqual(texts, ['a', 'b', 'B', 'c']);
	});

	test('binary and truncated files have no rows to render', () => {
		assert.deepStrictEqual(reviewBlocks(changeOf('a.bin', 'a', 'b', { binary: true })), { blocks: [], more: 0 });
		assert.deepStrictEqual(reviewBlocks(changeOf('huge.txt', 'a', 'b', { truncated: true })), { blocks: [], more: 0 });
	});

	test('findHunk matches by the journal key and rejects a stale one', () => {
		const change = changeOf('a.txt', 'one\n', 'two\n');
		const key = hunkKey(change.hunks[0]!);

		assert.strictEqual(findHunk(change, key), change.hunks[0]);
		assert.strictEqual(findHunk(change, 'not-a-key'), undefined);
		assert.strictEqual(findHunk(undefined, key), undefined);
	});

	test('fileSummary copies the flags the sidebar badges', () => {
		const summary = fileSummary(journalFile('a.txt', 2, 1, { created: true, dirty: true, changedOutside: true }));
		assert.deepStrictEqual(summary, {
			path: 'a.txt',
			additions: 2,
			deletions: 1,
			created: true,
			deleted: false,
			changedOutside: true,
			dirty: true,
		});
	});

	test('reviewState falls back to the first file and totals every count', () => {
		const files = [fileSummary(journalFile('a.txt', 2, 1)), fileSummary(journalFile('b.txt', 3, 0))];
		const state = reviewState({
			sessionId: 's',
			workspace: '/ws',
			available: true,
			files,
			activePath: 'gone.txt',
			active: null,
			note: 'note',
		});

		assert.strictEqual(state.reason, 'ready');
		assert.strictEqual(state.activePath, 'a.txt');
		assert.deepStrictEqual(state.totals, { files: 2, additions: 5, deletions: 1 });
		assert.strictEqual(state.note, 'note');
	});

	test('reviewState names why there is nothing to review', () => {
		const empty = reviewState({ sessionId: 's', workspace: '/ws', available: true, files: [], activePath: null, active: null, note: '' });
		assert.strictEqual(empty.reason, 'no-changes');
		assert.strictEqual(empty.message, 'No pending changes.');
		assert.strictEqual(empty.activePath, null);

		const fresh = reviewState({ sessionId: 's', workspace: '/ws', available: false, files: [], activePath: null, active: null, note: '' });
		assert.strictEqual(fresh.message, 'This chat has not written any files.');

		const noSession = reviewState({ sessionId: null, workspace: null, available: false, files: [], activePath: null, active: null, note: '' });
		assert.strictEqual(noSession.reason, 'no-session');

		const failed = reviewState({ sessionId: 's', workspace: '/ws', available: true, files: [], activePath: null, active: null, error: 'journal unreadable', note: '' });
		assert.strictEqual(failed.reason, 'error');
		assert.strictEqual(failed.message, 'journal unreadable');
	});

	test('an unreadable active file leaves the rest of the list usable', () => {
		const files = [fileSummary(journalFile('a.txt', 1, 0))];
		const state = reviewState({
			sessionId: 's',
			workspace: '/ws',
			available: true,
			files,
			activePath: 'a.txt',
			active: null,
			activeError: 'a.txt moved',
			note: '',
		});

		assert.strictEqual(state.reason, 'ready');
		assert.strictEqual(state.active, null);
		assert.strictEqual(state.activeError, 'a.txt moved');
	});
});

suite('File review view model', () => {
	test('hunk views carry the journal key and the line just below each block', () => {
		const baseline = Array.from({ length: 10 }, (_, index) => `line ${index + 1}\n`).join('');
		const current = baseline.replace('line 5\n', 'changed 5\n');
		const change = changeOf('a.txt', baseline, current);
		const views = hunkViews(change.hunks);

		assert.strictEqual(views.length, 1);
		assert.strictEqual(views[0]!.key, hunkKey(change.hunks[0]!));
		assert.strictEqual(views[0]!.anchorLine, 5);
		assert.deepStrictEqual([views[0]!.additions, views[0]!.deletions], [1, 1]);
		assert.deepStrictEqual(
			[views[0]!.oldStart, views[0]!.oldLines, views[0]!.newStart, views[0]!.newLines],
			[5, 1, 5, 1],
		);
	});

	test('a pure deletion anchors on the line that took its place', () => {
		const baseline = 'a\nb\nc\n';
		const current = 'a\nc\n';
		const change = changeOf('a.txt', baseline, current);
		const views = hunkViews(change.hunks);

		assert.strictEqual(views.length, 1);
		assert.deepStrictEqual([views[0]!.additions, views[0]!.deletions], [0, 1]);
		assert.deepStrictEqual([views[0]!.newStart, views[0]!.newLines], [1, 0]);
		// 0-based line 1 is `c`, the line that came after the removed `b`.
		assert.strictEqual(hunkAnchorLine(change.hunks[0]!), 1);
	});

	test('a deletion after the last line anchors past the document', () => {
		const change = changeOf('a.txt', 'a\nb\n', 'a\n');
		const views = hunkViews(change.hunks);

		assert.strictEqual(views.length, 1);
		// `current` has one line; an anchor of 1 is the line after it, which the guest draws at the
		// document end. The model does not clamp: the guest owns the document's line count.
		assert.strictEqual(views[0]!.anchorLine, 1);
	});

	test('hunkStartLine names the first new line, or the line after a pure deletion', () => {
		assert.strictEqual(hunkStartLine({ newStart: 5, newLines: 1 }), 4, 'a replacement starts on its first new line');
		assert.strictEqual(hunkStartLine({ newStart: 5, newLines: 3 }), 4, 'an insertion starts on its first added line');
		assert.strictEqual(hunkStartLine({ newStart: 5, newLines: 0 }), 5, 'a pure deletion starts on the line that took its place');
		assert.strictEqual(hunkStartLine({ newStart: 1, newLines: 0 }), 1, 'a deletion after the last line may equal the document line count');
	});

	test('nextHunkAfterAction follows document order after a keep', () => {
		const baseline = Array.from({ length: 12 }, (_, index) => `line ${index + 1}\n`).join('');
		const current = baseline.replace('line 3\n', 'changed 3\n').replace('line 7\n', 'changed 7\n').replace('line 11\n', 'changed 11\n');
		const views = hunkViews(changeOf('a.txt', baseline, current).hunks);
		assert.strictEqual(views.length, 3);

		const afterKeep = views.filter((view) => view.key !== views[1]!.key);
		assert.strictEqual(nextHunkAfterAction(afterKeep, views[1]!, 'keep')?.key, views[2]!.key);
		assert.strictEqual(nextHunkAfterAction(views.filter((view) => view.key !== views[2]!.key), views[2]!, 'keep'), undefined, 'the last block has nowhere to go');
		assert.strictEqual(nextHunkAfterAction(views, views[0]!, 'keep'), undefined, 'a block that is still present was not acted on');
	});

	test('nextHunkAfterAction uses the restored height after an undo', () => {
		const acted = { key: 'acted', newStart: 10, newLines: 4, oldLines: 1 };
		const before = { key: 'before', newStart: 5, newLines: 1, oldLines: 1 };
		const after = { key: 'after', newStart: 12, newLines: 1, oldLines: 1 };
		// The undone block starts at 0-based line 9 and leaves one line there; the next block starts at line 11.
		assert.strictEqual(nextHunkAfterAction([before, after], acted, 'undo')?.key, 'after');
		assert.strictEqual(nextHunkAfterAction([before], acted, 'undo'), undefined);

		const insertion = { key: 'insertion', newStart: 4, newLines: 3, oldLines: 0 };
		const following = { key: 'following', newStart: 4, newLines: 1, oldLines: 1 };
		assert.strictEqual(nextHunkAfterAction([following], insertion, 'undo')?.key, 'following', 'undoing an insertion leaves the following block at its old line');
	});

	test('fileReviewState carries the baseline and marks binary content unreadable', () => {
		const change = changeOf('src/a.py', 'old\n', 'new\n');
		const state = fileReviewState(change, false);

		assert.strictEqual(state.reason, 'ready');
		assert.strictEqual(state.baseline, 'old\n');
		assert.strictEqual(state.blockedReason, '');
		assert.strictEqual(state.hunks.length, 1);
		assert.strictEqual(state.dirty, false);

		const dirty = fileReviewState(change, true);
		assert.strictEqual(dirty.dirty, true);
		assert.strictEqual(dirty.blockedReason, 'Save the file first');

		const binary = fileReviewState(changeOf('img.png', '', '', { binary: true }), false);
		assert.strictEqual(binary.reason, 'binary');
		assert.strictEqual(binary.baseline, '');
		assert.deepStrictEqual(binary.hunks, []);
	});

	test('blocked reasons follow the Review tab order', () => {
		const change = changeOf('a.txt', 'a\n', 'b\n', { changedOutside: true, truncated: true });
		assert.strictEqual(fileReviewBlocked(change, true), 'Save the file first');
		assert.strictEqual(fileReviewBlocked(change, false), 'Too large for block actions');
		assert.strictEqual(fileReviewBlocked({ ...change, truncated: false }, false), '', 'an outside edit stays reviewable');
		assert.strictEqual(fileReviewBlocked(changeOf('img.png', '', '', { binary: true }), false), 'Binary file');
		assert.strictEqual(fileReviewBlocked(changeOf('a.txt', 'a\n', 'b\n'), false), '');
		assert.strictEqual(fileReviewState(changeOf('a.txt', 'a\n', 'b\n', { changedOutside: true }), false).blockedReason, '');
	});

	test('a buffer matches the disk text across EOLs and a BOM', () => {
		assert.strictEqual(sameDocumentText('a\nb\n', 'a\r\nb\r\n'), true);
		assert.strictEqual(sameDocumentText('a\nb\n', 'a\rb\r'), true);
		assert.strictEqual(sameDocumentText('a\nb\n', '\uFEFFa\nb\n'), true);
		assert.strictEqual(sameDocumentText('a\nb\n', 'a\nB\n'), false);
	});

	test('a truncated change keeps the file but drops the diff', () => {
		const state = fileReviewState(changeOf('big.txt', 'a\n', 'b\n', { truncated: true }), false);
		assert.strictEqual(state.reason, 'ready');
		assert.strictEqual(state.truncated, true);
		assert.strictEqual(state.baseline, '', 'no merge view is built without a diff');
		assert.deepStrictEqual(state.hunks, []);
		assert.strictEqual(state.blockedReason, 'Too large for block actions');
	});

	test('an idle review names the path and why it is empty', () => {
		const idle = fileReviewIdle('a.txt', 'no-pending', 'No pending changes for this file.');
		assert.strictEqual(idle.path, 'a.txt');
		assert.strictEqual(idle.reason, 'no-pending');
		assert.strictEqual(idle.message, 'No pending changes for this file.');
		assert.strictEqual(idle.blockedReason, 'Nothing pending');
	});

	test('only the workspace .comonad folder is an internal path', () => {
		for (const path of ['.comonad', '.comonad/plans/x.md', '.comonad\\scratch\\x', './.comonad/x']) {
			assert.strictEqual(isComonadPath(path), true, path);
		}
		for (const path of ['', '.comonadx/x', 'src/.comonad/x', 'a.comonad/x', 'src/a.ts']) {
			assert.strictEqual(isComonadPath(path), false, path);
		}
	});

	test('the reviewed list hides .comonad entries when asked', () => {
		const entry = (path: string, acceptedAt: number): JournalEntry => ({
			path,
			turn: 1,
			before: null,
			after: 'x',
			at: acceptedAt,
			accepted: true,
			acceptedAt,
		});
		const entries = [entry('.comonad/plans/a.md', 10), entry('src/a.ts', 20), entry('src/b.ts', 30)];

		assert.deepStrictEqual(reviewedPaths(entries), ['src/b.ts', 'src/a.ts', '.comonad/plans/a.md']);
		assert.deepStrictEqual(reviewedPaths(entries, { excludeComonad: true }), ['src/b.ts', 'src/a.ts']);
	});
});
