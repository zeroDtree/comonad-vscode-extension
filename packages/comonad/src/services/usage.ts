// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Service, type Context } from 'cordis';

/** Daily token accounting, persisted under the storage root. */

export interface UsageDay {
	input: number;
	output: number;
	requests: number;
	/** Tokens written into the prompt cache by providers that report cache creation. */
	cacheWrite?: number;
}

export function dayKey(now = new Date()): string {
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function formatUsage(day: UsageDay): string {
	const total = day.input + day.output;
	const written = day.cacheWrite ? ` · ${day.cacheWrite} cache-write` : '';
	return `${day.requests} requests · ${total} tokens (${day.input} in / ${day.output} out)${written}`;
}

declare module 'cordis' {
	interface Context {
		usage: Usage;
	}
}

export class Usage extends Service {
	static inject = ['host'];

	private file = '';
	private cache: Record<string, UsageDay> | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(ctx: Context) {
		super(ctx, 'usage');
		ctx.effect(() => () => this.flush());
	}

	private get path(): string {
		this.file ||= join(this.ctx.host.storage.root, 'usage.json');
		return this.file;
	}

	add(usage: Partial<UsageDay>): void {
		const days = this.days();
		const key = dayKey();
		const day = days[key] ?? { input: 0, output: 0, requests: 0 };
		day.input += usage.input ?? 0;
		day.output += usage.output ?? 0;
		day.requests += usage.requests ?? 0;
		days[key] = day;
		this.cache = days;
		if (!this.timer) {
			this.timer = setTimeout(() => {
				this.timer = undefined;
				this.flush();
			}, 250);
			this.timer.unref?.();
		}
	}

	flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (!this.cache) {
			return;
		}
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, JSON.stringify(this.cache));
	}

	today(): UsageDay {
		return this.days()[dayKey()] ?? { input: 0, output: 0, requests: 0 };
	}

	total(): UsageDay {
		return Object.values(this.days()).reduce(
			(sum, day) => ({ input: sum.input + day.input, output: sum.output + day.output, requests: sum.requests + day.requests }),
			{ input: 0, output: 0, requests: 0 },
		);
	}

	days(): Record<string, UsageDay> {
		if (this.cache) {
			return this.cache;
		}
		if (!existsSync(this.path)) {
			this.cache = {};
			return this.cache;
		}
		try {
			this.cache = JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, UsageDay>;
		} catch {
			this.cache = {};
		}
		return this.cache;
	}
}

export const usagePlugin = Usage;
