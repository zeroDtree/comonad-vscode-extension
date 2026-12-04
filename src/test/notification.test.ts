// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { parseAgentEnvelope } from '../lib/agent-output';
import {
	CLAIM_RELEASED,
	MAX_NOTICE_TEXT,
	MAX_REPORT,
	NOTICE_CARD_ITEMS,
	boundedOutcome,
	mergeInbox,
	noticeCard,
	noticeDigest,
	noticeText,
	pageReport,
} from '../lib/runs';
import type { RunNotification } from '../lib/task-graph';
import type { AgentSpawnOutcome } from '../lib/types';

function notice(overrides: Partial<RunNotification> = {}): RunNotification {
	return {
		id: 'run-1:accepted',
		at: 1,
		nodeId: 'node-1',
		title: 'A task',
		role: 'explorer',
		runId: 'run-1',
		kind: 'accepted',
		summary: 'done',
		...overrides,
	};
}

function outcome(report: string): AgentSpawnOutcome {
	return { ok: true, report, writes: [] };
}

suite('runs: report bounding', () => {
	test('records the raw length and flags a truncated report', () => {
		const raw = `${'x'.repeat(MAX_REPORT)}tail`;
		const bounded = boundedOutcome(outcome(raw));
		assert.strictEqual(bounded.report.length, MAX_REPORT);
		assert.strictEqual(bounded.reportLength, raw.length);
		assert.strictEqual(bounded.truncated, true);
	});

	test('leaves a report inside the bound unflagged', () => {
		const raw = '{"status":"ok"}';
		const bounded = boundedOutcome(outcome(raw));
		assert.strictEqual(bounded.report, raw);
		assert.strictEqual(bounded.reportLength, raw.length);
		assert.strictEqual(bounded.truncated, undefined);
	});

	test('a valid envelope parses raw but not as the stored prefix', () => {
		// This is the regression: settle used to parse the bounded copy, so one extra character
		// turned a complete, valid report into "the report contains no valid JSON object".
		const raw = JSON.stringify({
			status: 'ok',
			summary: 'done',
			evidence: [],
			acceptance: [],
			questions: [],
			padding: 'x'.repeat(MAX_REPORT),
		});
		assert.ok(raw.length > MAX_REPORT);
		assert.strictEqual(parseAgentEnvelope(raw).ok, true, 'the raw report must stay parseable');
		const stored = boundedOutcome(outcome(raw)).report;
		assert.strictEqual(parseAgentEnvelope(stored).ok, false, 'the stored prefix is cut mid-object');
	});
});

suite('runs: inbox merge', () => {
	test('a released claim survives the merge', () => {
		const stored = notice({ claimedAt: 1_700_000_000_000 });
		const released = notice({ claimedAt: CLAIM_RELEASED });
		const merged = mergeInbox([stored], [released]);
		assert.strictEqual(merged.length, 1);
		assert.strictEqual(merged[0]?.claimedAt, CLAIM_RELEASED);
	});

	test('an absent claim keeps the stored one', () => {
		const stored = notice({ claimedAt: 1_700_000_000_000 });
		const merged = mergeInbox([stored], [notice()]);
		assert.strictEqual(merged[0]?.claimedAt, 1_700_000_000_000);
	});

	test('read state stays sticky', () => {
		const stored = notice({ readAt: 1_700_000_000_000 });
		const merged = mergeInbox([stored], [notice({ claimedAt: CLAIM_RELEASED })]);
		assert.strictEqual(merged[0]?.readAt, 1_700_000_000_000);
	});
});

suite('runs: notification wording', () => {
	test('puts the worker summary before the rejection reason', () => {
		const line = noticeText(
			notice({ kind: 'rejected', summary: 'found three regressions', reason: 'invalid_output: bad json' }),
		);
		assert.ok(line.includes('found three regressions'));
		assert.ok(line.includes('invalid_output: bad json'));
		assert.ok(line.indexOf('found three regressions') < line.indexOf('invalid_output: bad json'));
	});

	test('uses the reason when there is no summary', () => {
		const line = noticeText(notice({ kind: 'rejected', summary: '', reason: 'worker_failed' }));
		assert.ok(line.includes('worker_failed'));
		assert.ok(!line.includes('[]'));
	});

	test('bounds the wake-up text as a whole', () => {
		const items = Array.from({ length: 20 }, (_, index) =>
			notice({ id: `run-${index}:accepted`, runId: `run-${index}`, summary: 'y'.repeat(2_000) }),
		);
		const lines = noticeDigest(items);
		const text = lines.join('\n');
		assert.ok(text.length <= MAX_NOTICE_TEXT + 100, `wake text was ${text.length} characters`);
		assert.ok(text.includes('more; call task_status'), 'the overflow marker must appear');
	});

	test('keeps every notice when the text fits', () => {
		const lines = noticeDigest([notice({ id: 'a' }), notice({ id: 'b' })]);
		assert.strictEqual(lines.length, 2);
		assert.ok(!lines.join('').includes('more; call task_status'));
	});
});

suite('runs: notice card', () => {
	test('counts each way a task settled, in first-seen order', () => {
		const card = noticeCard([
			notice({ id: 'a', nodeId: 'one', kind: 'accepted' }),
			notice({ id: 'b', nodeId: 'two', kind: 'paused', resumable: true }),
			notice({ id: 'c', nodeId: 'three', kind: 'accepted' }),
		]);
		assert.strictEqual(card.title, 'Task update');
		assert.deepStrictEqual(card.counts, { accepted: 2, paused: 1 });
		assert.deepStrictEqual(
			card.items.map((item) => item.id),
			['one', 'two', 'three'],
			'the card keeps the order the inbox reported',
		);
		assert.strictEqual(card.items[1]!.resumable, true, 'a paused task stays resumable');
		assert.strictEqual(card.more, undefined, 'a card this short drops nothing');
	});

	test('the detail prefers the summary, then the reason', () => {
		const both = noticeCard([notice({ summary: 'wrote the file', reason: 'verifier passed' })]);
		assert.strictEqual(both.items[0]!.detail, 'wrote the file');
		const reasonOnly = noticeCard([notice({ summary: '', reason: 'criterion unmet' })]);
		assert.strictEqual(reasonOnly.items[0]!.detail, 'criterion unmet');
		const neither = noticeCard([notice({ summary: '', reason: undefined })]);
		assert.strictEqual(neither.items[0]!.detail, undefined, 'an empty detail is absent, not an empty string');
	});

	test('a long inbox folds the tail into a count instead of growing the card', () => {
		const items = Array.from({ length: NOTICE_CARD_ITEMS + 5 }, (_, index) =>
			notice({ id: `run-${index}:accepted`, runId: `run-${index}`, nodeId: `node-${index}` }),
		);
		const card = noticeCard(items);
		assert.strictEqual(card.items.length, NOTICE_CARD_ITEMS);
		assert.strictEqual(card.more, 5);
		assert.strictEqual(card.counts.accepted, NOTICE_CARD_ITEMS + 5, 'the head still counts every notice');
	});

	test('the digest the model reads is untouched by the card', () => {
		// The card is a view of the same facts; the wake text must stay byte-for-byte what it was.
		const items = [notice({ nodeId: 'notify', title: 'Write notify.txt', summary: 'wrote notify.txt' })];
		assert.strictEqual(
			noticeDigest(items).join('\n'),
			'- notify (explorer): Write notify.txt — accepted: wrote notify.txt',
		);
	});
});

suite('runs: report paging', () => {
	test('pages a long report to its last character', () => {
		const report = 'a'.repeat(9_000);
		const first = pageReport(report, 0, 4_000);
		assert.strictEqual(first.text.length, 4_000);
		assert.strictEqual(first.total, 9_000);
		assert.strictEqual(first.hasMore, true);
		const second = pageReport(report, first.offset + first.text.length, 4_000);
		const third = pageReport(report, second.offset + second.text.length, 4_000);
		assert.strictEqual(third.hasMore, false);
		assert.strictEqual(third.offset + third.text.length, 9_000);
	});

	test('clamps the offset and the limit', () => {
		const past = pageReport('short', 999, 4_000);
		assert.strictEqual(past.offset, 5);
		assert.strictEqual(past.text, '');
		assert.strictEqual(past.hasMore, false);
		const capped = pageReport('x'.repeat(MAX_REPORT + 10), 0, MAX_REPORT + 10);
		assert.strictEqual(capped.text.length, MAX_REPORT);
	});
});
