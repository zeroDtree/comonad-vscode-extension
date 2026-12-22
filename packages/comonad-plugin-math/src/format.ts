// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The source forms the copy handler writes back. Math always comes back as `$...$` / `$$...$$`,
 * never the `\(...\)` / `\[...\]` form a model may have used: the user asked for Markdown math.
 */

/** The Markdown source of a formula, given its inner TeX. */
export function wrapTex(tex: unknown, display: boolean): string {
	const source = String(tex ?? '');
	if (!source.trim()) {
		return '';
	}
	if (display) {
		const body = source.replace(/^\n+|\n+$/g, '');
		return body.includes('\n') ? `$$\n${body}\n$$` : `$$${body}$$`;
	}
	return `$${source}$`;
}

/** A backtick run longer than any in the text, never shorter than `minimum`. */
function backticksFor(text: unknown, minimum: number): string {
	let longest = 0;
	for (const match of String(text).matchAll(/`+/g)) {
		longest = Math.max(longest, match[0].length);
	}
	return '`'.repeat(Math.max(minimum, longest + 1));
}

/** A code fence long enough to contain the text. */
export function fenceFor(text: unknown): string {
	return backticksFor(text, 3);
}

/** Inline code with a delimiter the text itself does not contain: one backtick, unless it has a run. */
export function inlineCode(text: unknown): string {
	const value = String(text ?? '');
	const fence = backticksFor(value, 1);
	const padding = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
	return `${fence}${padding}${value}${padding}${fence}`;
}

/**
 * True when a selection covers the whole code block it came from. A trailing newline on either
 * side does not make a full block count as a fragment.
 */
export function selectsWholeBlock(block: unknown, selected: unknown): boolean {
	const full = String(block ?? '').replace(/\n$/, '');
	return full.length > 0 && String(selected ?? '').replace(/\n$/, '') === full;
}
