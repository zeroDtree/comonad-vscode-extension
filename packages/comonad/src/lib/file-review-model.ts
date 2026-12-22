// SPDX-License-Identifier: AGPL-3.0-only
import type { FileChange } from './journal';
import { hunkKey, type LineHunk } from './line-diff';
import type { FileHunkView, FileReviewState } from './file-review-protocol';

/**
 * The File Review tab's view model. `review-model.ts` cuts a file down to the rows worth reading;
 * this surface shows the file whole, so it needs only the hunk anchors the guest cannot compute:
 * where each block's Keep/Undo bar sits, and why the actions are off when they are.
 *
 * Pure: no `vscode`, no node built-in — the browser bundle imports the same helpers.
 */

/**
 * The 0-based line just below a block, the anchor a block's controls sit under: a block that adds
 * lines ends after its last new line, and a pure deletion sits before the line that followed it.
 * The result may equal the file's line count, meaning "after the last line"; the guest clamps.
 */
export function hunkAnchorLine(hunk: LineHunk): number {
	return hunk.newLines > 0 ? hunk.newStart - 1 + hunk.newLines : hunk.newStart;
}

/** The fields a guest needs to place a block in the document, without the display-only counts. */
export type HunkPosition = Pick<FileHunkView, 'key' | 'newStart' | 'newLines' | 'oldLines'>;

/**
 * The 0-based line where a block starts: the first line it adds, or the line that took a pure
 * deletion's place. The result may equal the file's line count; the guest clamps it.
 */
export function hunkStartLine(hunk: Pick<FileHunkView, 'newStart' | 'newLines'>): number {
	return hunk.newLines > 0 ? hunk.newStart - 1 : hunk.newStart;
}

/**
 * The block to reveal after keeping or undoing `acted`, in the refreshed list. A block still
 * present means the action did not land, so nothing is revealed. The acted block occupies
 * `newLines` in the current file and `oldLines` after an undo; the first remaining block at or
 * below its far edge is the next one to review. `undefined` means there is no block below.
 */
export function nextHunkAfterAction<T extends HunkPosition>(hunks: readonly T[], acted: HunkPosition, action: 'keep' | 'undo'): T | undefined {
	if (hunks.some((hunk) => hunk.key === acted.key)) {
		return undefined;
	}
	const pivot = hunkStartLine(acted) + (action === 'undo' ? acted.oldLines : acted.newLines);
	return hunks.find((hunk) => hunkStartLine(hunk) >= pivot);
}

/** Every block as the guest draws it, keyed the way the journal revalidates it. */
export function hunkViews(hunks: LineHunk[]): FileHunkView[] {
	return hunks.map((hunk) => {
		let additions = 0;
		let deletions = 0;
		for (const line of hunk.lines) {
			if (line.type === 'add') {
				additions += 1;
			} else {
				deletions += 1;
			}
		}
		return {
			key: hunkKey(hunk),
			anchorLine: hunkAnchorLine(hunk),
			oldStart: hunk.oldStart,
			oldLines: hunk.oldLines,
			newStart: hunk.newStart,
			newLines: hunk.newLines,
			additions,
			deletions,
		};
	});
}

/** Why a block cannot be acted on, in the same order and words the Review tab uses. */
export function fileReviewBlocked(change: FileChange, dirty: boolean): string {
	if (dirty) {
		return 'Save the file first';
	}
	if (change.binary) {
		return 'Binary file';
	}
	if (change.truncated) {
		return 'Too large for block actions';
	}
	return '';
}

/**
 * One pending file as the tab draws it. The document's text is not part of the state: the host's
 * `TextDocument` is the buffer. Binary content never reaches the guest as text.
 */
export function fileReviewState(change: FileChange, dirty: boolean): FileReviewState {
	const truncated = change.truncated;
	if (change.binary) {
		return {
			path: change.path,
			reason: 'binary',
			message: 'Binary file — use Open in Editor, Open Diff, Keep File or Undo File.',
			baseline: '',
			hunks: [],
			created: change.created,
			deleted: change.deleted,
			changedOutside: change.changedOutside,
			dirty,
			truncated,
			blockedReason: fileReviewBlocked(change, dirty),
		};
	}
	return {
		path: change.path,
		reason: 'ready',
		message: '',
		// A truncated diff falls back to the whole file; there is nothing to compare against.
		baseline: truncated ? '' : change.baseline,
		hunks: truncated ? [] : hunkViews(change.hunks),
		created: change.created,
		deleted: change.deleted,
		changedOutside: change.changedOutside,
		dirty,
		truncated,
		blockedReason: fileReviewBlocked(change, dirty),
	};
}

/** The tab with no diff to draw: no session, nothing pending, a read failure or an oversized file. */
export function fileReviewIdle(path: string, reason: 'no-pending' | 'too-large' | 'error', message: string): FileReviewState {
	return {
		path,
		reason,
		message,
		baseline: '',
		hunks: [],
		created: false,
		deleted: false,
		changedOutside: false,
		dirty: false,
		truncated: false,
		blockedReason: reason === 'no-pending' ? 'Nothing pending' : reason === 'too-large' ? 'Too large' : 'Unavailable',
	};
}
