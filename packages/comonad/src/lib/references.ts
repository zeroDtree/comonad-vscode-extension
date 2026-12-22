// SPDX-License-Identifier: AGPL-3.0-only
import { MAX_REFERENCES, asReferenceLike, referenceKey } from './reference-format';
import { pinyinOfPath, type PinyinMatch } from './pinyin';
import type { AttachmentPart, ReferenceRequest } from './types';

/**
 * The mention picker's vocabulary. `@` is an entry point to the picker, not a reference: only a
 * picked item becomes a {@link ReferenceRequest}. Nothing in this module scans prose for `@`
 * tokens, and resolution lives in `services/references`.
 *
 * Display notation (`formatReference`) is the one place a reference is written back as text; it is
 * for picker rows and chips, never parsed again. The notation and the request shape live in
 * `reference-format`, so a surface can import them without the picker's ranking.
 */

export { MAX_REFERENCES, asReferenceLike, formatReference, quotePath, referenceKey } from './reference-format';
export type { ReferenceKind, ReferenceLike } from './reference-format';

export interface PositionLike {
	line: number;
	character: number;
}

export interface RangeLike {
	start: PositionLike;
	end: PositionLike;
}

/** The structural part of a `vscode.DocumentSymbol` this module needs. */
export interface SymbolLike {
	name: string;
	range: RangeLike;
	children?: readonly SymbolLike[];
}

/** The first prose mark ends a picker query. Brackets are not included so paths keep them. */
const QUERY_END = /[，。；：！？、,;!?…]/;
const MAX_LIMIT = 200;

/** The typed context one attachment came from; the request is the user's pick, the rest the read. */
export function referenceOfAttachment(part: AttachmentPart): ReferenceRequest | undefined {
	const source = part.source;
	if (source?.request) {
		return asReferenceRequests([source.request])[0];
	}
	if (!source?.path) {
		return undefined;
	}
	if (part.kind === 'text') {
		if (part.form === 'folder') {
			const path = source.path.replace(/\/+$/, '');
			return path ? { kind: 'folder', path } : undefined;
		}
		if (part.form === 'symbol' && source.symbol) {
			return { kind: 'symbol', path: source.path, symbol: source.symbol };
		}
		if (part.form === 'file' && source.range?.unit === 'line') {
			return { kind: 'file', path: source.path, range: { start: source.range.start, end: source.range.end } };
		}
	}
	return { kind: 'file', path: source.path };
}

/**
 * The explicit references a webview asked to send. The webview is not trusted: malformed entries
 * are dropped, duplicates collapse and the count is bounded. `limit` exists because the reference
 * service owns the budget number and this module must not import it.
 */
export function asReferenceRequests(value: unknown, limit = MAX_REFERENCES): ReferenceRequest[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const requests: ReferenceRequest[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const request = asReferenceLike(item);
		if (!request) {
			continue;
		}
		const key = referenceKey(request);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		requests.push(request);
		if (requests.length >= Math.max(1, Math.min(limit, MAX_REFERENCES))) {
			break;
		}
	}
	return requests;
}

/**
 * NFC plus the width folding a Chinese IME forces on a user: `＠`, `／`, full-width Latin and
 * digits become their ASCII forms, and one ideographic space becomes a normal space. Lowercased.
 */
export function fold(text: string): string {
	return text
		.normalize('NFC')
		.replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
		.replace(/　/g, ' ')
		.toLowerCase();
}

/**
 * The picker's query: trimmed, cut at the first prose mark, then folded. The cut comes first
 * because folding turns `：` into `:`, after which it could no longer be told apart from a real
 * line-range or `symbol:` colon.
 */
export function normalizeQuery(text: string): string {
	const trimmed = text.trim();
	const cut = trimmed.search(QUERY_END);
	return fold(cut < 0 ? trimmed : trimmed.slice(0, cut)).trim();
}

/** One picker candidate, pre-folded (and with pinyin when its name has Han) for repeated queries. */
export interface PathEntry {
	/** The path exactly as it is written into the composer. */
	path: string;
	/** Folded path, used for literal matching. */
	lower: string;
	/** Folded basename, used for the stronger literal tiers. */
	base: string;
	/** Pinyin haystacks; `undefined` when the path has no Han character. */
	pinyin?: PinyinMatch;
}

/** Build the reusable form of one path. */
export function pathEntry(path: string): PathEntry {
	const lower = fold(path);
	return {
		path,
		lower,
		base: lower.slice(lower.lastIndexOf('/') + 1),
		pinyin: pinyinOfPath(path),
	};
}

/**
 * Query-ranked entries for the mention picker. Literal matches always outrank pinyin ones: exact
 * basename, basename prefix, path substring, then pinyin (exact/full prefix, basename initials,
 * initials at a path-segment boundary, full substring), and the character subsequence last.
 * Initials sit above a full substring because short ASCII queries otherwise hit syllable
 * boundaries inside unrelated names (`gy` inside `yongyou`). Empty queries stay in path order.
 */
export function rankEntries(query: string, entries: readonly PathEntry[], limit = 25): PathEntry[] {
	const needle = normalizeQuery(query);
	// A pinyin haystack is ASCII, so only a pure ASCII query with a letter can use one, and a
	// single letter is too noisy to be worth it.
	const withPinyin = needle.length >= 2 && /^[a-z0-9]+$/.test(needle) && /[a-z]/.test(needle);
	const scored: { entry: PathEntry; score: number[] }[] = [];
	for (const entry of entries) {
		const lower = entry.lower;
		const base = entry.base;
		let score: number[] | null = null;
		if (!needle) {
			score = [lower.split('/').length, lower.length];
		} else if (base === needle) {
			score = [0, lower.length];
		} else if (base.startsWith(needle)) {
			score = [1, base.length, lower.length];
		} else {
			const at = lower.indexOf(needle);
			if (at >= 0) {
				score = [2, at, lower.length];
			} else {
				if (withPinyin && entry.pinyin) {
					score = rankPinyin(needle, entry);
				}
				if (!score) {
					let matched = 0;
					let gaps = 0;
					for (let index = 0; index < lower.length && matched < needle.length; index += 1) {
						if (lower[index] === needle[matched]) {
							matched += 1;
						} else {
							gaps += 1;
						}
					}
					if (matched === needle.length) {
						score = [8, gaps, lower.length];
					}
				}
			}
		}
		if (score) {
			scored.push({ entry, score });
		}
	}
	scored.sort((left, right) => {
		const length = Math.min(left.score.length, right.score.length);
		for (let index = 0; index < length; index += 1) {
			if (left.score[index] !== right.score[index]) {
				return left.score[index]! - right.score[index]!;
			}
		}
		return left.entry.path.localeCompare(right.entry.path);
	});
	return scored.slice(0, Math.max(1, Math.min(limit, MAX_LIMIT))).map((entry) => entry.entry);
}

/** The pinyin tiers for one entry, or `null` when its haystacks do not contain the query. */
function rankPinyin(needle: string, entry: PathEntry): number[] | null {
	const pinyin = entry.pinyin;
	if (!pinyin) {
		return null;
	}
	const baseFull = pinyin.full.slice(pinyin.full.lastIndexOf('/') + 1);
	const baseInitials = pinyin.initials.slice(pinyin.initials.lastIndexOf('/') + 1);
	if (baseFull === needle) {
		return [3, pinyin.full.length];
	}
	if (baseFull.startsWith(needle)) {
		return [4, baseFull.length, entry.lower.length];
	}
	if (baseInitials.startsWith(needle)) {
		return [5, baseInitials.length, entry.lower.length];
	}
	const segment = pinyin.initials.split('/').find((part) => part.startsWith(needle));
	if (segment !== undefined) {
		return [6, pinyin.initials.indexOf(segment), entry.lower.length];
	}
	const at = pinyin.full.indexOf(needle);
	return at < 0 ? null : [7, at, entry.lower.length];
}

/**
 * Query-ranked paths for the mention picker; the path-string form of {@link rankEntries}. The
 * picker itself ranks pre-built entries so a keystroke does not refold every path.
 */
export function rankPaths(query: string, paths: readonly string[], limit = 25): string[] {
	return rankEntries(query, paths.map(pathEntry), limit).map((entry) => entry.path);
}

/**
 * The smallest symbol range whose dotted name ends with `name` — a method inside a class beats the
 * class when both match the leaf name. Returns `undefined` when nothing matches.
 */
export function findSymbolRange(entries: readonly SymbolLike[], name: string): RangeLike | undefined {
	const wanted = name.split('.').filter(Boolean);
	if (!wanted.length) {
		return undefined;
	}
	let found: RangeLike | undefined;
	const visit = (symbols: readonly SymbolLike[], trail: readonly string[]): void => {
		for (const symbol of symbols) {
			const here = [...trail, symbol.name];
			if (here.length >= wanted.length && here.slice(here.length - wanted.length).join('.') === wanted.join('.')) {
				found = found ? smaller(symbol.range, found) : symbol.range;
			}
			if (symbol.children?.length) {
				visit(symbol.children, here);
			}
		}
	};
	visit(entries, []);
	return found;
}

function smaller(candidate: RangeLike, current: RangeLike): RangeLike {
	if (candidate.start.line !== current.start.line) {
		return candidate.start.line > current.start.line ? candidate : current;
	}
	if (candidate.start.character !== current.start.character) {
		return candidate.start.character > current.start.character ? candidate : current;
	}
	if (candidate.end.line !== current.end.line) {
		return candidate.end.line < current.end.line ? candidate : current;
	}
	return candidate.end.character <= current.end.character ? candidate : current;
}
