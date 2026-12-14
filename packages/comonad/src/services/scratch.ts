// SPDX-License-Identifier: AGPL-3.0-only
import { Service, type Context } from 'cordis';
import {
	cleanupWorkspaceTemp,
	scratchUsage,
	sweepScratch,
	type ScratchSweepOptions,
	type ScratchSweepResult,
	type ScratchUsage,
} from '../lib/scratch';

declare module 'cordis' {
	interface Context {
		scratch: Scratch;
	}
}

/**
 * The temporary homes the agent's shells use. One session scratch tree serves both the test shell and
 * a workspace-writable shell; this service owns its lifecycle: a best-effort sweep at activation, and
 * the explicit clean behind `/clean` and the Settings button.
 */
export class Scratch extends Service {
	static inject = ['host', 'settings', 'log'];

	constructor(ctx: Context) {
		super(ctx, 'scratch');
		// Never delay activation on a filesystem sweep; a failure is a log line, not a failed start.
		queueMicrotask(() => this.onOpen());
	}

	/** Remove the legacy workspace temp and stale scratch trees; called by an explicit clean. */
	clean(options: Pick<ScratchSweepOptions, 'all' | 'dryRun'> = {}): ScratchSweepResult {
		const config = this.ctx.settings.get();
		cleanupWorkspaceTemp(this.ctx.host.workspace());
		return sweepScratch({ retainDays: config.scratchRetainDays, ...options });
	}

	/** The disk used by every scratch tree, including the legacy workspace temp; on-demand only. */
	usage(): ScratchUsage {
		return scratchUsage({ workspace: this.ctx.host.workspace() });
	}

	private onOpen(): void {
		try {
			const config = this.ctx.settings.get();
			if (config.scratchCleanup !== 'on-open') {
				return;
			}
			const result = sweepScratch({ retainDays: config.scratchRetainDays });
			if (result.removed > 0) {
				this.ctx.log.message(`scratch: removed ${result.removed} stale trees`);
			}
		} catch (error) {
			this.ctx.log.message(`scratch cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

export const scratchPlugin = Scratch;
