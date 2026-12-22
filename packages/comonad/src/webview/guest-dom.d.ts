// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Converted chat/settings guests still treat querySelector results as HTML controls.
 * `hidden` stays `boolean | string` so this does not conflict with HTMLElement.
 */
interface Element {
	hidden: boolean | string;
	dataset: DOMStringMap;
	disabled: boolean;
	title: string;
	value: string;
	checked: boolean;
	src: string;
	alt: string;
	type: string;
	tabIndex: number;
	inert: boolean;
	focus(): void;
	click(): void;
}

interface Window {
	__comonadComposer?: {
		create(...args: any[]): any;
	};
	__comonadMarkdown?: {
		render(text: string): string;
		highlightCode?(code: string, lang?: string): string;
	};
	mermaid?: any;
}
