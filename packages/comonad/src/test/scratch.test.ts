// SPDX-License-Identifier: AGPL-3.0-only
import * as assert from 'node:assert';
import { mkdirSync, mkdtempSync, utimesSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import type { SandboxOptions } from '../lib/sandbox';
import { buildSbpl, sandboxEnv } from '../lib/sandbox';
import { cleanupWorkspaceTemp, scratchUsage, sweepScratch } from '../lib/scratch';
import { formatBytes } from '../lib/skills';
import { createTestKernel } from './harness';

function options(scratch: string): SandboxOptions {
	return {
		sandboxMode: 'workspace-write',
		network: false,
		denyReadPaths: [],
		timeoutMs: 1_000,
		scratch,
	};
}

suite('Scratch temp directories', () => {
	test('workspace-write macOS uses <scratch>/tmp; bwrap keeps its private /tmp', () => {
		const root = mkdtempSync(join(tmpdir(), 'comonad-scratch-env-'));
		try {
			const workspace = join(root, 'ws');
			const scratch = join(root, 'scratch');
			mkdirSync(workspace, { recursive: true });
			const base = options(scratch);

			const bwrap = sandboxEnv(base, 'bwrap', '/login/bin', workspace);
			assert.strictEqual(bwrap?.TMPDIR, '/tmp', 'bwrap uses its per-command private tmpfs');
			assert.ok(!existsSync(join(scratch, 'tmp')), 'bwrap does not create a workspace scratch');

			const mac = sandboxEnv(base, 'macos', '/login/bin', workspace);
			assert.strictEqual(mac?.TMPDIR, join(scratch, 'tmp'));
			assert.ok(existsSync(join(scratch, 'tmp')), 'the scratch tmp exists before the command starts');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('the seatbelt profile grants scratch as a workspace-write root', () => {
		const scratch = '/private/tmp/comonad-abcdef123456';
		const profile = buildSbpl('/ws', options(scratch));
		assert.ok(profile.includes('(allow file-write* (subpath "/ws"))'));
		assert.ok(profile.includes(`(allow file-write* (subpath "${scratch}"))`));
		assert.ok(
			profile.indexOf('(deny file-write*)') < profile.indexOf(`(allow file-write* (subpath "${scratch}"))`),
			'the scratch allow follows the deny',
		);
	});

	test('sweep removes old comonad trees but keeps fresh, test and unrelated ones', () => {
		const base = mkdtempSync(join(tmpdir(), 'comonad-scratch-sweep-'));
		try {
			const old = join(base, 'comonad-aaaaaa');
			const fresh = join(base, 'comonad-bbbbbb');
			const testRoot = join(base, 'comonad-test-cccccc');
			const unrelated = join(base, 'other-dddddd');
			for (const path of [old, fresh, testRoot, unrelated]) {
				mkdirSync(path);
			}
			const ancient = new Date(Date.now() - 10 * 86_400_000);
			const recent = new Date();
			utimesSync(old, ancient, ancient);
			utimesSync(testRoot, ancient, ancient);
			utimesSync(unrelated, ancient, ancient);
			utimesSync(fresh, recent, recent);

			const result = sweepScratch({ base, retainDays: 7 });
			assert.deepStrictEqual(result, { removed: 1, skipped: 1 }, 'the fresh tree is skipped');
			assert.ok(!existsSync(old));
			assert.ok(existsSync(fresh));
			assert.ok(existsSync(testRoot), 'a comonad-test root is never swept');
			assert.ok(existsSync(unrelated), 'a non-comonad directory is never swept');
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('sweep can remove everything and dry-run touches nothing', () => {
		const base = mkdtempSync(join(tmpdir(), 'comonad-scratch-all-'));
		try {
			const one = join(base, 'comonad-aaaaaa');
			const two = join(base, 'comonad-bbbbbb');
			mkdirSync(one);
			mkdirSync(two);
			const dry = sweepScratch({ base, retainDays: 7, all: true, dryRun: true });
			assert.strictEqual(dry.removed, 2);
			assert.ok(existsSync(one) && existsSync(two), 'dry-run leaves both trees');
			const all = sweepScratch({ base, retainDays: 0 });
			assert.strictEqual(all.removed, 2);
			assert.ok(!existsSync(one) && !existsSync(two));
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('scratchUsage totals session and test trees but excludes local model data', () => {
		const base = mkdtempSync(join(tmpdir(), 'comonad-scratch-usage-'));
		try {
			const session = join(base, 'comonad-aaaaaa');
			const testRoot = join(base, 'comonad-test-bbbbbb');
			const local = join(base, 'comonad-local-cccccc');
			const unrelated = join(base, 'other-dddddd');
			for (const path of [session, testRoot, local, unrelated]) {
				mkdirSync(path);
			}
			writeFileSync(join(session, 'a.bin'), Buffer.alloc(1_000));
			writeFileSync(join(testRoot, 'b.bin'), Buffer.alloc(2_000));
			writeFileSync(join(local, 'c.bin'), Buffer.alloc(4_000));
			writeFileSync(join(unrelated, 'd.bin'), Buffer.alloc(8_000));

			const usage = scratchUsage({ base });
			assert.strictEqual(usage.totalBytes, 3_000);
			const byName = new Map(usage.trees.map((tree) => [tree.name, tree]));
			assert.deepStrictEqual(
				[byName.get('comonad-aaaaaa')?.bytes, byName.get('comonad-aaaaaa')?.test],
				[1_000, false],
			);
			assert.deepStrictEqual(
				[byName.get('comonad-test-bbbbbb')?.bytes, byName.get('comonad-test-bbbbbb')?.test],
				[2_000, true],
			);
			assert.ok(!byName.has('comonad-local-cccccc'));
			assert.ok(!byName.has('other-dddddd'));
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('scratchUsage reports the legacy workspace temp separately', () => {
		const workspace = mkdtempSync(join(tmpdir(), 'comonad-workspace-usage-'));
		try {
			const temp = join(workspace, '.comonad', 'tmp');
			mkdirSync(temp, { recursive: true });
			writeFileSync(join(temp, 'legacy.bin'), Buffer.alloc(512));
			const usage = scratchUsage({ workspace, base: join(workspace, 'empty-base') });
			assert.deepStrictEqual(usage.trees, []);
			assert.strictEqual(usage.totalBytes, 0);
			assert.strictEqual(usage.legacy?.bytes, 512);
			assert.strictEqual(formatBytes(usage.legacy!.bytes), '512 B');
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	test('formatBytes grows to GB for scratch totals', () => {
		assert.strictEqual(formatBytes(8 * 1024 * 1024 * 1024), '8.0 GB');
		assert.strictEqual(formatBytes(1024 * 1024 * 1024 * 1024), '1.0 TB');
	});

	test('the legacy workspace temp is removed without touching its siblings', () => {
		const workspace = mkdtempSync(join(tmpdir(), 'comonad-workspace-'));
		try {
			const temp = join(workspace, '.comonad', 'tmp');
			const plans = join(workspace, '.comonad', 'plans');
			mkdirSync(temp, { recursive: true });
			mkdirSync(plans, { recursive: true });
			cleanupWorkspaceTemp(workspace);
			assert.ok(!existsSync(temp));
			assert.ok(existsSync(plans), 'plans survive');
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	test('the Scratch service exposes an explicit clean', async () => {
		const kernel = await createTestKernel();
		try {
			assert.ok(kernel.ctx.scratch);
			const result = kernel.ctx.scratch.clean({ dryRun: true });
			assert.ok(result.removed >= 0);
		} finally {
			await kernel.dispose();
		}
	});
});
