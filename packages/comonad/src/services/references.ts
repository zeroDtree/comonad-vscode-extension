// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { Service, type Context } from 'cordis';
import { MAX_DOCUMENT_BYTES, sniffDocument } from '../lib/attachments';
import { MAX_IMAGE_BYTES, sniffImage } from '../lib/images';
import { formatReference, referenceKey } from '../lib/references';
import { guardPath, isDeniedRead, PathEscapeError } from '../lib/sandbox';
import { WorkspaceIgnore, type IgnoreOptions } from '../lib/workspace-ignore';
import type {
	AttachmentPart,
	AttachmentSource,
	DocumentAttachment,
	ImageAttachment,
	ReferenceRequest,
	ReferenceResolution,
	ResolvedPart,
	SandboxMode,
	SessionPolicy,
	SourceRange,
	TextAttachment,
} from '../lib/types';

/**
 * Explicit `@` references, as one core service.
 *
 * A reference is a structured {@link ReferenceRequest} the mention picker produced; nothing here
 * scans prose for `@` tokens. This service owns the part that touches the workspace: path guards,
 * type recognition, budgets, and the stable framing inputs. Every part it produces is stamped with
 * the request it came from (`source.request`), so a later edit can reuse an unchanged reference
 * without reading the file again. Resolvers may add formats; the core still decides placement,
 * clamping and rendering. It deliberately does not import `vscode` — the VS Code text/symbol
 * providers are registered by the UI layer, and the headless test kernel uses the filesystem
 * fallback.
 */

declare module 'cordis' {
	interface Context {
		references: References;
	}
}

export interface ReferenceScope {
	workingDirectory: string;
	sandboxMode: SandboxMode;
	denyReadPaths: readonly string[];
	/** Discovery-only switches for the  picker; resolution itself does not read them. */
	ignore?: IgnoreOptions;
}

export function scopeOf(policy: Pick<SessionPolicy, 'workingDirectory' | 'sandboxMode' | 'denyReadPaths'>): ReferenceScope {
	return {
		workingDirectory: policy.workingDirectory,
		sandboxMode: policy.sandboxMode,
		denyReadPaths: policy.denyReadPaths,
	};
}

export interface ReferenceLimits {
	perReference: number;
	total: number;
	references: number;
	folderEntries: number;
	mentionItems: number;
	/** Files the picker indexes before it starts truncating a very large workspace. */
	indexFiles: number;
	queryChars: number;
	maxReadBytes: number;
	maxImageBytes: number;
	maxImages: number;
	maxImageTotalBytes: number;
	maxDocumentBytes: number;
	maxDocuments: number;
	maxDocumentPages: number;
	maxDocumentTotalPages: number;
	maxDocumentText: number;
}

export const REFERENCE_LIMITS: ReferenceLimits = {
	perReference: 20_000,
	total: 60_000,
	references: 20,
	folderEntries: 200,
	mentionItems: 25,
	indexFiles: 50_000,
	queryChars: 256,
	maxReadBytes: 2_000_000,
	maxImageBytes: MAX_IMAGE_BYTES,
	maxImages: 6,
	maxImageTotalBytes: 12 * 1024 * 1024,
	maxDocumentBytes: MAX_DOCUMENT_BYTES,
	maxDocuments: 4,
	maxDocumentPages: 20,
	maxDocumentTotalPages: 40,
	maxDocumentText: 60_000,
};

export interface TextReader {
	read(absolute: string): Promise<string>;
}

export interface SymbolProvider {
	/** 1-based inclusive line range of the smallest symbol matching `name`. */
	range(absolute: string, name: string): Promise<SourceRange | undefined>;
}

export interface UriLike {
	scheme: string;
	fsPath: string;
}

export interface ClaimInput {
	reference: ReferenceRequest;
	path: string;
	displayPath: string;
	size: number;
	head: Uint8Array;
}

export interface ResolveInput extends ClaimInput {
	readText(maxBytes: number): Promise<string>;
	readBytes(maxBytes: number): Promise<Uint8Array>;
	store(data: Uint8Array, name?: string): Promise<Omit<ImageAttachment, 'origin'> | Omit<DocumentAttachment, 'origin'>>;
	limits: ReferenceLimits;
	signal: AbortSignal;
}

export interface ReferenceResolver {
	id: string;
	/** Lower claims first. Built-in text is the fallback, after every registered resolver. */
	priority?: number;
	mimes?: readonly string[];
	extensions?: readonly string[];
	claim(input: ClaimInput): boolean | Promise<boolean>;
	resolve(input: ResolveInput): Promise<ResolvedPart[]>;
}

export type ResolveResult = ReferenceResolution;

/**
 * The one pool every reference of a turn draws from. Explicit picks and native selections may share
 * it, so a request that both surfaces produce is read once and paid for once.
 */
type WholeFile = 'source' | 'content';

export interface ReferenceBudget {
	/** Accepted references so far; `REFERENCE_LIMITS.references` caps it. */
	references: number;
	/** Text characters the accepted parts hold together. */
	text: number;
	images: number;
	imageBytes: number;
	documents: number;
	pages: number;
	/** `referenceKey`s already handled in this turn, so a repeat is skipped rather than read again. */
	seen: Set<string>;
}

/** A fresh, empty turn budget; `resolveAll`/`resolveUris` make one when the caller passes none. */
export function createReferenceBudget(): ReferenceBudget {
	return { references: 0, text: 0, images: 0, imageBytes: 0, documents: 0, pages: 0, seen: new Set<string>() };
}

interface OneResult {
	attachments: AttachmentPart[];
	notice?: string;
	error?: { token: string; message: string };
}

const IGNORED = new Set(['node_modules', '.git', 'bower_components', '.next', 'dist', 'out', 'build', 'vendor']);

export class References extends Service {
	static inject = ['attachments', 'settings'];

	private readonly resolvers: ReferenceResolver[] = [];
	private textReader: TextReader | undefined;
	private symbols: SymbolProvider | undefined;

	constructor(ctx: Context) {
		super(ctx, 'references');
	}

	/** Adds a resolver, or replaces the one with the same id. Registration is an effect of the caller. */
	register(resolver: ReferenceResolver): () => void {
		const at = this.resolvers.findIndex((entry) => entry.id === resolver.id);
		if (at >= 0) {
			this.resolvers.splice(at, 1);
		}
		this.resolvers.push(resolver);
		this.resolvers.sort((left, right) => (left.priority ?? 100) - (right.priority ?? 100));
		return () => this.unregister(resolver.id);
	}

	unregister(id: string): void {
		const at = this.resolvers.findIndex((entry) => entry.id === id);
		if (at >= 0) {
			this.resolvers.splice(at, 1);
		}
	}

	/** The UI's text reader; until one is registered, files are read as UTF-8. */
	provideTextReader(reader: TextReader): () => void {
		this.textReader = reader;
		return () => {
			if (this.textReader === reader) {
				this.textReader = undefined;
			}
		};
	}

	/** The UI's symbol search; without it, `@symbol` reports that search is unavailable. */
	provideSymbols(symbols: SymbolProvider): () => void {
		this.symbols = symbols;
		return () => {
			if (this.symbols === symbols) {
				this.symbols = undefined;
			}
		};
	}

	/** Whether the picker should present this type as supported. */
	supports(extension: string, mime?: string): boolean {
		const ext = extension.toLowerCase().replace(/^\./, '');
		if (mime === 'application/pdf' || ext === 'pdf') {
			return this.resolvers.some(
				(resolver) =>
					resolver.mimes?.includes('application/pdf') ||
					resolver.extensions?.some((value) => value.toLowerCase().replace(/^\./, '') === 'pdf'),
			);
		}
		return true;
	}

	/**
	 * Resolve explicit references, in the order the surface sent them. A repeated `referenceKey` is
	 * read once, and the whole turn stays inside `REFERENCE_LIMITS`.
	 */
	async resolveAll(
		requests: readonly ReferenceRequest[],
		scope: ReferenceScope,
		signal: AbortSignal,
		budget: ReferenceBudget = createReferenceBudget(),
	): Promise<ResolveResult> {
		return this.resolveEach(requests, scope, signal, budget, 'source');
	}

	/** Resolve one path, for a tool or a surface that already knows which file it means. */
	async resolvePath(
		path: string,
		scope: ReferenceScope,
		signal: AbortSignal,
		options: { range?: SourceRange } = {},
	): Promise<ResolveResult> {
		if (!scope.workingDirectory.trim()) {
			return { attachments: [], errors: [{ token: path, message: 'no working directory is set' }] };
		}
		const reference: ReferenceRequest = {
			kind: 'file',
			path,
			...(options.range ? { range: { start: options.range.start, end: options.range.end } } : {}),
		};
		const result = await this.resolveOne(reference, scope, signal, createReferenceBudget(), 'content');
		return {
			attachments: result.attachments,
			notices: result.notice ? [result.notice] : undefined,
			errors: result.error ? [result.error] : undefined,
		};
	}

	/**
	 * Fill the text of a PDF that was attached as bytes (the composer's drag/paste path). The `@` path
	 * already carries text; this is the one place a stored document is parsed after the fact.
	 */
	async completeDocument(part: DocumentAttachment, signal: AbortSignal): Promise<DocumentAttachment> {
		if (part.text !== undefined || part.textUnavailable) {
			return part;
		}
		const read = this.ctx.attachments.read(part.id);
		if (!read) {
			return { ...part, textUnavailable: true, text: '[PDF bytes are unavailable]' };
		}
		const displayPath = part.source?.path ?? part.name ?? part.id;
		const reference: ReferenceRequest = part.source?.request
			? stamp(part.source.request)
			: { kind: 'file', path: displayPath };
		const head = read.data.subarray(0, 8 * 1024);
		const resolver = this.claiming(reference, part.id, displayPath, read.data.byteLength, head);
		if (!resolver) {
			return {
				...part,
				textUnavailable: true,
				text: '[PDF text extraction is unavailable: install the PDF documents plugin]',
			};
		}
		const input: ResolveInput = {
			reference,
			path: part.id,
			displayPath,
			size: read.data.byteLength,
			head,
			readText: async () => '',
			readBytes: async () => new Uint8Array(read.data),
			store: async () => part,
			limits: REFERENCE_LIMITS,
			signal,
		};
		try {
			const parts = await resolver.resolve(input);
			const document = parts.find((entry): entry is Omit<DocumentAttachment, 'origin'> => entry.kind === 'document');
			return document
				? { ...part, ...document, origin: part.origin, source: { ...(document.source ?? {}), ...(part.source ?? {}) } }
				: { ...part, textUnavailable: true };
		} catch (error) {
			return { ...part, textUnavailable: true, text: `[PDF could not be read: ${reasonOf(error)}]` };
		}
	}

	/** Resolve VS Code's native references; non-file schemes are ignored. */
	async resolveUris(
		uris: readonly UriLike[],
		scope: ReferenceScope,
		signal: AbortSignal,
		budget: ReferenceBudget = createReferenceBudget(),
	): Promise<ResolveResult> {
		const requests: ReferenceRequest[] = [];
		for (const uri of uris) {
			if (uri.scheme === 'file' && uri.fsPath.trim()) {
				// Normalize to the same workspace-relative form an explicit pick uses, so one file
				// selected by both surfaces shares a `referenceKey` and the turn budget.
				requests.push({ kind: 'file', path: relativePath(scope.workingDirectory, uri.fsPath) ?? uri.fsPath });
			}
		}
		return this.resolveEach(requests, scope, signal, budget, 'source');
	}

	private async resolveEach(
		requests: readonly ReferenceRequest[],
		scope: ReferenceScope,
		signal: AbortSignal,
		budget: ReferenceBudget,
		wholeFile: WholeFile,
	): Promise<ResolveResult> {
		if (!scope.workingDirectory.trim() || !requests.length) {
			return { attachments: [] };
		}
		const attachments: AttachmentPart[] = [];
		const notices: string[] = [];
		const errors: { token: string; message: string }[] = [];
		for (const request of requests) {
			// A skill pick is never read as a file: the mention expansion already injected its body
			// into the turn text, so it is skipped whole — no attachment, no error, no budget spent.
			if (request.kind === 'skill') {
				continue;
			}
			signal.throwIfAborted();
			const key = referenceKey(request);
			if (budget.seen.has(key)) {
				continue;
			}
			budget.seen.add(key);
			const token = tokenOf(request, scope.workingDirectory);
			if (budget.references >= REFERENCE_LIMITS.references || budget.text >= REFERENCE_LIMITS.total) {
				const notice = `${token} omitted: reference budget reached`;
				notices.push(notice);
				attachments.push(note(`[reference ${token} omitted: reference budget reached]`, 'note', request));
				continue;
			}
			budget.references += 1;
			const result = await this.resolveOne(request, scope, signal, budget, wholeFile);
			attachments.push(...result.attachments);
			if (result.notice) {
				notices.push(result.notice);
			}
			if (result.error) {
				errors.push(result.error);
			}
		}
		return { attachments, notices: notices.length ? notices : undefined, errors: errors.length ? errors : undefined };
	}

	private async resolveOne(
		request: ReferenceRequest,
		scope: ReferenceScope,
		signal: AbortSignal,
		budget: ReferenceBudget,
		wholeFile: WholeFile,
	): Promise<OneResult> {
		// Defensive: a skill ref is not a path. The list path skips skill picks before budget; this
		// covers any other caller of the per-request dispatch.
		if (request.kind === 'skill') {
			return { attachments: [] };
		}
		try {
			const absolute = await guardPath(scope.workingDirectory, request.path, {
				access: 'read',
				sandboxMode: scope.sandboxMode,
				denyReadPaths: scope.denyReadPaths,
			});
			const info = await stat(absolute);
			const displayPath = relativePath(scope.workingDirectory, absolute) ?? request.path;
			if (request.kind === 'folder') {
				if (!info.isDirectory()) {
					throw new Error('not a folder');
				}
				return { attachments: [await this.folderPart(request, absolute, displayPath, scope)] };
			}
			if (info.isDirectory()) {
				throw new Error('it is a folder; add a trailing / to reference the folder');
			}
			if (request.kind === 'symbol') {
				return { attachments: [await this.symbolPart(request, absolute, displayPath, info.size)] };
			}
			const head = await readHead(absolute, 8 * 1024);
			const image = sniffImage(head);
			if (image) {
				return await this.imagePart(request, absolute, displayPath, info.size, budget);
			}
			if (sniffDocument(head)) {
				const resolver = this.claiming(request, absolute, displayPath, info.size, head);
				if (!resolver) {
					throw new Error(
						'PDF support is not installed. Install "PDF documents" from Settings → Plugins → Install…',
					);
				}
				return await this.pluginPart(resolver, request, absolute, displayPath, info.size, head, budget, signal);
			}
			if (request.kind === 'file' && !request.range && wholeFile === 'source') {
				// A bare @file is a source reference: path and size only. The contents arrive when the
				// reader selects a range, and a tool can still read the file with `resolvePath`.
				return { attachments: [await this.sourcePart(request, absolute, displayPath, info.size, head)] };
			}
			const resolver = await this.claimingAsync(request, absolute, displayPath, info.size, head);
			if (resolver) {
				return await this.pluginPart(resolver, request, absolute, displayPath, info.size, head, budget, signal);
			}
			return await this.textPart(request, absolute, displayPath, info.size, head, budget);
		} catch (error) {
			// An explicit reference that cannot be read is always reported: the user picked it, so a
			// silent omission would look like the model ignored it.
			if (signal.aborted) {
				throw error;
			}
			const token = tokenOf(request, scope.workingDirectory);
			const message = reasonOf(error);
			return {
				attachments: [note(`[reference ${token} could not be read: ${message}]`, 'error', request)],
				error: { token, message },
			};
		}
	}

	private claiming(reference: ReferenceRequest, path: string, displayPath: string, size: number, head: Uint8Array): ReferenceResolver | undefined {
		const input: ClaimInput = { reference, path, displayPath, size, head };
		for (const resolver of this.resolvers) {
			const pdf =
				resolver.mimes?.includes('application/pdf') ||
				resolver.extensions?.some((ext) => ext.toLowerCase().replace(/^\./, '') === 'pdf');
			if (!pdf) {
				continue;
			}
			try {
				if (resolver.claim(input)) {
					return resolver;
				}
			} catch {
				// A claim that throws is a claim that did not happen; the next resolver gets a look.
			}
		}
		return undefined;
	}

	private async claimingAsync(
		reference: ReferenceRequest,
		path: string,
		displayPath: string,
		size: number,
		head: Uint8Array,
	): Promise<ReferenceResolver | undefined> {
		const input: ClaimInput = { reference, path, displayPath, size, head };
		for (const resolver of this.resolvers) {
			try {
				if (await resolver.claim(input)) {
					return resolver;
				}
			} catch {
				// A broken plugin must not take the turn down; the text fallback still runs.
			}
		}
		return undefined;
	}

	private async pluginPart(
		resolver: ReferenceResolver,
		reference: ReferenceRequest,
		path: string,
		displayPath: string,
		size: number,
		head: Uint8Array,
		budget: ReferenceBudget,
		signal: AbortSignal,
	): Promise<OneResult> {
		const input: ResolveInput = {
			reference,
			path,
			displayPath,
			size,
			head,
			readText: (maxBytes) => this.readText(path, size, maxBytes),
			readBytes: (maxBytes) => this.readBytes(path, size, maxBytes),
			store: (data, name) => this.store(data, name),
			limits: REFERENCE_LIMITS,
			signal,
		};
		const parts = await resolver.resolve(input);
		const attachments: AttachmentPart[] = [];
		for (const part of parts) {
			signal.throwIfAborted();
			attachments.push(this.accept(part, reference, displayPath, budget));
		}
		return { attachments };
	}

	private accept(part: ResolvedPart, request: ReferenceRequest, displayPath: string, budget: ReferenceBudget): AttachmentPart {
		const source: AttachmentSource = { ...(part.source ?? {}), path: displayPath, request: stamp(request) };
		if (part.kind === 'image') {
			if (budget.images >= REFERENCE_LIMITS.maxImages) {
				throw new Error('the image budget for one turn is reached');
			}
			budget.images += 1;
			return { ...part, origin: 'reference', source };
		}
		if (part.kind === 'document') {
			const pages = part.pages ? part.pages.end - part.pages.start + 1 : part.pageCount ?? 1;
			if (budget.documents >= REFERENCE_LIMITS.maxDocuments || budget.pages + pages > REFERENCE_LIMITS.maxDocumentTotalPages) {
				throw new Error(`PDF page budget reached for ${formatReference(request)}`);
			}
			budget.documents += 1;
			budget.pages += pages;
			const clipped = part.text ? this.clipText(part.text, budget, REFERENCE_LIMITS.maxDocumentText) : undefined;
			return {
				...part,
				text: clipped?.text,
				truncated: part.truncated || clipped?.truncated === true,
				origin: 'reference',
				// `pages` is what the resolver actually included; the request keeps the asked-for pages.
				source: part.pages ? { ...source, range: part.pages } : source,
			};
		}
		const text = this.clipText(part.text, budget, REFERENCE_LIMITS.perReference);
		return { ...part, text: text.text, truncated: part.truncated || text.truncated, origin: 'reference', source };
	}

	private clipText(text: string, budget: ReferenceBudget, perPart: number): { text: string; truncated: boolean } {
		const room = Math.max(0, Math.min(perPart, REFERENCE_LIMITS.total - budget.text));
		if (text.length <= room) {
			budget.text += text.length;
			return { text, truncated: false };
		}
		const clipped = text.slice(0, room);
		budget.text += clipped.length;
		return { text: clipped, truncated: true };
	}

	private async imagePart(
		request: ReferenceRequest,
		absolute: string,
		displayPath: string,
		size: number,
		budget: ReferenceBudget,
	): Promise<OneResult> {
		if (size > REFERENCE_LIMITS.maxImageBytes) {
			throw new Error(`the image is larger than ${REFERENCE_LIMITS.maxImageBytes / 1_048_576} MB`);
		}
		if (budget.images >= REFERENCE_LIMITS.maxImages) {
			throw new Error('the image budget for one turn is reached');
		}
		if (budget.imageBytes + size > REFERENCE_LIMITS.maxImageTotalBytes) {
			throw new Error('the images together are over the 12 MiB limit');
		}
		const bytes = await readFile(absolute);
		if (bytes.byteLength > REFERENCE_LIMITS.maxImageBytes) {
			throw new Error(`the image is larger than ${REFERENCE_LIMITS.maxImageBytes / 1_048_576} MB`);
		}
		const stored = await this.ctx.attachments.putImage(bytes, displayPath);
		budget.images += 1;
		budget.imageBytes += bytes.byteLength;
		return {
			attachments: [{ ...stored, origin: 'reference', source: { path: displayPath, request: stamp(request) } }],
		};
	}

	/**
	 * A whole-file pick carries its identity, not its body: the prompt gets the path and a line/size
	 * count, and the model must open the file with a tool when it needs the contents.
	 */
	private async sourcePart(
		request: ReferenceRequest,
		absolute: string,
		displayPath: string,
		size: number,
		head: Uint8Array,
	): Promise<TextAttachment> {
		let hash: string | undefined;
		let detail = `${Math.max(1, Math.round(size / 1024))} KB`;
		if (size <= REFERENCE_LIMITS.maxReadBytes && !hasNul(head)) {
			try {
				const text = await this.readText(absolute, size, REFERENCE_LIMITS.maxReadBytes);
				const normalized = text.replaceAll('\r\n', '\n');
				const count = normalized.length ? normalized.split('\n').length - (normalized.endsWith('\n') ? 1 : 0) : 0;
				detail = `${count} line${count === 1 ? '' : 's'}`;
				hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
			} catch {
				// The size is enough metadata when the body cannot be read for a count.
			}
		}
		return {
			kind: 'text',
			origin: 'reference',
			form: 'source',
			source: { path: displayPath, ...(hash ? { hash } : {}), request: stamp(request) },
			text: `${displayPath} · ${detail} — contents not attached`,
		};
	}

	private async textPart(
		request: ReferenceRequest,
		absolute: string,
		displayPath: string,
		size: number,
		head: Uint8Array,
		budget: ReferenceBudget,
	): Promise<OneResult> {
		if (size > REFERENCE_LIMITS.maxReadBytes) {
			throw new Error(`it is larger than ${Math.round(REFERENCE_LIMITS.maxReadBytes / 1_000_000)} MB`);
		}
		if (hasNul(head)) {
			throw new Error('it is not a text file');
		}
		const text = await this.readText(absolute, size, REFERENCE_LIMITS.maxReadBytes);
		const lines = text.replaceAll('\r\n', '\n').split('\n');
		const start = request.range?.start ?? 1;
		if (start > lines.length) {
			throw new Error(`line ${start} is past the end (${lines.length} lines)`);
		}
		const end = Math.min(request.range?.end ?? lines.length, lines.length);
		if (end < start) {
			throw new Error('the line range is empty');
		}
		const numbered = lines.slice(start - 1, end).map((line, index) => `${start + index}\t${line}`).join('\n');
		const clipped = this.clipText(numbered, budget, REFERENCE_LIMITS.perReference);
		const part: TextAttachment = {
			kind: 'text',
			origin: 'reference',
			form: 'file',
			source: {
				path: displayPath,
				// The lines actually read; the user's request stays separate, so a clipped range is visible.
				...(request.range ? { range: { start, end, unit: 'line' } } : {}),
				hash: createHash('sha256').update(text).digest('hex').slice(0, 16),
				request: stamp(request),
			},
			text: clipped.text,
			truncated: clipped.truncated,
		};
		return { attachments: [part] };
	}

	private async folderPart(
		request: ReferenceRequest,
		absolute: string,
		displayPath: string,
		scope: ReferenceScope,
	): Promise<TextAttachment> {
		const config = this.ctx.settings.get();
		const ignoreOptions: IgnoreOptions = {
			excludeGitignored: config.excludeGitignoredFromReferences,
			excludeComonad: config.excludeComonadFromReferences,
		};
		const ignores = new WorkspaceIgnore(scope.workingDirectory);
		const entries: string[] = [];
		let omitted = 0;
		const walk = async (directory: string, prefix: string): Promise<void> => {
			const children = await readdir(directory, { withFileTypes: true });
			children.sort((left, right) => left.name.localeCompare(right.name));
			for (const child of children) {
				if (IGNORED.has(child.name) || child.isSymbolicLink()) {
					continue;
				}
				const path = prefix ? `${prefix}/${child.name}` : child.name;
				const absoluteChild = `${directory}${sep}${child.name}`;
				if (isDeniedRead(scope.workingDirectory, absoluteChild, scope.denyReadPaths)) {
					continue;
				}
				const relativeChild = relativePath(scope.workingDirectory, absoluteChild) ?? path;
				if (await ignores.ignored(relativeChild, child.isDirectory(), ignoreOptions)) {
					continue;
				}
				if (entries.length >= REFERENCE_LIMITS.folderEntries) {
					omitted += 1;
					continue;
				}
				if (child.isDirectory()) {
					entries.push(`${path}/`);
					await walk(absoluteChild, path);
				} else if (child.isFile()) {
					entries.push(path);
				}
			}
		};
		await walk(absolute, '');
		const text = entries.length ? entries.join('\n') : '(empty)';
		const clipped = clip(text, REFERENCE_LIMITS.perReference);
		return {
			kind: 'text',
			origin: 'reference',
			form: 'folder',
			source: { path: `${displayPath}/`, request: stamp(request) },
			text: `${clipped.text}${omitted ? `\n[+${omitted} more]` : ''}`,
			truncated: clipped.truncated,
		};
	}

	private async symbolPart(
		request: ReferenceRequest,
		absolute: string,
		displayPath: string,
		size: number,
	): Promise<TextAttachment> {
		if (!this.symbols) {
			throw new Error('symbol search is not available here');
		}
		const range = await this.symbols.range(absolute, request.symbol ?? '');
		if (!range) {
			throw new Error(`symbol ${request.symbol ?? ''} was not found`);
		}
		const text = await this.readText(absolute, size, REFERENCE_LIMITS.maxReadBytes);
		const lines = text.replaceAll('\r\n', '\n').split('\n');
		const start = Math.max(1, range.start);
		const end = Math.min(range.end, lines.length);
		if (end < start) {
			throw new Error('the symbol range is empty');
		}
		const numbered = lines.slice(start - 1, end).map((line, index) => `${start + index}\t${line}`).join('\n');
		const clipped = clip(numbered, REFERENCE_LIMITS.perReference);
		return {
			kind: 'text',
			origin: 'reference',
			form: 'symbol',
			// The resolved range, not the request's: a symbol request names no lines.
			source: { path: displayPath, symbol: request.symbol, range: { start, end, unit: 'line' }, request: stamp(request) },
			text: clipped.text,
			truncated: clipped.truncated,
		};
	}

	private async readText(absolute: string, size: number, maxBytes: number): Promise<string> {
		if (size > maxBytes) {
			throw new Error(`it is larger than ${Math.round(maxBytes / 1_000_000)} MB`);
		}
		return this.textReader ? this.textReader.read(absolute) : readFile(absolute, 'utf8');
	}

	private async readBytes(absolute: string, size: number, maxBytes: number): Promise<Uint8Array> {
		if (size > maxBytes) {
			throw new Error(`it is larger than ${Math.round(maxBytes / 1_048_576)} MB`);
		}
		const data = await readFile(absolute);
		// pdf.js rejects Node's Buffer subclass; hand it a plain view of the same bytes.
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}

	private async store(
		data: Uint8Array,
		name?: string,
	): Promise<Omit<ImageAttachment, 'origin'> | Omit<DocumentAttachment, 'origin'>> {
		if (sniffImage(data)) {
			return this.ctx.attachments.putImage(data, name);
		}
		if (sniffDocument(data)) {
			return this.ctx.attachments.putDocument(data, name);
		}
		throw new Error('the resolver produced bytes that are neither an image nor a PDF');
	}
}

export const referencesPlugin = References;

/** A note or an error the user (and the transcript chip) needs, stamped with its request. */
function note(text: string, form: 'note' | 'error', request?: ReferenceRequest): TextAttachment {
	return {
		kind: 'text',
		origin: 'reference',
		form,
		source: {
			...(request?.path ? { path: request.path } : {}),
			...(request ? { request: stamp(request) } : {}),
		},
		text,
	};
}

/** A copy of a request, so a stored part never aliases the caller's object. */
function stamp(request: ReferenceRequest): ReferenceRequest {
	return {
		kind: request.kind,
		path: request.path,
		...(request.range ? { range: { start: request.range.start, end: request.range.end } } : {}),
		...(request.symbol ? { symbol: request.symbol } : {}),
	};
}

/** The notation a failed pick is reported as: never an absolute path, which the chip already lacks. */
function tokenOf(request: ReferenceRequest, workspace: string): string {
	if (!isAbsolute(request.path)) {
		return formatReference(request);
	}
	const display = relativePath(workspace, request.path) ?? basename(request.path);
	return formatReference({ ...request, path: display });
}

/** A path in an error message: an absolute path never reaches the user, the token already names it. */
const PATH_IN_MESSAGE = /(?:file:\/\/|[A-Za-z]:[\\/]|\/)[^\s'"]+/;

/**
 * Why one reference failed, in words the user can act on. A Node error code is precise (`ENOENT`,
 * `EACCES`, `ENOTDIR`); a message that carries a path is replaced, because the absolute path an fs
 * error embeds says nothing a reader can use.
 */
function reasonOf(error: unknown): string {
	if (error instanceof PathEscapeError) {
		return 'outside the workspace';
	}
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) {
		return code;
	}
	const message = describeError(error);
	return PATH_IN_MESSAGE.test(message) ? 'it could not be read' : message;
}

function hasNul(head: Uint8Array): boolean {
	return head.includes(0);
}

function clip(text: string, limit: number): { text: string; truncated: boolean } {
	if (text.length <= limit) {
		return { text, truncated: false };
	}
	return { text: `${text.slice(0, limit)}\n[... truncated, ${text.length - limit} chars]`, truncated: true };
}

async function readHead(path: string, size: number): Promise<Uint8Array> {
	const handle = await open(path, 'r');
	try {
		const buffer = Buffer.alloc(size);
		const { bytesRead } = await handle.read(buffer, 0, size, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

function relativePath(root: string, file: string): string | undefined {
	const path = relative(root, file).split(sep).join('/');
	return !path || path.startsWith('../') || path === '..' ? undefined : path;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
