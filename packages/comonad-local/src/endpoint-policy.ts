// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type EndpointPrompt = (origin: string, label?: string) => Promise<boolean>;

/**
 * Local-only origin allowlist. The RPC server is callable by any extension in
 * the local host, so this is the actual SSRF boundary: an origin is used only
 * after the user confirmed it on this machine.
 */
export class EndpointPolicy {
	private allowed = new Set<string>();

	constructor(
		private readonly file: string,
		private readonly ask: EndpointPrompt,
	) {}

	async load(): Promise<void> {
		try {
			const parsed = JSON.parse(await readFile(this.file, 'utf8')) as unknown;
			if (Array.isArray(parsed)) {
				this.allowed = new Set(parsed.filter((value): value is string => typeof value === 'string'));
			}
		} catch {
			// A missing/corrupt allowlist starts empty; the user is asked again.
		}
	}

	private async save(): Promise<void> {
		await mkdir(dirname(this.file), { recursive: true });
		await writeFile(this.file, `${JSON.stringify([...this.allowed].sort(), null, 2)}\n`, { mode: 0o600 });
	}

	async allow(rawUrl: string, label?: string): Promise<boolean> {
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			return false;
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			return false;
		}
		const host = url.hostname.toLowerCase();
		if (host === '0.0.0.0' || host.startsWith('169.254.')) {
			return false;
		}
		const origin = url.origin.toLowerCase();
		if (this.allowed.has(origin)) {
			return true;
		}
		if (!(await this.ask(origin, label))) {
			return false;
		}
		this.allowed.add(origin);
		await this.save();
		return true;
	}

	async reset(): Promise<void> {
		this.allowed.clear();
		await this.save();
	}
}
