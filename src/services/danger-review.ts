// SPDX-License-Identifier: AGPL-3.0-only
import { Service, type Context } from 'cordis';
import {
	DANGER_REVIEW_TIMEOUT_MS,
	commandsWithinReviewLimit,
	dangerReviewPrompt,
	parseDangerVerdict,
	type DangerReviewCommand,
	type DangerReviewOutcome,
} from '../lib/danger-review';
import { makeCtx } from '../lib/invocation';
import type { SandboxMode, WorkMode } from '../lib/types';

declare module 'cordis' {
	interface Context {
		dangerReview: DangerReview;
	}
}

export interface DangerReviewRequest {
	commands: readonly DangerReviewCommand[];
	workspace: string;
	workMode: WorkMode;
	sandbox: SandboxMode;
	/** The chat's model, used when no dedicated route is configured. */
	defaultModel: string;
	sessionId: string;
	turn: number;
	signal: AbortSignal;
}

/**
 * The independent reviewer for dangerous shell commands. One call, no tools, no conversation:
 * the command text is untrusted data and the reviewer can only answer allow or decline. A missing
 * answer is `unavailable`, which the gate turns back into a human confirmation.
 */
export class DangerReview extends Service {
	static inject = ['model', 'settings', 'log', 'usage'];

	constructor(ctx: Context) {
		super(ctx, 'dangerReview');
	}

	async review(request: DangerReviewRequest): Promise<DangerReviewOutcome> {
		if (!request.commands.length) {
			return { kind: 'unavailable', reason: 'there is no dangerous command to review' };
		}
		if (!commandsWithinReviewLimit(request.commands)) {
			return { kind: 'unavailable', reason: 'the command is too long to review in full' };
		}
		const model = this.ctx.settings.get().modelRoutes.dangerReview ?? request.defaultModel;
		const { system, prompt } = dangerReviewPrompt(request);
		try {
			const text = await this.ctx.model.complete({
				model,
				system,
				prompt,
				ctx: makeCtx(request.sessionId, request.turn, 'danger-review', request.signal),
				options: { reasoningEffort: 'none', temperature: 0, maxTokens: 300 },
				timeoutMs: DANGER_REVIEW_TIMEOUT_MS,
				rejectReasoningOnly: true,
				onUsage: (usage) => {
					// A failed usage write is bookkeeping, not a reason to turn an allow into a prompt.
					try {
						this.ctx.usage.add({
							input: usage.input,
							output: usage.output,
							requests: 1,
							...(usage.cacheWrite !== undefined ? { cacheWrite: usage.cacheWrite } : {}),
						});
					} catch {
						// Best effort: the verdict is already decided.
					}
				},
			});
			const verdict = parseDangerVerdict(text);
			if (!verdict) {
				this.ctx.log.message(`danger review (${model}): no usable verdict`);
				return { kind: 'unavailable', reason: 'the reviewer returned no usable verdict' };
			}
			this.ctx.log.message(`danger review (${model}): ${verdict.allow ? 'allow' : 'decline'} — ${verdict.reason}`);
			return verdict.allow ? { kind: 'allow', reason: verdict.reason } : { kind: 'decline', reason: verdict.reason };
		} catch (error) {
			// A stopped turn is not a review failure: it must abort the run, not fall back to asking.
			request.signal.throwIfAborted();
			const reason = error instanceof Error ? error.message : String(error);
			this.ctx.log.message(`danger review (${model}): unavailable — ${reason}`);
			return { kind: 'unavailable', reason };
		}
	}
}

export const dangerReviewPlugin = DangerReview;
