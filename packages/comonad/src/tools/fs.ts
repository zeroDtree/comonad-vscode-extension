// SPDX-License-Identifier: AGPL-3.0-only
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { missingAncestor } from '../lib/created';
import type { Dirent } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { Context } from 'cordis';
import { sniffDocument } from '../lib/attachments';
import { MAX_IMAGE_BYTES, looksLikeImagePath, sniffImage } from '../lib/images';
import { guardPath, isDeniedRead } from '../lib/sandbox';
import { objectSchema, type ToolContext, type ToolSpec } from '../lib/types';
import { DEFAULT_IGNORE_OPTIONS, WorkspaceIgnore } from '../lib/workspace-ignore';
import { MAX_GREP_MAX_HITS } from '../services/settings';

/** Workspace file tools. Every path the model names goes through `guardPath`. */

const SKIP = new Set(['node_modules', '.git', 'dist', 'out', '.next', 'build', 'vendor']);
const GREP_CONCURRENCY = 8;
const GREP_MAX_FILE_BYTES = 1_000_000;
const GREP_HEAD_BYTES = 8_192;
const TEXT_READ_CAP = 30_000;
const TEXT_READ_BYTES = 120_000;

function readable(ctx: ToolContext, path: string): Promise<string> {
	return guardPath(ctx.policy.workingDirectory, path, {
		access: 'read',
		sandboxMode: ctx.policy.sandboxMode,
		denyReadPaths: ctx.policy.denyReadPaths,
	});
}

function writable(ctx: ToolContext, path: string): Promise<string> {
	return guardPath(ctx.policy.workingDirectory, path, {
		access: 'write',
		sandboxMode: ctx.policy.sandboxMode,
		denyReadPaths: ctx.policy.denyReadPaths,
	});
}

/** The first bytes of a file, for sniffing a type without loading a large body. */
async function readHead(path: string, size: number): Promise<Buffer> {
	const handle = await open(path, 'r');
	try {
		const head = Buffer.alloc(size);
		const { bytesRead } = await handle.read(head, 0, size, 0);
		return head.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

/** A PDF page argument: absent, a valid range, or `null` when the text is not a range. */
function parsePages(value?: string): { start: number; end: number } | null | undefined {
	if (value === undefined || !value.trim()) {
		return undefined;
	}
	const match = /^(\d+)(?:-(\d+))?$/.exec(value.trim());
	if (!match) {
		return null;
	}
	const start = Number(match[1]);
	const end = match[2] ? Number(match[2]) : start;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
		return null;
	}
	return { start, end };
}

function looksBinary(head: Buffer): boolean {
	return head.includes(0);
}

async function walk(
	dir: string,
	ignores: WorkspaceIgnore,
	visit: (file: string) => Promise<boolean | void>,
): Promise<boolean> {
	let entries: Dirent[] = [];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return true;
	}
	for (const entry of entries) {
		if (SKIP.has(entry.name)) {
			continue;
		}
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (await ignores.ignored(path, true, DEFAULT_IGNORE_OPTIONS)) {
				continue;
			}
			if (!(await walk(path, ignores, visit))) {
				return false;
			}
		} else if (entry.isFile()) {
			if (await ignores.ignored(path, false, DEFAULT_IGNORE_OPTIONS)) {
				continue;
			}
			if ((await visit(path)) === false) {
				return false;
			}
		}
	}
	return true;
}

async function readTextPrefix(path: string, size: number): Promise<string> {
	const head = await readHead(path, Math.min(size, TEXT_READ_BYTES));
	return head.toString('utf8');
}

function grepLimit(requested: unknown, fallback: number): number {
	const value = typeof requested === 'number' ? requested : typeof requested === 'string' ? Number(requested) : fallback;
	if (!Number.isFinite(value)) {
		return fallback;
	}
	return Math.min(MAX_GREP_MAX_HITS, Math.max(1, Math.round(value)));
}

async function readLineWindow(path: string, startLine: number, lines: number): Promise<string> {
	const from = Math.max(1, startLine) - 1;
	const count = Math.max(1, lines);
	const stream = createReadStream(path, { encoding: 'utf8' });
	const reader = createInterface({ input: stream, crlfDelay: Infinity });
	const slice: string[] = [];
	let index = 0;
	let more = false;
	try {
		for await (const line of reader) {
			if (index < from) {
				index += 1;
				continue;
			}
			if (slice.length < count) {
				slice.push(`${index + 1}\t${line}`);
				index += 1;
				continue;
			}
			more = true;
			break;
		}
	} finally {
		reader.close();
		stream.destroy();
	}
	const numbered = slice.join('\n');
	return more ? `${numbered}\n[...more lines]` : numbered;
}

function specs(settings: { grepMaxHits: number }): ToolSpec[] {
	return [
		{
			name: 'list_dir',
			description: 'List files and directories. A relative path resolves against the workspace.',
			capability: 'ro',
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema({ path: { type: 'string', description: 'Directory relative to the workspace root.' } }, ['path']),
			async execute(args, ctx) {
				const { path } = args as { path: string };
				const target = await readable(ctx, path);
				const entries = await readdir(target, { withFileTypes: true });
				const lines = entries
					.filter((entry) => entry.name !== '.DS_Store')
					.filter((entry) => !isDeniedRead(ctx.policy.workingDirectory, join(target, entry.name), ctx.policy.denyReadPaths))
					.map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'}\t${entry.name}`)
					.sort();
				return lines.join('\n') || '(empty)';
			},
		},
		{
			name: 'read_file',
			description:
				'Read a file. A relative path resolves against the workspace; the sandbox mode sets what is readable. Text is returned as UTF-8; PNG, JPEG, GIF and WebP images are attached to the model as image content; PDFs are read as page-marked text (install the PDF plugin), optionally with a page range. Optionally start at a line and limit the number of lines for text files.',
			capability: 'ro',
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema(
				{
					path: { type: 'string' },
					startLine: { type: 'number', description: '1-based first line. Text files only.' },
					lines: { type: 'number', description: 'How many lines to read. Text files only.' },
					pages: { type: 'string', description: 'PDF page range, e.g. "1-5". PDFs only.' },
				},
				['path'],
			),
			async execute(args, ctx) {
				const { path, startLine, lines, pages } = args as { path: string; startLine?: number; lines?: number; pages?: string };
				const target = await readable(ctx, path);
				const info = await stat(target);
				const head = await readHead(target, 1_024);
				if (sniffDocument(head)) {
					const range = parsePages(pages);
					if (range === null) {
						return `Error: "${pages}" is not a page range; use a page or a range such as 1-5.`;
					}
					if (!ctx.resolveReference) {
						return `Error: PDF support is not installed. Install "PDF documents" from Settings → Plugins → Install…`;
					}
					const resolved = await ctx.resolveReference(path, range ? { range: { ...range, unit: 'page' } } : undefined);
					const document = resolved?.attachments.find((part) => part.kind === 'document');
					if (document?.kind === 'document' && document.text) {
						return `Read PDF ${path}${document.pages ? ` (pages ${document.pages.start}-${document.pages.end}${document.pageCount ? ` of ${document.pageCount}` : ''})` : ''}:\n${document.text}`;
					}
					const problem = resolved?.errors?.[0]?.message;
					return `Error: ${problem ?? 'the PDF has no extractable text; scanned PDFs are not supported.'}`;
				}
				// A huge binary is not loaded just to learn it is an image; a header is enough.
				if (info.size > MAX_IMAGE_BYTES) {
					const probe = sniffImage(await readHead(target, 64 * 1024));
					if (probe) {
						return `Error: image ${path} (${probe.mime}, ${probe.width}x${probe.height}, ${info.size} bytes) is too large to attach (limit ${MAX_IMAGE_BYTES} bytes).`;
					}
				}
				if (startLine !== undefined || lines !== undefined) {
					const imageHead = sniffImage(head) ?? (info.size > head.length ? sniffImage(await readHead(target, 64 * 1024)) : undefined);
					if (imageHead) {
						return {
							content: `Read image ${path} (${imageHead.mime}, ${imageHead.width}x${imageHead.height}, ${info.size} bytes). startLine/lines were ignored; they apply to text files.`,
							images: [{ data: await readFile(target), mime: imageHead.mime, name: basename(path) }],
						};
					}
					if (looksLikeImagePath(path)) {
						return `Error: ${path} has an image extension but is not a valid PNG, JPEG, GIF or WebP image.`;
					}
					return readLineWindow(target, startLine ?? 1, lines ?? 200);
				}
				const probe = sniffImage(head) ?? (info.size > head.length ? sniffImage(await readHead(target, 64 * 1024)) : undefined);
				if (probe) {
					if (info.size > MAX_IMAGE_BYTES) {
						return `Error: image ${path} (${probe.mime}, ${probe.width}x${probe.height}, ${info.size} bytes) is too large to attach (limit ${MAX_IMAGE_BYTES} bytes).`;
					}
					const data = await readFile(target);
					return {
						content: `Read image ${path} (${probe.mime}, ${probe.width}x${probe.height}, ${data.byteLength} bytes).`,
						images: [{ data, mime: probe.mime, name: basename(path) }],
					};
				}
				if (looksLikeImagePath(path)) {
					return `Error: ${path} has an image extension but is not a valid PNG, JPEG, GIF or WebP image.`;
				}
				const text = info.size > TEXT_READ_BYTES ? await readTextPrefix(target, info.size) : (await readFile(target)).toString('utf8');
				if (text.length > TEXT_READ_CAP || info.size > TEXT_READ_BYTES) {
					return `${text.slice(0, TEXT_READ_CAP)}\n[...truncated, ${info.size > TEXT_READ_BYTES ? `${info.size} bytes` : `${text.length} chars`}]`;
				}
				return text;
			},
		},
		{
			name: 'grep_files',
			description:
				'Search files with a regular expression. A relative path resolves against the workspace. Skips gitignored, binary and oversized files. Returns path:line:text matches.',
			capability: 'ro',
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema(
				{
					pattern: { type: 'string' },
					path: { type: 'string', description: 'Directory or file to search. Defaults to the workspace root.' },
					max: { type: 'number', description: 'Maximum matches to return. Defaults to the grepMaxHits setting.' },
				},
				['pattern'],
			),
			async execute(args, ctx) {
				const { pattern, path = '.', max } = args as { pattern: string; path?: string; max?: number };
				const regex = new RegExp(pattern, 'i');
				const limit = grepLimit(max, settings.grepMaxHits);
				const root = await readable(ctx, path);
				const info = await stat(root);
				const workspace = ctx.policy.workingDirectory;
				const ignores = new WorkspaceIgnore(workspace);
				const hits: string[] = [];
				const skipped: string[] = [];
				let truncated = false;
				const inflight = new Set<Promise<void>>();
				const search = async (file: string): Promise<void> => {
					if (hits.length >= limit) {
						truncated = true;
						return;
					}
					let size = 0;
					try {
						size = (await stat(file)).size;
					} catch {
						return;
					}
					if (size > GREP_MAX_FILE_BYTES) {
						skipped.push(`${relative(workspace, file)} (${size} bytes)`);
						return;
					}
					let head: Buffer;
					try {
						head = await readHead(file, GREP_HEAD_BYTES);
					} catch {
						return;
					}
					if (looksBinary(head)) {
						skipped.push(`${relative(workspace, file)} (binary)`);
						return;
					}
					let text = '';
					try {
						text = size <= GREP_HEAD_BYTES ? head.toString('utf8') : await readFile(file, 'utf8');
					} catch {
						return;
					}
					const lines = text.split('\n');
					for (let index = 0; index < lines.length; index += 1) {
						if (hits.length >= limit) {
							truncated = true;
							return;
						}
						const line = lines[index]!;
						if (regex.test(line)) {
							hits.push(`${relative(workspace, file)}:${index + 1}:${line.trim().slice(0, 240)}`);
						}
					}
				};
				const enqueue = async (file: string): Promise<boolean> => {
					if (hits.length >= limit) {
						truncated = true;
						return false;
					}
					const task = search(file).finally(() => inflight.delete(task));
					inflight.add(task);
					if (inflight.size >= GREP_CONCURRENCY) {
						await Promise.race(inflight);
					}
					return hits.length < limit;
				};
				if (info.isDirectory()) {
					await walk(root, ignores, async (file) => {
						if (isDeniedRead(workspace, file, ctx.policy.denyReadPaths)) {
							return;
						}
						return enqueue(file);
					});
				} else if (!isDeniedRead(workspace, root, ctx.policy.denyReadPaths)) {
					await enqueue(root);
				}
				await Promise.all(inflight);
				if (hits.length > limit) {
					hits.length = limit;
				}
				if (hits.length >= limit) {
					truncated = true;
				}
				const notes: string[] = [];
				if (truncated) {
					notes.push(`[...truncated at ${limit} hits]`);
				}
				if (skipped.length) {
					notes.push(`[...skipped ${skipped.length} file(s): ${skipped.slice(0, 8).join(', ')}${skipped.length > 8 ? ', …' : ''}]`);
				}
				const body = hits.join('\n') || '(no matches)';
				return notes.length ? `${body}\n${notes.join('\n')}` : body;
			},
		},
		{
			name: 'write_file',
			description: 'Create or replace a UTF-8 file. A relative path resolves against the workspace; the sandbox mode sets what is writable.',
			capability: 'rw',
			trackedWrite: true,
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
			async execute(args, ctx) {
				const { path, content } = args as { path: string; content: string };
				const target = await writable(ctx, path);
				// A file that did not exist before this write is the session's own: the gate may later let
				// it be removed without asking. Any error other than ENOENT means "assume it existed".
				let existed = true;
				try {
					await lstat(target);
				} catch (error) {
					existed = (error as NodeJS.ErrnoException).code !== 'ENOENT';
				}
				// A new file's missing parents are new too: the session owns that whole subtree.
				const createdDir = await missingAncestor(dirname(target), ctx.policy.workingDirectory);
				const write = async () => {
					await mkdir(dirname(target), { recursive: true });
					await writeFile(target, content);
				};
				if (ctx.edit) {
					await ctx.edit(target, write);
				} else {
					await write();
				}
				if (createdDir) {
					ctx.noteCreatedDir?.(createdDir);
				}
				if (!existed) {
					ctx.noteCreated?.(target);
				}
				return `wrote ${path} (${content.length} chars)`;
			},
		},
		{
			name: 'edit_text',
			description: 'Replace the first occurrence of exact text in a file. A relative path resolves against the workspace. Use read_file first to copy the text precisely.',
			capability: 'rw',
			trackedWrite: true,
			needsNetwork: false,
			needsWorkspace: true,
			parameters: objectSchema({ path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } }, ['path', 'old', 'new']),
			async execute(args, ctx) {
				const { path, old, new: replacement } = args as { path: string; old: string; new: string };
				const target = await writable(ctx, path);
				// The read is inside the tracked-write callback, so the per-path lock covers the whole
				// read-check-write: a parallel subagent cannot change the file between them.
				const write = async (): Promise<void> => {
					const text = await readFile(target, 'utf8');
					if (!text.includes(old)) {
						throw new Error(`the old text was not found in ${path}`);
					}
					await writeFile(target, text.replace(old, replacement));
				};
				if (ctx.edit) {
					await ctx.edit(target, write);
				} else {
					await write();
				}
				return `patched ${path}`;
			},
		},
	];
}

export function fsTools(ctx: Context): void {
	const current = () => ctx.settings.get();
	for (const spec of specs({
		get grepMaxHits() {
			return current().grepMaxHits;
		},
	})) {
		ctx.tools.register(spec);
	}
}
fsTools.inject = ['tools', 'settings'];
