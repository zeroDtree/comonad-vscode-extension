// SPDX-License-Identifier: AGPL-3.0-only
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Service, type Context } from 'cordis';

/** Append-only audit trail: every user message, tool call and turn end hits disk as JSONL. */

declare module 'cordis' {
	interface Context {
		audit: Audit;
	}
}

export class Audit extends Service {
	static inject = ['host', 'log'];

	private readonly queue: Array<{ file: string; line: string }> = [];
	private writing: Promise<void> | undefined;

	constructor(ctx: Context) {
		super(ctx, 'audit');
		ctx.effect(() => () => this.flush());
	}

	write(sessionId: string, entry: Record<string, unknown>): void {
		const record = { at: Date.now(), sessionId, ...entry };
		try {
			const dir = this.ctx.host.storage.audit;
			const day = new Date().toISOString().slice(0, 10);
			this.queue.push({ file: join(dir, `${day}.jsonl`), line: `${JSON.stringify(record)}\n` });
			void this.drain();
		} catch {
			// auditing must never break a turn
		}
		this.ctx.log.message(`[audit] ${JSON.stringify(entry)}`);
	}

	async flush(): Promise<void> {
		await this.drain();
	}

	private drain(): Promise<void> {
		if (this.writing) {
			return this.writing;
		}
		this.writing = this.writeQueue().finally(() => {
			this.writing = undefined;
			if (this.queue.length) {
				void this.drain();
			}
		});
		return this.writing;
	}

	private async writeQueue(): Promise<void> {
		while (this.queue.length) {
			const batch = this.queue.splice(0, this.queue.length);
			const byFile = new Map<string, string>();
			for (const item of batch) {
				byFile.set(item.file, `${byFile.get(item.file) ?? ''}${item.line}`);
			}
			for (const [file, text] of byFile) {
				try {
					await mkdir(this.ctx.host.storage.audit, { recursive: true });
					await appendFile(file, text);
				} catch {
					// auditing must never break a turn
				}
			}
		}
	}
}

export const auditPlugin = Audit;
