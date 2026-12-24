// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Comonad settings webview. Tabs over Comonad settings, saved to the scope the selector names.
 */
import type { SettingsGuestMessage, SettingsHostMessage } from '../lib/settings-protocol';

declare function acquireVsCodeApi(): {
	postMessage(message: SettingsGuestMessage): void;
	getState(): any;
	setState(state: unknown): void;
};

(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const $ = (id: string): any => document.getElementById(id);
	const post = (message: SettingsGuestMessage): void => vscode.postMessage(message);

	let state: any = null;
	// The Models tab's probe rows: kept beside state so a wholesale state push never wipes them.
	let providerStatus = [];
	let ready = false;
	let activeTab = (vscode.getState() || {}).tab || 'agent';
	// The Inspect tab's own sub-tab: the tool policy flow, the plugin dependency view, or the
	// assembled message sequence. The message sequence is read on demand, not with every state push.
	let activeInspect = (vscode.getState() || {}).inspect || 'flow';
	let inspectPromptsData: any = null;
	let inspectPromptsLoading = false;
	let inspectMessageDialog: any = null;
	let inspectMessageDialogOpener: any = null;
	let dirs = { path: '', parent: '', entries: [], error: '' };
	let dirFilter = '';
	let dirsTimer = 0;

	/** The small per-document preference bag: the remembered tab, scope and sidebar width. */
	const store = {
		get: () => vscode.getState() || {},
		set: (patch?: any) => vscode.setState({ ...(vscode.getState() || {}), ...patch }),
	};

	const status = (text?: any, isError?: any) => {
		const node = $('save-status');
		if (!node) {
			return;
		}
		node.textContent = text || '';
		node.hidden = !text;
		node.title = text || '';
		node.dataset.tip = text || '';
		node.classList.toggle('error', Boolean(isError));
	};
	/** Explicit-save editors whose content differs from the last state the host pushed. */
	const dirtyEditors = new Set();
	const SAVE_BUTTONS = { providers: 'providers-save', mcp: 'mcp-save', routes: 'routes-save' };
	let pendingSave = '';
	let promptDirty = false;
	const editorDirty = (key?: any) => dirtyEditors.has(key);
	const editorSaveButton = (key?: any) => $(SAVE_BUTTONS[key] || '');
	function markDirty(key?: any, dirty: any = true) {
		if (dirty) {
			dirtyEditors.add(key);
		} else {
			dirtyEditors.delete(key);
		}
		const button = editorSaveButton(key);
		if (button) {
			button.disabled = !dirty;
			button.classList.toggle('is-dirty', dirty);
		}
		if (dirty) {
			status('Unsaved changes — save or discard them before leaving this page.', false);
		}
	}
	const hasDirtyEditors = () => dirtyEditors.size > 0 || promptDirty;
	// The scope selector names where a write lands.
	const SCOPE_HINTS = {
		user: 'Changes apply globally and become the default for every workspace.',
		workspace: 'Applies only to this workspace. Provider entries override matching ids; other user providers remain visible.',
		session: 'Applies only to this chat. New chats start from User/Workspace.',
	};
	const SCOPE_TITLES = {
		user: 'User — global defaults for every workspace',
		workspace: 'Workspace — this workspace only',
		session: 'Session — this chat only',
	};
	const SESSION_TABS = new Set(['agent', 'policies']);
	// The extension's first-paint answers: a fresh panel starts where the extension says, while a live
	// webview's remembered pick still wins. The paths let the first paint name the right file before
	// the state push arrives.
	const askedScope = document.querySelector('script[data-scope]');
	const askedFiles = {
		user: (askedScope && askedScope.dataset.userFile) || '',
		workspace: (askedScope && askedScope.dataset.workspaceFile) || '',
	};
	let activeScope = (vscode.getState() || {}).settingsScope || (askedScope && askedScope.dataset.scope) || 'user';
	let scopeInfo = {
		folderOpen: Boolean(askedScope && askedScope.dataset.folderOpen === 'true'),
		trusted: Boolean(askedScope && askedScope.dataset.trusted === 'true'),
		sessionAvailable: Boolean(askedScope && askedScope.dataset.sessionAvailable === 'true'),
		sessionTitle: (askedScope && askedScope.dataset.sessionTitle) || '',
	};
	const scopeAvailable = (scope?: any) =>
		scope === 'user' ||
		(scope === 'workspace' && Boolean(scopeInfo.folderOpen && scopeInfo.trusted)) ||
		(scope === 'session' && Boolean(scopeInfo.sessionAvailable));
	const scopeFile = (scope?: any) => {
		if (scope === 'session') {
			return '';
		}
		const files = (state && state.settingsFiles) || askedFiles;
		return scope === 'user' ? files.user || '~/.comonad/settings.json' : files.workspace || '';
	};

	/* ------------------------------------------------------------- scope selector */

	/**
	 * Redraws the scope controls for the current `activeScope` and `activeTab`. This has no scope
	 * side effects; `showTab()` calls it after every tab change so the Session button is re-enabled
	 * when the reader returns to Agent or Policies.
	 */
	function syncScopeControls() {
		for (const button of document.querySelectorAll('#scope-tabs .scope-tab')) {
			const name = button.dataset.scope;
			const on = name === activeScope;
			const available = scopeAvailable(name);
			button.classList.toggle('is-on', on);
			button.setAttribute('aria-checked', String(on));
			button.disabled = !available;
			let tip = SCOPE_TITLES[name] + ' — ' + SCOPE_HINTS[name];
			if (!available) {
				tip =
					name === 'session'
						? scopeInfo.sessionAvailable
							? 'Session scope is only available on the Agent and Policies tabs.'
							: 'Open a chat to use Session settings.'
						: scopeInfo.folderOpen
							? 'Trust this workspace to use workspace settings.'
							: 'Open a folder to use workspace settings.';
			}
			button.title = tip;
			button.dataset.tip = tip;
		}
		// Session can open every tab. Shared pages stay visible and read-only.
		for (const tab of document.querySelectorAll('#tabs .tab')) {
			if (!tab.dataset.baseTitle) {
				tab.dataset.baseTitle = tab.title;
			}
			tab.disabled = false;
			tab.classList.remove('is-scope-disabled');
			tab.title =
				activeScope === 'session' && !SESSION_TABS.has(tab.dataset.tab)
					? 'Shared across chats — this page is read-only in Session scope.'
					: tab.dataset.baseTitle;
		}
		const path = $('scope-path');
		const file = scopeFile(activeScope);
		path.title = file ? 'Open ' + file + ' in the editor' : 'Session settings are stored in this chat — no settings file.';
		path.dataset.tip = path.title;
		path.disabled = !file;
		path.setAttribute('aria-label', file ? 'Open ' + file + ' in the editor' : 'No settings file for this session');
		const reset = $('session-reset');
		if (reset) {
			reset.hidden = activeScope !== 'session' || !scopeInfo.sessionAvailable;
		}
		const overrides = $('session-overrides');
		if (overrides) {
			const keys = (state && state.session && state.session.overrides) || [];
			overrides.hidden = activeScope !== 'session' || !keys.length;
			overrides.textContent = keys.length ? 'This chat overrides: ' + keys.join(', ') : '';
		}
	}

	/**
	 * Draws the selector for one scope and remembers it. `validate` is what a state push uses: a
	 * persisted workspace scope falls back to User when the window has no trusted folder.
	 */
	function showScope(scope?: any, validate?: any) {
		if (scope !== 'user' && scope !== 'workspace' && scope !== 'session') {
			scope = 'user';
		}
		const fallback = scopeInfo.folderOpen && scopeInfo.trusted ? 'workspace' : 'user';
		if (validate && !scopeAvailable(scope)) {
			scope = fallback;
		}
		if (scope !== activeScope && hasDirtyEditors()) {
			status('Unsaved changes — save or discard them before switching scope.', true);
			return;
		}
		const previous = activeScope;
		activeScope = scope;
		store.set({ settingsScope: scope });
		if (previous !== scope) {
			post({ type: 'selectScope', scope });
		}
		syncScopeControls();
		if (state && previous !== scope) {
			renderActive();
			decorateFields();
			syncScopeFields();
		}
	}

	const scopeButtons = [...document.querySelectorAll('#scope-tabs .scope-tab')];
	for (const [index, button] of scopeButtons.entries()) {
		button.addEventListener('click', () => showScope(button.dataset.scope, true));
		button.addEventListener('keydown', (event?: any) => {
			let next = index;
			if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
				next = (index + 1) % scopeButtons.length;
			} else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
				next = (index - 1 + scopeButtons.length) % scopeButtons.length;
			} else {
				return;
			}
			event.preventDefault();
			scopeButtons[next].focus();
			scopeButtons[next].click();
		});
	}
	$('scope-path').addEventListener('click', () => {
		if (activeScope === 'session') {
			return;
		}
		post({ type: 'openConfig', scope: activeScope });
	});
	const sessionReset = $('session-reset');
	if (sessionReset) {
		sessionReset.addEventListener('click', () => post({ type: 'resetSession' }));
	}
	showScope(activeScope, false);

	/* ------------------------------------------------------------------ tabs */

	/* The Inspect tab's own sub-tabs: the tool policy flow, the plugin dependency tree and the
	   assembled message sequence. */
	function showInspect(name?: any) {
		if (!document.querySelector('.subtab[data-inspect="' + name + '"]')) {
			name = 'flow';
		}
		activeInspect = name;
		store.set({ tab: activeTab, inspect: name });
		for (const button of document.querySelectorAll('.subtab[data-inspect]')) {
			const on = button.dataset.inspect === name;
			button.classList.toggle('is-on', on);
			button.setAttribute('aria-selected', String(on));
		}
		for (const pane of document.querySelectorAll('[data-inspect-pane]')) {
			pane.hidden = pane.dataset.inspectPane !== name;
		}
		if (name !== 'prompts') {
			closeInspectMessageDialog();
		}
		if (name === 'plugins' && state) {
			renderPluginDeps();
		} else if (name === 'prompts') {
			requestInspectPrompts();
		}
		scheduleFlow();
	}

	for (const button of document.querySelectorAll('.subtab[data-inspect]')) {
		button.addEventListener('click', () => showInspect(button.dataset.inspect));
	}

	function showTab(name?: any) {
		if (!document.querySelector('.tab[data-tab="' + name + '"]')) {
			name = 'agent';
		}
		if (name !== activeTab && hasDirtyEditors()) {
			status('Unsaved changes — save or discard them before leaving this page.', true);
			return;
		}
		// A row's sheet belongs to the Prompts tab; leaving the tab puts it away. The assembled
		// message sheet belongs to Inspect → Prompts and must not survive a page switch either.
		closePromptDialog();
		closeInspectMessageDialog();
		activeTab = name;
		vscode.setState({ ...(vscode.getState() || {}), tab: name, inspect: activeInspect });
		if (activeScope === 'session' && !SESSION_TABS.has(name)) {
			status('This page is shared across chats — Session scope is read-only here.', false);
		}
		syncScopeControls();
		for (const tab of document.querySelectorAll('.tab')) {
			const on = tab.dataset.tab === name;
			tab.classList.toggle('is-on', on);
			tab.setAttribute('aria-selected', String(on));
			tab.tabIndex = on ? 0 : -1;
		}
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			pane.setAttribute('role', 'tabpanel');
			pane.id = 'pane-' + pane.dataset.pane;
			pane.setAttribute('aria-labelledby', 'tab-' + pane.dataset.pane);
			pane.hidden = pane.dataset.pane !== name;
		}
		if (name === 'inspect') {
			showInspect(activeInspect);
		}
		if (name === 'prompts') {
			// Paint the last slice (or "reading…") before asking for a fresh one, so reopening the tab
			// is never a blank page.
			renderPrompts();
			post({ type: 'prompts' });
		}
		if (name === 'models') {
			// Fresh rows on entry — the render itself must not post; it runs on every state push.
			post({ type: 'probeProviders' });
		}
		// Only the tab on screen is drawn — the pushes that landed while it was hidden are cached, and
		// this is where the cache is spent.
		renderActive();
		decorateFields();
		// A query keeps its results view across tab clicks; clearing it is handled by the tab listener.
		applySearch();
		scheduleFlow();
	}

	const tabButtons = [...document.querySelectorAll('.tab')];
	for (const tab of tabButtons) {
		tab.addEventListener('click', () => {
			if (search) {
				search.value = '';
			}
			showTab(tab.dataset.tab);
		});
		tab.addEventListener('keydown', (event?: any) => {
			const current = tabButtons.indexOf(tab);
			let next = current;
			if (event.key === 'ArrowDown') {
				next = (current + 1) % tabButtons.length;
			} else if (event.key === 'ArrowUp') {
				next = (current - 1 + tabButtons.length) % tabButtons.length;
			} else if (event.key === 'Home') {
				next = 0;
			} else if (event.key === 'End') {
				next = tabButtons.length - 1;
			} else {
				return;
			}
			event.preventDefault();
			tabButtons[next].focus();
			tabButtons[next].click();
		});
	}

	/* ------------------------------------------------------------------ sidebar width */

	// The sidebar fits its longest tab label by default (CSS `#side` max-content); dragging the
	// sash records a manual width over that, and past the minimum it becomes an icon rail.
	// Double-click (or Home/End on the focused sash) toggles the rail. `sideWidth === null` means
	// auto; the choice lives in the webview state beside the active tab, so it survives a reload.
	// Older state saved a fixed `sideWidth` before `sideMode` existed, so it starts auto again.
	const SIDE_RAIL = 52;
	const SIDE_MIN = 132;
	const SIDE_MAX = 380;
	const side = $('side');
	const resizer = $('side-resizer');
	const clampSide = (value?: any) => Math.max(SIDE_MIN, Math.min(SIDE_MAX, value));
	const savedSide = vscode.getState() || {};
	let sideWidth =
		savedSide.sideMode === 'manual' && Number.isFinite(Number(savedSide.sideWidth))
			? clampSide(Number(savedSide.sideWidth))
			: null;
	let sideCompact = Boolean(savedSide.sideCompact);
	const sideShownWidth = () =>
		sideCompact ? SIDE_RAIL : Math.round(side.getBoundingClientRect().width) || SIDE_MIN;
	const applySide = (persist?: any) => {
		if (!side || !resizer) {
			return;
		}
		side.classList.toggle('compact', sideCompact);
		side.style.width = sideCompact ? SIDE_RAIL + 'px' : sideWidth == null ? '' : sideWidth + 'px';
		resizer.setAttribute('aria-valuenow', String(sideShownWidth()));
		resizer.setAttribute('aria-valuemin', String(SIDE_RAIL));
		resizer.setAttribute('aria-valuemax', String(SIDE_MAX));
		if (persist) {
			store.set({ sideWidth, sideMode: sideWidth == null ? 'auto' : 'manual', sideCompact });
		}
	};
	applySide(false);
	if (side && resizer) {
		let drag: any = null;
		const end = (event?: any) => {
			if (drag === null) {
				return;
			}
			drag = null;
			document.body.classList.remove('resizing');
			if (resizer.hasPointerCapture?.(event.pointerId)) {
				resizer.releasePointerCapture(event.pointerId);
			}
			applySide(true);
		};
		resizer.addEventListener('pointerdown', (event?: any) => {
			if (event.button !== 0) {
				return;
			}
			drag = event.pointerId;
			resizer.setPointerCapture?.(event.pointerId);
			document.body.classList.add('resizing');
			event.preventDefault();
		});
		resizer.addEventListener('pointermove', (event?: any) => {
			if (drag === null) {
				return;
			}
			const width = event.clientX - side.getBoundingClientRect().left;
			if (width < SIDE_MIN - 12) {
				sideCompact = true;
			} else {
				sideCompact = false;
				sideWidth = clampSide(width);
			}
			applySide(false);
		});
		resizer.addEventListener('pointerup', end);
		resizer.addEventListener('pointercancel', end);
		resizer.addEventListener('dblclick', () => {
			sideCompact = !sideCompact;
			applySide(true);
		});
		resizer.addEventListener('keydown', (event?: any) => {
			const current = () =>
				sideWidth == null ? Math.round(side.getBoundingClientRect().width) || SIDE_MIN : sideWidth;
			if (event.key === 'ArrowLeft') {
				if (sideCompact) {
					return;
				}
				if (current() <= SIDE_MIN) {
					sideCompact = true;
				} else {
					sideWidth = clampSide(current() - 12);
				}
			} else if (event.key === 'ArrowRight') {
				if (sideCompact) {
					sideCompact = false;
				} else {
					sideWidth = clampSide(current() + 12);
				}
			} else if (event.key === 'Home') {
				sideCompact = true;
			} else if (event.key === 'End') {
				sideCompact = false;
				sideWidth = SIDE_MAX;
			} else {
				return;
			}
			event.preventDefault();
			applySide(true);
		});
	}

	/* ------------------------------------------------------------------ search */

	// The sidebar search is a real settings search: it indexes every pane, then swaps the page for a
	// grouped result list. A blank query restores the remembered tab.
	const search = $('search');
	const searchResults = $('search-results');
	const searchResultsList = $('search-results-list');
	let searchIndex = [];

	const plainText = (value?: any) => String(value ?? '').replace(/\s+/g, ' ').trim();

	function tabLabelOf(pane?: any) {
		const tab = document.querySelector('.tab[data-tab="' + pane + '"]');
		const label = tab && tab.querySelector('.tab-label');
		return label ? plainText(label.textContent) : pane;
	}

	function fieldLabelOf(field?: any) {
		const label = field.querySelector(':scope > label');
		return label ? plainText(label.textContent) : '';
	}

	function groupTitleOf(field?: any) {
		const group = field.closest('.group');
		const title = group && group.previousElementSibling;
		return title && title.classList.contains('group-title') ? plainText(title.textContent) : '';
	}

	/** The DOM is the source of truth: re-read it after each render so dynamic rows are searchable. */
	function buildSearchIndex() {
		searchIndex = [];
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			const paneName = pane.dataset.pane || '';
			const tab = tabLabelOf(paneName);
			for (const field of pane.querySelectorAll('.field')) {
				const label = fieldLabelOf(field);
				if (!label) {
					continue;
				}
				searchIndex.push({
					pane: paneName,
					tab,
					group: groupTitleOf(field),
					label,
					element: field,
					text: plainText(field.textContent).toLowerCase(),
				});
			}
			// Agent grant cards are repeated settings rows, not `.field` blocks.
			for (const card of pane.querySelectorAll('#subagent-rows .subagent-card')) {
				const name = card.querySelector('.subagent-name');
				const label = name ? plainText(name.textContent) : '';
				if (!label) {
					continue;
				}
				searchIndex.push({
					pane: paneName,
					tab,
					group: 'Agents',
					label,
					element: card,
					text: plainText(card.textContent).toLowerCase(),
				});
			}
		}
	}

	function setPanesVisible(name?: any) {
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			pane.hidden = pane.dataset.pane !== name;
		}
	}

	function searchResultButton(item?: any) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'search-result';
		const title = document.createElement('span');
		title.className = 'search-result-title';
		title.textContent = item.label;
		const meta = document.createElement('span');
		meta.className = 'search-result-meta';
		meta.textContent = [item.tab, item.group].filter(Boolean).join(' · ');
		button.append(title, meta);
		const hint = item.element.querySelector(':scope > .hint');
		if (hint && hint.textContent.trim()) {
			const line = document.createElement('span');
			line.className = 'search-result-hint';
			line.textContent = plainText(hint.textContent);
			button.append(line);
		}
		button.addEventListener('click', () => openSearchResult(item));
		return button;
	}

	function renderSearchResults(query?: any) {
		buildSearchIndex();
		searchResultsList.innerHTML = '';
		const matches = searchIndex.filter((item?: any) => item.text.includes(query));
		if (!matches.length) {
			const empty = document.createElement('p');
			empty.className = 'hint search-empty';
			empty.textContent = 'No settings match.';
			searchResultsList.append(empty);
			return;
		}
		let groupKey = '';
		for (const item of matches) {
			const nextKey = item.tab + '\u0000' + item.group;
			if (nextKey !== groupKey) {
				groupKey = nextKey;
				const heading = document.createElement('h2');
				heading.className = 'group-title search-result-group';
				heading.textContent = [item.tab, item.group].filter(Boolean).join(' · ');
				searchResultsList.append(heading);
			}
			searchResultsList.append(searchResultButton(item));
		}
	}

	function openSearchResult(item?: any) {
		if (search) {
			search.value = '';
		}
		searchResults.hidden = true;
		showTab(item.pane);
		requestAnimationFrame(() => {
			const target =
				item.element.isConnected
					? item.element
					: [...document.querySelectorAll('#subagent-rows .subagent-card')].find(
							(card?: any) => plainText(card.querySelector('.subagent-name')?.textContent) === item.label,
						) || item.element;
			target.scrollIntoView({ block: 'center', behavior: 'smooth' });
			target.classList.add('is-search-hit');
			setTimeout(() => target.classList.remove('is-search-hit'), 1600);
			const control = target.querySelector('input, select, textarea, button');
			if (control) {
				control.focus({ preventScroll: true });
			}
		});
	}

	function applySearch() {
		if (!search || !searchResults || !searchResultsList) {
			return;
		}
		const query = search.value.trim().toLowerCase();
		if (!query) {
			searchResults.hidden = true;
			setPanesVisible(activeTab);
			buildSearchIndex();
			return;
		}
		searchResults.hidden = false;
		for (const pane of document.querySelectorAll('section[data-pane]')) {
			pane.hidden = true;
		}
		renderSearchResults(query);
	}

	/**
	 * The form's visual template: classify direct short controls for the two-column row, and connect
	 * each visible hint with its control for assistive technology. Textareas stay vertical.
	 */
	let fieldSeq = 0;
	function decorateFields() {
		for (const field of document.querySelectorAll('#content .field')) {
			if (!field.closest('.budget-grid')) {
				const rows = [...field.querySelectorAll(':scope > .row')];
				const structural = Boolean(
					field.querySelector(
						':scope > #pr-wrap, :scope > .provider-list, :scope > .table-scroll, :scope > table, :scope > .plugin-config, :scope > dl, :scope > .diagram',
					),
				);
				const actionOnlyRow = rows.find(
					(row?: any) => row.querySelector('button') && !row.querySelector('input, select, textarea'),
				);
				const directControl = field.querySelector(
					':scope > select.control, :scope > input.control, :scope > label.check, :scope > button',
				);
				const stack =
					Boolean(field.querySelector(':scope > textarea.control')) ||
					structural ||
					rows.some((row?: any) => row.querySelector('input, select, textarea'));
				field.classList.toggle('field--stack', stack);
				field.classList.toggle('field--row', !stack && Boolean(directControl || actionOnlyRow));
				field.classList.toggle('field--actions', Boolean(actionOnlyRow));
			}
			const hint = field.querySelector(':scope > .hint');
			if (hint) {
				if (!hint.id) {
					hint.id = 'field-hint-' + ++fieldSeq;
				}
				for (const control of field.querySelectorAll('input, select, textarea')) {
					if (!control.getAttribute('aria-describedby')) {
						control.setAttribute('aria-describedby', hint.id);
					}
				}
			}
		}
	}

	if (search) {
		search.addEventListener('input', () => {
			applySearch();
		});
		search.addEventListener('keydown', (event?: any) => {
			if (event.key === 'Escape') {
				search.value = '';
				applySearch();
				search.blur();
			}
		});
		document.addEventListener('keydown', (event?: any) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
				event.preventDefault();
				search.focus();
				search.select();
			}
		});
	}
	/* ------------------------------------------------------------------ form */

	/** The short display name of a settings choice: the part before " — ". */
	function choiceName(label?: any) {
		const text = String(label ?? '');
		const [name] = text.split(' — ');
		return (name || text).trim();
	}

	// `label — detail` pairs stay complete in `option.title`; callers that need the short form
	// choose it explicitly, so model/provider labels are never truncated.
	function option(items?: any, current?: any) {
		const option = document.createElement('option');
		option.value = items[0];
		option.textContent = items[1];
		option.selected = items[0] === current;
		return option;
	}

	/** A field the user is in is left alone: a state push can land in the middle of a keystroke. */
	function put(node?: any, value?: any) {
		const wanted = String(value ?? '');
		if (node && document.activeElement !== node && node.value !== wanted) {
			node.value = wanted;
		}
	}

	function fillSelect(node?: any, items?: any, current?: any) {
		if (!node || document.activeElement === node) {
			return;
		}
		if (!node.options) {
			return;
		}
		node.innerHTML = '';
		for (const entry of Object.entries(items || {})) {
			const optionNode = option(entry, current);
			optionNode.textContent = choiceName(entry[1]);
			optionNode.title = String(entry[1] ?? '');
			node.append(optionNode);
		}
		if (current !== undefined && node.value !== current) {
			node.append(option([current, current], current));
		}
		// The closed control names only the short value; the full text stays in its tooltip.
		const selected = node.options ? node.options[node.selectedIndex] : undefined;
		node.title = selected ? String(selected.title || selected.textContent || '') : '';
	}

	/** Unique providers behind the model choices, in first-appearance order. */
	function providersIn(models?: any) {
		const rows = [];
		const seen = new Set();
		for (const m of models || []) {
			if (!m || !m.id || m.id === 'auto') {
				continue;
			}
			const entryId = m.id.split(':')[0];
			if (!entryId || seen.has(entryId)) {
				continue;
			}
			seen.add(entryId);
			const name = m.providerLabel || entryId;
			rows.push({ id: entryId, label: m.definitionId && entryId !== m.definitionId ? name + ' (' + entryId + ')' : name });
		}
		return rows;
	}

	/** The model id behind a choice: `modelId` when present, else the part after the provider. */
	function modelIdOf(m?: any) {
		if (!m) {
			return '';
		}
		if (typeof m.modelId === 'string' && m.modelId) {
			return m.modelId;
		}
		const ref = String(m.id || '');
		const colon = ref.indexOf(':');
		return colon >= 0 ? ref.slice(colon + 1) : ref;
	}

	/** A model option's text: its display name, the id when they differ, then the key/base hint. */
	function modelOptionText(m?: any) {
		const entryId = String(m.id || '').split(':')[0] || '';
		const id = modelIdOf(m);
		let text = String(m.description || '').replace(/https?:\/\/\S+/g, '');
		if (entryId) {
			text = text.replace(new RegExp('^' + entryId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' · '), '');
		}
		if (id && text.indexOf(id + ' · ') === 0) {
			text = text.slice(id.length + 3);
		} else if (id && text === id) {
			text = '';
		}
		text = text.replace(/\s*·\s*·\s*/g, ' · ').replace(/^\s*·\s*/, '').replace(/\s+$/, '');
		const label = String(m.label || '').trim() || id || String(m.id || '');
		const head = label && id && label !== id ? label + ' — ' + id : label || id;
		return text ? head + ' · ' + text : head;
	}

	let modelComboSeq = 0;

	/** The text a closed combobox shows: the selected option's display name. */
	function selectedModelText(select?: any) {
		if (!select || !select.options || select.selectedIndex < 0) {
			return '';
		}
		const selected = select.options[select.selectedIndex];
		return selected ? String(selected.textContent || selected.value || '') : '';
	}

	/** The structured rows behind a model select, falling back to its options for older pushes. */
	function modelComboRows(select?: any) {
		if (Array.isArray(select._modelChoices) && select._modelChoices.length) {
			return select._modelChoices;
		}
		return Array.from((select && select.options) || []).map((row?: any) => ({
			id: String(row.value || ''),
			modelId: modelIdOf({ id: String(row.value || '') }),
			label: String(row.textContent || row.value || ''),
		}));
	}

	/** Every whitespace token must appear in the label, id or hint: "deepseek flash" works. */
	function modelComboMatches(row?: any, query?: any) {
		if (!query) {
			return true;
		}
		const haystack = [row.label, row.modelId, row.providerLabel, row.description, row.id]
			.filter(Boolean)
			.join(' ')
			.toLowerCase();
		return query
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean)
			.every((token?: any) => haystack.includes(token));
	}

	function setModelComboActive(select?: any, index?: any, scroll: any = true) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		const options = combo.menu.querySelectorAll('.model-combo-option');
		if (!options.length) {
			combo.active = -1;
			return;
		}
		const next = Math.max(0, Math.min(index, options.length - 1));
		combo.active = next;
		for (let i = 0; i < options.length; i++) {
			const on = i === next;
			options[i].classList.toggle('is-active', on);
			options[i].setAttribute('aria-selected', String(on));
		}
		if (scroll && typeof options[next].scrollIntoView === 'function') {
			options[next].scrollIntoView({ block: 'nearest' });
		}
	}

	function renderModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		const query = combo.open ? String(combo.input.value || '').trim() : '';
		const rows = modelComboRows(select).filter((row?: any) => modelComboMatches(row, query));
		combo.rows = rows;
		combo.menu.innerHTML = '';
		if (!rows.length) {
			const empty = document.createElement('div');
			empty.className = 'model-combo-empty';
			empty.textContent = 'No models match';
			combo.menu.append(empty);
			combo.active = -1;
		} else {
			const current = rows.findIndex((row?: any) => String(row.id) === String(select.value));
			rows.forEach((row?: any, index?: any) => {
				const button = document.createElement('button');
				button.type = 'button';
				button.className = 'model-combo-option';
				button.setAttribute('role', 'option');
				button.tabIndex = -1;
				const label = document.createElement('span');
				label.className = 'model-combo-label';
				label.textContent = String(row.label || row.modelId || row.id || '');
				button.append(label);
				const id = modelIdOf(row);
				if (id && id !== label.textContent) {
					const note = document.createElement('span');
					note.className = 'model-combo-id';
					note.textContent = id;
					button.append(note);
				}
				button.addEventListener('mousedown', (event?: any) => event.preventDefault());
				button.addEventListener('mouseenter', () => setModelComboActive(select, index, false));
				button.addEventListener('click', () => pickModelCombo(select, row));
				combo.menu.append(button);
			});
			setModelComboActive(select, current >= 0 ? current : 0, false);
		}
		combo.menu.hidden = !combo.open;
		combo.input.setAttribute('aria-expanded', String(Boolean(combo.open)));
	}

	function syncModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		const row = modelComboRows(select).find((item?: any) => String(item.id) === String(select.value));
		combo.input.value = row ? String(row.label || row.modelId || row.id || '') : selectedModelText(select);
	}

	function openModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		combo.open = true;
		combo.input.value = '';
		renderModelCombo(select);
		combo.input.select();
	}

	function closeModelCombo(select?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		combo.open = false;
		combo.menu.hidden = true;
		combo.input.setAttribute('aria-expanded', 'false');
		syncModelCombo(select);
	}

	function pickModelCombo(select?: any, row?: any) {
		const combo = select && select._combo;
		if (!combo) {
			return;
		}
		combo.open = false;
		combo.menu.hidden = true;
		combo.input.setAttribute('aria-expanded', 'false');
		select.value = String(row.id ?? '');
		select.dispatchEvent(new Event('change', { bubbles: true }));
		syncModelCombo(select);
		combo.input.blur();
	}

	/** A native select plus a type-to-filter combobox: the select stays the value and change source. */
	function enhanceModelSelect(select?: any) {
		if (!select || select._combo || !select.parentNode || typeof select.parentNode.insertBefore !== 'function') {
			return;
		}
		const wrap = document.createElement('div');
		wrap.className = 'model-combo';
		const input = document.createElement('input');
		input.className = 'control model-combo-input';
		input.type = 'text';
		input.autocomplete = 'off';
		input.spellcheck = false;
		input.placeholder = 'Search models — name or id';
		input.setAttribute('role', 'combobox');
		input.setAttribute('aria-autocomplete', 'list');
		input.setAttribute('aria-expanded', 'false');
		const menu = document.createElement('div');
		menu.className = 'model-combo-menu';
		menu.hidden = true;
		menu.setAttribute('role', 'listbox');
		const menuId = 'model-combo-' + (++modelComboSeq);
		menu.id = menuId;
		input.setAttribute('aria-controls', menuId);
		select.parentNode.insertBefore(wrap, select);
		wrap.append(input, menu, select);
		select.classList.add('model-combo-native');
		select.tabIndex = -1;
		select.setAttribute('aria-hidden', 'true');
		select._combo = { wrap, input, menu, rows: [], active: -1, open: false };
		select.addEventListener('change', () => {
			if (!select._combo || !select._combo.open) {
				syncModelCombo(select);
			}
		});
		input.addEventListener('focus', () => openModelCombo(select));
		input.addEventListener('click', () => {
			if (!select._combo.open) {
				openModelCombo(select);
			}
		});
		input.addEventListener('input', () => {
			select._combo.open = true;
			renderModelCombo(select);
		});
		input.addEventListener('keydown', (event?: any) => {
			const combo = select._combo;
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				if (!combo.open) {
					openModelCombo(select);
				}
				setModelComboActive(select, combo.active + (event.key === 'ArrowDown' ? 1 : -1));
			} else if (event.key === 'Enter') {
				if (!combo.open) {
					openModelCombo(select);
					return;
				}
				event.preventDefault();
				if (combo.active >= 0 && combo.rows[combo.active]) {
					pickModelCombo(select, combo.rows[combo.active]);
				}
			} else if (event.key === 'Escape') {
				event.preventDefault();
				closeModelCombo(select);
			} else if (event.key === 'Tab') {
				closeModelCombo(select);
			}
		});
		input.addEventListener('blur', () => {
			setTimeout(() => {
				if (select._combo && !select._combo.wrap.contains(document.activeElement)) {
					closeModelCombo(select);
				}
			}, 120);
		});
		syncModelCombo(select);
	}

	function refreshModelCombo(select?: any) {
		if (!select) {
			return;
		}
		if (!select._combo) {
			enhanceModelSelect(select);
		}
		if (!select._combo) {
			return;
		}
		if (!select._combo.open) {
			syncModelCombo(select);
		}
	}

	/** The model half of a pair: the models one provider lists, keeping a stored ref visible. */
	function fillModelOptions(node?: any, models?: any, entryId?: any, currentRef?: any) {
		if (!node) {
			return;
		}
		if (document.activeElement === node || (node._combo && node._combo.wrap.contains(document.activeElement))) {
			return;
		}
		node.innerHTML = '';
		if (entryId === 'auto') {
			const auto = (models || []).find((m?: any) => m.id === 'auto');
			node.append(option(['auto', auto && auto.description ? 'Auto — ' + auto.description : 'Auto'], ''));
			node.value = 'auto';
			node._modelChoices = [{ id: 'auto', modelId: 'auto', label: 'Auto' }];
			refreshModelCombo(node);
			return;
		}
		if (entryId === '') {
			node.append(option(['', "Chat's own model"], ''));
			node.value = '';
			node._modelChoices = [{ id: '', modelId: '', label: "Chat's own model" }];
			refreshModelCombo(node);
			return;
		}
		const rows = (models || []).filter((m?: any) => m && m.id && m.id !== 'auto' && m.id.split(':')[0] === entryId);
		for (const m of rows) {
			node.append(option([m.id, modelOptionText(m)], ''));
		}
		const owned = Boolean(currentRef) && currentRef.split(':')[0] === entryId;
		const desired = owned ? currentRef : rows.length ? rows[0].id : '';
		const choices = rows.slice();
		if (desired && !rows.some((m?: any) => m.id === desired)) {
			node.append(option([desired, desired], ''));
			choices.push({ id: desired, modelId: modelIdOf({ id: desired }), label: desired });
		}
		node.value = desired;
		node._modelChoices = choices;
		refreshModelCombo(node);
	}

	function fillModels(models?: any, current?: any, prefix?: any) {
		prefix = prefix || '';
		const provNode = $(prefix + 'model-provider');
		const node = $(prefix + 'model');
		if (!node) {
			return;
		}
		// The pair moves together: a push never rewrites either half mid-interaction.
		if ((provNode && document.activeElement === provNode) || document.activeElement === node) {
			return;
		}
		const ref = String(current || 'auto');
		const entryId = ref.split(':')[0] || 'auto';
		const providers = providersIn(models);
		if (!providers.length) {
			// The list is empty (a disconnected local host, or no provider at all). A stored ref still
			// belongs on screen: hiding it and leaving the stale combo text was the contradiction the
			// user saw as "No providers configured" above a named model.
			if (provNode) {
				provNode.innerHTML = '';
				if (ref && ref !== 'auto' && entryId) {
					provNode.append(option([entryId, entryId], ''));
					provNode.value = entryId;
					provNode.disabled = false;
				} else {
					provNode.append(option(['', 'No providers configured'], ''));
					provNode.value = '';
					provNode.disabled = true;
				}
			}
			node.innerHTML = '';
			if (ref && ref !== 'auto') {
				const label = ref + '  (unavailable)';
				node.append(option([ref, label], ''));
				node.value = ref;
				node.disabled = false;
				node._modelChoices = [{ id: ref, modelId: modelIdOf({ id: ref }), label }];
			} else {
				node.append(option(['', 'Add a provider…'], ''));
				node.value = '';
				node.disabled = true;
				node._modelChoices = [];
			}
			refreshModelCombo(node);
			return;
		}
		if (provNode) {
			provNode.disabled = false;
			provNode.innerHTML = '';
			provNode.append(option(['auto', 'Auto'], ''));
			for (const p of providers) {
				provNode.append(option([p.id, p.label], ''));
			}
			provNode.value = entryId;
			if (provNode.value !== entryId) {
				provNode.append(option([entryId, entryId], entryId));
			}
		}
		node.disabled = false;
		fillModelOptions(node, models, entryId, ref);
	}

	/** The routing pair: provider first, then its models; "Chat's own model" is the empty first. */
	function fillRoutes() {
		if (editorDirty('routes')) {
			return;
		}
		const models = (state && state.models) || [];
		for (const key of ['compaction', 'softRoute', 'hook', 'dangerReview']) {
			const provNode = $('route-' + key + '-provider');
			const node = $('route-' + key);
			if (!node) {
				continue;
			}
			if ((provNode && document.activeElement === provNode) || document.activeElement === node) {
				continue;
			}
			const current = ((state.config && state.config.modelRoutes) || {})[key] || '';
			const entryId = current ? current.split(':')[0] : '';
			if (provNode) {
				provNode.innerHTML = '';
				provNode.append(option(['', "Chat's own model"], ''));
				provNode.append(option(['auto', 'Auto'], ''));
				for (const p of providersIn(models)) {
					provNode.append(option([p.id, p.label], ''));
				}
				provNode.value = entryId;
				if (provNode.value !== entryId) {
					provNode.append(option([entryId, entryId], entryId));
				}
			}
			fillModelOptions(node, models, entryId, current);
		}
	}

	/** A provider select drives its model select; the model half persists when it owns a data-key. */
	function wirePair(provId?: any, modelId?: any, persist?: any) {
		const prov = $(provId);
		const node = $(modelId);
		if (!prov || !node) {
			return;
		}
		prov.addEventListener('change', () => {
			const models = (state && state.models) || [];
			const entryId = prov.value;
			const keep = node.value && node.value.split(':')[0] === entryId ? node.value : '';
			fillModelOptions(node, models, entryId, keep);
			if (persist) {
				node.dispatchEvent(new Event('change'));
			}
		});
	}

	/** The live tabs (Agent, UI) save themselves, so they are redrawn on every state push. */
	// Four independent native budgets. The inputs are not `data-key` controls: they are sent as one
	// object so an unset dimension keeps its stored value.
	const BUDGET_FIELDS = ['turns', 'tools', 'tokens', 'milliseconds'];

	function renderBudget(prefix?: any, budget?: any) {
		const value = budget || {};
		for (const dimension of BUDGET_FIELDS) {
			put($(prefix + 'budget-' + dimension), String(value[dimension] || 0));
		}
	}

	function readBudget(prefix?: any) {
		const budget = {};
		for (const dimension of BUDGET_FIELDS) {
			const node = $(prefix + 'budget-' + dimension);
			budget[dimension] = Math.max(0, Math.floor(Number(node && node.value) || 0));
		}
		return budget;
	}

	function saveBudget(key?: any, prefix?: any) {
		post({ type: 'saveAgent', config: { [key]: readBudget(prefix) }, scope: activeScope });
	}

	function configOf() {
		return activeScope === 'session' && state && state.sessionConfig ? state.sessionConfig : state && state.config;
	}

	function renderLiveForm() {
		const config = configOf() || {};
		fillSelect($('mode'), state.labels.modes, config.mode);
		fillSelect($('approval'), state.labels.approvals, config.approval);
		fillSelect($('dangerous-commands'), state.labels.dangerous, config.dangerousCommands);
		fillSelect($('approval-response'), state.labels.approvalResponses, config.approvalResponse);
		fillSelect($('sandbox-mode'), state.labels.sandboxes, config.sandboxMode);
		fillSelect($('scratch-cleanup'), state.labels.scratchCleanups || {}, config.scratchCleanup);
		fillSelect($('display'), state.labels.displays, config.displayForm);
		fillSelect($('toolCard'), state.labels.toolCards, config.toolCard);
		put($('prompt-fold-lines'), String(config.promptFoldLines));
		put($('scratch-retain-days'), String(config.scratchRetainDays));
		fillSelect($('context'), state.labels.contexts, config.contextForm);
		put($('compaction-headroom'), String(config.compactionHeadroom));
		put($('compaction-retain'), String(config.compactionRetainPercent));
		fillModels(state.models, config.model);
		const agentModel = $('agent-model');
		if (agentModel) {
			agentModel.textContent = config.model && config.model !== 'auto' ? config.model : 'Auto — add a provider if none is configured.';
		}
		put($('reasoning-effort'), config.reasoningEffort || 'auto');
		put($('context-window'), String(config.contextWindow ?? 0));
		const checked = (id?: any, value?: any) => {
			const node = $(id);
			if (node && document.activeElement !== node) {
				node.checked = Boolean(value);
			}
		};
		checked('auto-collapse-process', config.autoCollapseProcess);
		checked('network', config.network);
		put($('wd'), config.workingDirectory);
		put($('timeout'), String(config.commandTimeout));
		checked('timeout-override', config.commandTimeoutOverride);
		checked('question-notification', config.questionNotification);
		checked('exclude-comonad', config.excludeComonadFromReview);
		checked('exclude-gitignored', config.excludeGitignoredFromReferences);
		checked('exclude-comonad-refs', config.excludeComonadFromReferences);
		checked('chat-window', config.chatWindow);
		checked('filter-sensitive-env', config.filterSensitiveEnv);
		checked('allow-full-access', config.allowFullAccess);
		checked('skills-index', config.skills);
		checked('load-instructions', config.instructions);
		checked('load-memory', config.memory);
		checked('checkpoints-on', config.checkpoints);
		put($('budget-usd'), String(config.budgetUsd ?? 0));
		put($('grep-max-hits'), String(config.grepMaxHits));
		put($('plans'), config.planDirectory);
		renderBudget('', config.budget);
		put($('deny'), (config.denyReadPaths || []).join('\n'));
		const environment = state.environment || {};
		const note = $('environment-note');
		if (note) {
			const where = environment.remote ? `Remote window (${environment.remote})` : 'Local window';
			const sandbox = environment.sandbox === 'none' ? 'no OS sandbox' : `sandbox: ${environment.sandbox}`;
			const shortName = (id?: any) => ((state.labels.sandboxes && state.labels.sandboxes[id]) || id).split(' — ')[0];
			const mode = config.sandboxMode ? ` · mode: ${shortName(config.sandboxMode)}` : '';
			note.textContent =
				environment.sandbox === 'none'
					? `${where} · ${sandbox}${mode} — shell commands are refused unless the sandbox mode is ${shortName('danger-full-access')} and network access is on.`
					: `${where} · ${sandbox}${mode}`;
		}
	}

	/** The Subagents tab: its budget source/default and one card per catalog agent, with the grant
	 *  each capability needs. The tools live behind an expander so the list stays scannable. */
	/** Session scope only edits keys in `state.sessionKeys`; shared controls are visibly disabled. */
	function syncScopeFields() {
		const session = activeScope === 'session';
		const keys = new Set((state && state.sessionKeys) || []);
		const restore = (node?: any) => {
			if (node.dataset.scopeDisabled !== '1') {
				return;
			}
			node.disabled = node.dataset.scopeOriginalDisabled === '1';
			delete node.dataset.scopeDisabled;
			delete node.dataset.scopeOriginalDisabled;
			node.classList.remove('is-scope-disabled');
		};
		const setControl = (node?: any, allowed?: any) => {
			if (!session || allowed) {
				restore(node);
				return;
			}
			if (node.dataset.scopeDisabled !== '1') {
				node.dataset.scopeOriginalDisabled = node.disabled ? '1' : '0';
			}
			node.dataset.scopeDisabled = '1';
			node.disabled = true;
			node.classList.add('is-scope-disabled');
			node.title = 'Shared across chats — switch to User or Workspace.';
		};
		for (const node of document.querySelectorAll('[data-key]')) {
			const allowed = keys.has(node.dataset.key) || (keys.has('permissions') && ['allow', 'ask', 'deny'].includes(node.dataset.key));
			setControl(node, allowed);
		}
		for (const container of document.querySelectorAll('[data-session-key]')) {
			const allowed = keys.has(container.dataset.sessionKey);
			for (const node of container.querySelectorAll('input, select, textarea, button')) {
				setControl(node, allowed);
			}
		}
		if (session && !SESSION_TABS.has(activeTab)) {
			const pane = document.querySelector('section[data-pane="' + activeTab + '"]');
			if (pane) {
				for (const node of pane.querySelectorAll('input, select, textarea, button')) {
					setControl(node, false);
				}
			}
		}
	}

	function renderSubagents() {
		const config = state.config;
		put($('subagent-budget-mode'), config.subagentBudgetMode);
		renderBudget('subagent-', config.subagentBudget);
		put($('subagent-concurrency'), String(config.subagentConcurrency || 4));
		put($('orchestration-mode'), config.orchestrationMode || 'model');
		const notifications = $('background-notifications');
		if (notifications) {
			notifications.checked = config.backgroundNotifications !== false;
		}
		syncSubagentBudget();
		const data = state.subagents;
		const list = $('subagent-rows');
		if (!data || !list) {
			return;
		}
		list.innerHTML = '';
		for (const agent of data.agents || []) {
			const card = document.createElement('div');
			card.className = 'subagent-card';

			const head = document.createElement('div');
			head.className = 'subagent-head';
			const name = document.createElement('span');
			name.className = 'subagent-name';
			name.textContent = agent.name;
			const source = document.createElement('span');
			source.className = 'subagent-src';
			source.textContent = agent.builtin ? 'built-in' : 'custom';
			// The role's own ceiling: the task filter can narrow it further, never widen it.
			const mode = document.createElement('span');
			mode.className = 'subagent-src';
			mode.textContent = [
				(agent.capabilities || []).join(', '),
				agent.risk === 'write' ? 'write' : 'read',
				agent.network ? 'network' : '',
				agent.budget && (agent.budget.turns || agent.budget.tools)
					? `${agent.budget.turns || '∞'} turns / ${agent.budget.tools || '∞'} tools`
					: '',
			]
				.filter(Boolean)
				.join(' · ');
			// The effective capability, spelled out — not a bare ✓ the reader has to interpret.
			const caps = document.createElement('span');
			caps.className = 'subagent-caps';
			const cap = agent.files && agent.test ? 'Write + Test' : agent.files ? 'Write' : agent.test ? 'Test' : 'Read-only';
			caps.textContent = cap;
			head.append(name, source, mode, caps);
			card.append(head);

			const description = document.createElement('p');
			description.className = 'subagent-note';
			description.textContent = agent.description || 'No description.';
			card.append(description);

			const notes = [];
			if (agent.files && !agent.canFiles) {
				notes.push('Files is granted, but no tracked write tool is available.');
			}
			if (agent.test && !agent.canTest) {
				notes.push('Test is granted, but run_shell_test is not available.');
			}
			if (!agent.files && agent.canFiles) {
				notes.push('Write tools are listed but not granted.');
			}
			if (!agent.test && agent.canTest) {
				notes.push('run_shell_test is listed but not granted.');
			}
			if (notes.length) {
				const note = document.createElement('p');
				note.className = 'subagent-note subagent-warn';
				note.textContent = notes.join(' ');
				card.append(note);
			}

			const grants = document.createElement('div');
			grants.className = 'row subagent-grants';
			for (const [key, allowed, label] of [
				['files', agent.canFiles, 'Write files'],
				['test', agent.canTest, 'Run tests'],
			]) {
				const wrap = document.createElement('label');
				wrap.className = 'check';
				const box = document.createElement('input');
				box.type = 'checkbox';
				box.checked = Boolean(agent[key]);
				// A grant that has no matching tool can still be turned off; only turning one on is
				// blocked until the definition names the tool.
				box.disabled = !allowed && !agent[key];
				box.title = allowed ? '' : key === 'files' ? 'No tracked write tool is available to this agent.' : 'run_shell_test is not available to this agent.';
				box.addEventListener('change', () => saveSubagent(agent, key, box.checked));
				wrap.append(box, document.createTextNode(' ' + label));
				grants.append(wrap);
			}
			// The tool list is a wrapped flow of chips behind a toggle: the row stays one line, and
			// opened, the chips take a full-width second line (`flex-basis: 100%`). Both the toggle
			// and the list are direct flex items of the grant row — a `details` dissolved into the
			// row with `display: contents` cannot work here, because its UA slot stops the list's
			// percentage basis from resolving against the row, leaving the chips inline beside the
			// checkboxes instead of on their own line.
			const toolNames = agent.tools || [];
			const count = toolNames.length + (toolNames.length === 1 ? ' tool' : ' tools');
			const toggle = document.createElement('button');
			toggle.type = 'button';
			toggle.className = 'subagent-tools-toggle';
			toggle.setAttribute('aria-expanded', 'false');
			toggle.textContent = '▸ ' + count;
			const flow = document.createElement('div');
			flow.className = 'subagent-tool-list';
			flow.hidden = true;
			if (!toolNames.length) {
				flow.textContent = '—';
			}
			for (const tool of toolNames) {
				const chip = document.createElement('code');
				chip.textContent = tool;
				flow.append(chip);
			}
			toggle.addEventListener('click', () => {
				const open = flow.hidden;
				flow.hidden = !open;
				toggle.setAttribute('aria-expanded', String(open));
				toggle.textContent = (open ? '▾ ' : '▸ ') + count;
			});
			grants.append(toggle, flow);
			card.append(grants);
			list.append(card);
		}
	}

	/** Writes one agent's grant; the whole override map is sent so unknown entries survive. */
	function saveSubagent(agent?: any, key?: any, value?: any) {
		if (!state.subagents) {
			return;
		}
		const grants = { ...(state.subagents.grants || {}) };
		const name = agent.name.toLowerCase();
		const current = { files: agent.files, test: agent.test, ...(grants[name] || {}) };
		current[key] = value;
		grants[name] = current;
		// Optimistic local copy: a second click before the state push must build on this one.
		state.subagents.grants = grants;
		state.subagents.agents = state.subagents.agents.map((entry?: any) => (entry.name === agent.name ? { ...entry, [key]: value } : entry));
		post({ type: 'saveSubagents', subagents: grants, scope: activeScope });
	}

	function formatBudget(budget?: any) {
		return BUDGET_FIELDS.map((dimension?: any) => {
			const unit = dimension === 'milliseconds' ? 'ms' : dimension;
			return `${Number(budget[dimension]) || 0} ${unit}`;
		}).join(', ');
	}

	// The source select decides whether the four child inputs are active. Inherit copies the main
	// agent's limits, so the numbers below are ignored and the note shows what is actually in force.
	function syncSubagentBudget() {
		const mode = $('subagent-budget-mode');
		const inherit =
			(mode ? mode.value : state && state.config ? state.config.subagentBudgetMode : 'inherit') === 'inherit';
		for (const dimension of BUDGET_FIELDS) {
			const node = $('subagent-budget-' + dimension);
			if (node) {
				node.disabled = inherit;
			}
		}
		const note = $('subagent-budget-note');
		if (!note || !state || !state.config) {
			return;
		}
		note.textContent = inherit
			? `Inherited from Agent → Run budgets: ${formatBudget(state.config.budget || {})}.`
			: 'Custom: subagentBudget, tightened by the role and task budgets.';
	}

	// Each budget input saves the whole four-dimensional object, so a change to one field never
	// resets the others. The host normalizes and writes the object under one key.
	for (const dimension of BUDGET_FIELDS) {
		const root = $('budget-' + dimension);
		root && root.addEventListener('change', () => saveBudget('budget', ''));
		const child = $('subagent-budget-' + dimension);
		child && child.addEventListener('change', () => saveBudget('subagentBudget', 'subagent-'));
	}
	const budgetMode = $('subagent-budget-mode');
	budgetMode && budgetMode.addEventListener('change', syncSubagentBudget);

	/** The Policies tab's user rules: rendered from the state like any other control. */
	function renderRules() {
		const config = configOf() || {};
		const rules = config.permissions || {};
		put($('rules-allow'), (rules.allow || []).join('\n'));
		put($('rules-ask'), (rules.ask || []).join('\n'));
		put($('rules-deny'), (rules.deny || []).join('\n'));
	}

	/** One control, one key: every `data-key` control is live. */
	function saveAgent(key?: any, value?: any) {
		post({ type: 'saveAgent', config: { [key]: value }, scope: activeScope });
	}

	for (const node of document.querySelectorAll('[data-key]')) {
		node.addEventListener('change', () => {
			saveAgent(node.dataset.key, node.type === 'checkbox' ? node.checked : node.value);
		});
	}

	$('model-refresh').addEventListener('click', () => post({ type: 'refresh' }));
	const scratchClean = $('scratch-clean');
	if (scratchClean) {
		scratchClean.addEventListener('click', () => post({ type: 'cleanScratch' }));
	}
	wirePair('model-provider', 'model', true);
	wirePair('agent-model-provider', 'agent-model', true);
	for (const routeKey of ['compaction', 'softRoute', 'hook', 'dangerReview']) {
		wirePair('route-' + routeKey + '-provider', 'route-' + routeKey, false);
	}
	$('pr-refresh').addEventListener('click', () => {
		// A refresh is a fresh read: unsaved layout edits are dropped, as on the Inspect tab.
		promptDirty = false;
		promptLayout = null;
		post({ type: 'prompts' });
	});
	$('pr-save').addEventListener('click', savePrompts);
	$('pr-reset').addEventListener('click', resetPrompts);

	$('close').addEventListener('click', () => post({ type: 'close' }));

	/* ------------------------------------------------- working directory picker */

	const wdInput = $('wd');
	const dirsEl = $('dirs');

	function closeDirs() {
		dirsEl.hidden = true;
		dirsEl.innerHTML = '';
	}

	function askDirs(path?: any) {
		post({ type: 'listDirs', path });
	}

	function openDirs() {
		if (dirsEl.hidden) {
			dirsEl.hidden = false;
			askDirs(wdInput.value.trim());
		}
	}

	function entry(label?: any, title?: any, pick?: any) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'entry';
		button.textContent = label;
		button.title = title;
		button.addEventListener('click', pick);
		return button;
	}

	function renderDirs() {
		if (dirsEl.hidden) {
			return;
		}
		dirsEl.innerHTML = '';
		const path = document.createElement('div');
		path.className = 'path';
		path.textContent = dirs.path + (dirs.error ? ' — ' + dirs.error : '');
		dirsEl.append(path);

		const filter = document.createElement('input');
		filter.className = 'filter';
		filter.placeholder = 'Directory name';
		filter.value = dirFilter;
		filter.spellcheck = false;
		filter.addEventListener('input', () => {
			dirFilter = filter.value;
			renderDirs();
			dirsEl.querySelector('.filter')?.focus();
		});
		filter.addEventListener('keydown', (event?: any) => {
			if (event.key === 'Escape') {
				event.stopPropagation();
				closeDirs();
			}
		});
		dirsEl.append(filter);

		if (dirs.parent) {
			dirsEl.append(entry('↑  ..', dirs.parent, () => askDirs(dirs.parent)));
		}
		const needle = dirFilter.trim().toLowerCase();
		let shown = 0;
		for (const item of dirs.entries) {
			if (needle && !item.name.toLowerCase().includes(needle)) {
				continue;
			}
			shown += 1;
			dirsEl.append(
				entry(item.name, item.path, () => {
					wdInput.value = item.path;
					saveAgent('workingDirectory', item.path);
					askDirs(item.path);
				}),
			);
		}
		if (!shown) {
			const empty = document.createElement('div');
			empty.className = 'path';
			empty.textContent = dirs.error ? '(no access)' : '(no subdirectories)';
			dirsEl.append(empty);
		}

		const use = document.createElement('button');
		use.type = 'button';
		use.className = 'use';
		use.textContent = 'Use this directory';
		use.addEventListener('click', () => {
			wdInput.value = dirs.path || wdInput.value;
			saveAgent('workingDirectory', wdInput.value);
			closeDirs();
		});
		dirsEl.append(use);
	}

	wdInput.addEventListener('focus', openDirs);
	wdInput.addEventListener('click', openDirs);
	wdInput.addEventListener('input', () => {
		openDirs();
		clearTimeout(dirsTimer);
		dirsTimer = setTimeout(() => askDirs(wdInput.value.trim()), 250);
	});
	wdInput.addEventListener('keydown', (event?: any) => {
		if (event.key === 'Escape') {
			event.stopPropagation();
			closeDirs();
		}
	});
	document.addEventListener('mousedown', (event?: any) => {
		if (!event.target.closest?.('.combo')) {
			closeDirs();
		}
	});

	/* ------------------------------------------------------------------ diagrams */

	/**
	 * The enlarged diagram. The inline view is bounded by the pane, so the sheet holds a clone of the
	 * svg and scales it from its viewBox: the toolbar zooms, the body scrolls, and Escape (or the
	 * backdrop, or the close button) puts it away. The clone keeps the diagram's id on purpose — the
	 * mermaid stylesheet scopes itself with `#<id>`, so stripping it would open an unstyled copy.
	 */
	const diagramZoom = (() => {
		const MIN = 0.25;
		const MAX = 4;
		const STEP = 1.25;
		const PAD = 20; // `.zoom-body`'s padding, per side
		let sheet: any = null;
		let stage: any = null;
		let readout: any = null;
		let source: any = null;
		let width = 0;
		let height = 0;
		let scale = 1;

		function paint() {
			stage.style.width = Math.round(width * scale) + 'px';
			stage.style.height = Math.round(height * scale) + 'px';
			readout.textContent = Math.round(scale * 100) + '%';
		}

		function setScale(next?: any) {
			scale = Math.max(MIN, Math.min(MAX, next));
			paint();
		}

		function zoomBy(factor?: any) {
			if (sheet) {
				setScale(scale * factor);
			}
		}

		/** Scale the diagram to fill the sheet's width: the largest legible starting view. */
		function fitWidth() {
			const body = sheet && sheet.querySelector('.zoom-body');
			if (body) {
				setScale((body.clientWidth - PAD * 2) / width);
			}
		}

		/** Scale the whole diagram into view, height included. */
		function fitAll() {
			const body = sheet && sheet.querySelector('.zoom-body');
			if (body) {
				setScale(Math.min((body.clientWidth - PAD * 2) / width, (body.clientHeight - PAD * 2) / height));
			}
		}

		function close() {
			if (!sheet) {
				return;
			}
			sheet.remove();
			sheet = null;
			stage = null;
			readout = null;
			// The svg itself is not focusable; the container that owns the click/key handling is.
			const previous = source && source.closest('.diagram');
			source = null;
			if (previous && previous.isConnected) {
				previous.focus();
			}
		}

		function toolButton(bar?: any, text?: any, label?: any, action?: any) {
			const node = document.createElement('button');
			node.type = 'button';
			node.className = 'zoom-button';
			node.textContent = text;
			node.title = label;
			node.setAttribute('aria-label', label);
			node.addEventListener('click', action);
			bar.append(node);
		}

		function open(svg?: any, label?: any) {
			close();
			const view = svg.viewBox && svg.viewBox.baseVal;
			width = (view && view.width) || svg.getBoundingClientRect().width;
			height = (view && view.height) || svg.getBoundingClientRect().height;
			if (!width || !height) {
				return;
			}
			source = svg;
			scale = 1;

			sheet = document.createElement('div');
			sheet.className = 'zoom';
			sheet.tabIndex = -1;
			sheet.setAttribute('role', 'dialog');
			sheet.setAttribute('aria-modal', 'true');
			sheet.setAttribute('aria-label', label);
			sheet.addEventListener('keydown', (event?: any) => {
				if (event.key === 'Escape') {
					event.preventDefault();
					close();
				} else if (event.key === '+' || event.key === '=') {
					event.preventDefault();
					zoomBy(STEP);
				} else if (event.key === '-') {
					event.preventDefault();
					zoomBy(1 / STEP);
				} else if (event.key === '0') {
					event.preventDefault();
					fitAll();
				}
			});
			// Ctrl/Cmd + wheel is the zoom gesture a reader already knows from an image viewer; a
			// plain wheel keeps scrolling the sheet, as it should.
			sheet.addEventListener(
				'wheel',
				(event?: any) => {
					if (event.ctrlKey || event.metaKey) {
						event.preventDefault();
						zoomBy(event.deltaY < 0 ? STEP : 1 / STEP);
					}
				},
				{ passive: false },
			);

			const bar = document.createElement('div');
			bar.className = 'zoom-bar';
			const title = document.createElement('span');
			title.className = 'zoom-title';
			title.textContent = label;
			bar.append(title);
			toolButton(bar, '−', 'Zoom out', () => zoomBy(1 / STEP));
			readout = document.createElement('span');
			readout.className = 'zoom-pct';
			bar.append(readout);
			toolButton(bar, '+', 'Zoom in', () => zoomBy(STEP));
			toolButton(bar, 'Fit', 'Fit the whole diagram', fitAll);
			toolButton(bar, '×', 'Close the enlarged view', close);

			const body = document.createElement('div');
			body.className = 'zoom-body';
			body.addEventListener('click', (event?: any) => {
				if (event.target === body) {
					close();
				}
			});
			stage = document.createElement('div');
			stage.className = 'zoom-stage';
			const clone = svg.cloneNode(true);
			clone.removeAttribute('tabindex');
			clone.removeAttribute('role');
			clone.removeAttribute('aria-label');
			stage.append(clone);
			body.append(stage);

			sheet.append(bar, body);
			document.body.append(sheet);
			fitWidth();
			sheet.focus();
		}

		return { open, close };
	})();

	/** Put a diagram node back to its plain state before drawing into it again. */
	function resetDiagram(node?: any) {
		diagramZoom.close();
		node.innerHTML = '';
		node.classList.remove('is-zoomable');
		node.removeAttribute('role');
		node.removeAttribute('aria-label');
		node.removeAttribute('title');
		node.removeAttribute('tabindex');
		node.onclick = null;
		node.onpointerdown = null;
		node.onkeydown = null;
	}

	// Mermaid measures its container, so both diagrams are drawn while their tab is visible.
	function drawDiagram(node?: any, source?: any, name?: any, label?: any) {
		resetDiagram(node);
		if (!source) {
			return Promise.resolve(false);
		}
		if (!window.mermaid) {
			node.textContent = 'The diagram needs the bundled Mermaid script; everything still works without it.';
			return Promise.resolve(false);
		}
		const container = document.createElement('div');
		node.append(container);
		try {
			window.mermaid.initialize({
				startOnLoad: false,
				securityLevel: 'strict',
				suppressErrorRendering: true,
				theme: document.body.classList.contains('vscode-light') ? 'default' : 'dark',
				// Mermaid 12 bundles ELK and defaults to it; name it so a future default change cannot
				// quietly take the routing away. ELK gives the gate flow orthogonal channels instead of
				// dagre's staircase, and `lineHops` arcs the lower edge at every crossing, so a reader
				// can see which line runs through and which one gives way. Curved edges are skipped by
				// the hop pass, which is another reason to keep `curve: 'linear'`.
				layout: 'elk',
				elk: {
					lineHops: 'arc',
				},
				// The gate flow is a long chain: keep the ranks tight and let its labels use the full row.
				flowchart: {
					nodeSpacing: 16,
					rankSpacing: 26,
					padding: 6,
					curve: 'linear',
					wrappingWidth: 320,
					subGraphTitleMargin: { top: 4, bottom: 8 },
					useMaxWidth: true,
				},
			});
			return window.mermaid
				.render(name, source)
				.then((result?: any) => {
					container.innerHTML = result.svg;
					const svg = container.querySelector('svg');
					if (svg) {
						// The whole diagram is the button: a click anywhere on it opens the enlarged
						// view, and the container is a real focus stop so Enter and Space do the same.
						const title = label || 'diagram';
						node.classList.add('is-zoomable');
						node.title = 'Click to enlarge';
						node.tabIndex = 0;
						node.setAttribute('role', 'button');
						node.setAttribute('aria-label', 'Enlarge the ' + title + ' diagram');
						// Assignment, not addEventListener: a redraw must not stack another handler on
						// the node, which outlives the svg it used to hold. A press that travelled is a
						// scrollbar drag or a text selection, not a click, so it does not open the sheet.
						let downX = -1;
						let downY = -1;
						node.onpointerdown = (event?: any) => {
							downX = event.clientX;
							downY = event.clientY;
						};
						node.onclick = (event?: any) => {
							if (downX >= 0 && (Math.abs(event.clientX - downX) > 4 || Math.abs(event.clientY - downY) > 4)) {
								return;
							}
							diagramZoom.open(svg, title);
						};
						node.onkeydown = (event?: any) => {
							if (event.key === 'Enter' || event.key === ' ') {
								event.preventDefault();
								diagramZoom.open(svg, title);
							}
						};
					}
					return true;
				})
				.catch((error?: any) => {
					container.textContent = String((error && error.message) || error);
					return false;
				});
		} catch (error) {
			container.textContent = String(error);
			return Promise.resolve(false);
		}
	}

	// Both diagrams record whether they are on screen, so re-entering a tab can retry a failed or
	// not-yet-loaded render.
	let flowSource: any = null;
	let flowDrawn = false;

	function scheduleFlow() {
		if (activeTab !== 'inspect' || activeInspect !== 'flow' || !state || (state.flow === flowSource && flowDrawn)) {
			return;
		}
		flowSource = state.flow;
		drawDiagram($('flow'), state.flow, 'flow-diagram', 'Tool Policy Flow').then((drawn?: any) => {
			flowDrawn = drawn;
		});
	}

	/* ------------------------------------------------------ plugin dependency table */

	function renderPluginDeps() {
		const rows = (state && state.plugins && state.plugins.dependencies) || [];
		const node = $('pg-deps');
		node.innerHTML = '';
		const head = document.createElement('tr');
		for (const header of ['plugin', 'state']) {
			const th = document.createElement('th');
			th.textContent = header;
			head.append(th);
		}
		node.append(head);
		for (const row of rows) {
			const tr = document.createElement('tr');
			tr.className = 'pg-row';
			tr.dataset.id = row.id;
			tr.title = 'Click for the whole chain that stops with this plugin';
			const name = document.createElement('td');
			name.textContent = row.id;
			name.className = 'mono';
			tr.append(name);
			// The services a plugin needs and who provides them live in the dependency tree below:
			// the row stays one line per plugin, and the click is what asks for the wiring.
			const status = document.createElement('td');
			status.textContent = row.loaded ? 'loaded' : row.enabled ? (row.error || '').startsWith('pending') ? 'waiting' : 'failed' : 'off';
			if (row.error) {
				status.title = row.error;
				if (!row.loaded) {
					status.className = 'plugin-error';
				}
			}
			tr.append(status);
			tr.addEventListener('click', () => post({ type: 'pluginTree', id: row.id }));
			node.append(tr);
		}
	}

	/* ------------------------------------------------------ assembled message sequence */

	function requestInspectPrompts() {
		inspectPromptsData = null;
		inspectPromptsLoading = true;
		renderInspectPrompts();
		post({ type: 'inspectPrompts' });
	}

	/** One-line preview of a message: its text, else its tool calls, else its tool result. */
	function messagePreviewText(message?: any) {
		const content = String(message.content || '').replace(/\s+/g, ' ').trim();
		if (content) {
			return content.length > 220 ? content.slice(0, 220) + '…' : content;
		}
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
		if (calls.length) {
			const text = calls.map((call?: any) => call.name + '(' + (call.arguments || '') + ')').join(' · ');
			return text.length > 220 ? text.slice(0, 220) + '…' : text;
		}
		if (message.toolCallId) {
			return 'tool result · ' + message.toolCallId;
		}
		return '(empty)';
	}

	/** The small right-hand note on a message row. */
	function messageNote(message?: any) {
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls.length : 0;
		if (calls) {
			return calls + ' tool' + (calls === 1 ? '' : 's');
		}
		const length = String(message.content || '').length;
		return length ? length.toLocaleString() + ' chars' : '';
	}

	/** A hint paragraph used inside the message list for loading and empty states. */
	function messageListHint(text?: any) {
		const hint = document.createElement('p');
		hint.className = 'hint';
		hint.textContent = text;
		return hint;
	}

	function appendInspectMeta(meta?: any, text?: any, className?: any) {
		const span = document.createElement('span');
		span.className = 'inspect-prompts-meta-item' + (className ? ' ' + className : '');
		span.textContent = text;
		meta.append(span);
	}

	function inspectMessageRow(message?: any, index?: any) {
		const roleName = String(message.role || 'unknown');
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'inspect-message inspect-message-' + roleName;
		row.title = 'Message #' + (index + 1) + ' · ' + roleName;

		const number = document.createElement('span');
		number.className = 'inspect-message-index';
		number.textContent = '#' + (index + 1);

		const role = document.createElement('span');
		role.className = 'inspect-message-role';
		role.textContent = roleName.toUpperCase();

		const preview = document.createElement('span');
		preview.className = 'inspect-message-preview';
		preview.textContent = messagePreviewText(message);

		const note = document.createElement('span');
		note.className = 'inspect-message-note';
		note.textContent = messageNote(message);

		row.append(number, role, preview, note);
		row.addEventListener('click', () => openInspectMessageDialog(message, index, row));
		return row;
	}

	function renderInspectPrompts() {
		const list = $('inspect-prompts-list');
		const meta = $('inspect-prompts-meta');
		if (!list || !meta) {
			return;
		}
		list.innerHTML = '';
		meta.textContent = '';
		const preview = inspectPromptsData;
		if (!preview) {
			list.append(messageListHint(inspectPromptsLoading ? 'Reading the assembled messages…' : 'Open this tab to read the assembled messages.'));
			return;
		}
		if (!preview.sessionId) {
			list.append(messageListHint('No active chat.'));
			return;
		}
		const messages = Array.isArray(preview.messages) ? preview.messages : [];
		appendInspectMeta(meta, 'Chat: ' + (preview.title || preview.sessionId), 'inspect-prompts-meta-chat');
		appendInspectMeta(meta, 'model: ' + (preview.model || '—'));
		appendInspectMeta(meta, 'context: ' + (preview.contextForm || '—'));
		appendInspectMeta(meta, messages.length + ' messages');
		appendInspectMeta(meta, '~' + Number(preview.tokens || 0).toLocaleString() + ' tokens');
		if (!messages.length) {
			list.append(messageListHint('This chat has no messages yet.'));
			return;
		}
		for (let index = 0; index < messages.length; index += 1) {
			list.append(inspectMessageRow(messages[index], index));
		}
	}

	function closeInspectMessageDialog() {
		if (!inspectMessageDialog) {
			return;
		}
		inspectMessageDialog.remove();
		inspectMessageDialog = null;
		const opener = inspectMessageDialogOpener;
		inspectMessageDialogOpener = null;
		if (opener && opener.isConnected) {
			opener.focus();
		}
	}

	function prettyToolArguments(value?: any) {
		if (typeof value !== 'string') {
			return JSON.stringify(value, null, 2);
		}
		try {
			return JSON.stringify(JSON.parse(value), null, 2);
		} catch {
			return value;
		}
	}

	function inspectDialogLabel(text?: any) {
		const label = document.createElement('label');
		label.textContent = text;
		return label;
	}

	function inspectDialogView(text?: any) {
		const view = document.createElement('pre');
		view.className = 'pr-view';
		view.textContent = text;
		return view;
	}

	function openInspectMessageDialog(message?: any, index?: any, opener?: any) {
		closeInspectMessageDialog();
		inspectMessageDialogOpener = opener || null;

		const overlay = document.createElement('div');
		overlay.className = 'pr-dialog';
		overlay.setAttribute('role', 'dialog');
		overlay.setAttribute('aria-modal', 'true');
		overlay.addEventListener('click', (event?: any) => {
			if (event.target === overlay) {
				closeInspectMessageDialog();
			}
		});
		overlay.addEventListener('keydown', (event?: any) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				closeInspectMessageDialog();
			}
		});

		const card = document.createElement('div');
		card.className = 'pr-dialog-card';
		const head = document.createElement('div');
		head.className = 'pr-dialog-head';
		const title = document.createElement('span');
		title.className = 'pr-dialog-title';
		title.textContent = 'Message #' + (index + 1) + ' · ' + (message.role || 'unknown');
		overlay.setAttribute('aria-label', title.textContent);
		const closeIcon = document.createElement('button');
		closeIcon.type = 'button';
		closeIcon.className = 'icon';
		closeIcon.textContent = '×';
		closeIcon.title = 'Close';
		closeIcon.setAttribute('aria-label', 'Close');
		closeIcon.addEventListener('click', () => closeInspectMessageDialog());
		head.append(title, closeIcon);

		const meta = document.createElement('p');
		meta.className = 'hint';
		const contentLength = String(message.content || '').length;
		const metaParts = ['role: ' + (message.role || 'unknown'), contentLength + ' chars'];
		if (typeof message.at === 'number') {
			metaParts.push('at: ' + new Date(message.at).toLocaleString());
		}
		if (message.toolCallId) {
			metaParts.push('tool call: ' + message.toolCallId);
		}
		meta.textContent = metaParts.join(' · ');

		const body = document.createElement('div');
		body.className = 'pr-dialog-body';
		body.append(inspectDialogLabel('Content'), inspectDialogView(message.content || '(empty)'));

		if (message.reasoning) {
			body.append(inspectDialogLabel('Reasoning'), inspectDialogView(message.reasoning));
		}
		const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
		if (calls.length) {
			body.append(inspectDialogLabel('Tool calls'));
			for (const call of calls) {
				body.append(inspectDialogView(call.name + '\n' + prettyToolArguments(call.arguments)));
			}
		}
		if (Array.isArray(message.attachments) && message.attachments.length) {
			body.append(inspectDialogLabel('Attachments'), inspectDialogView(JSON.stringify(message.attachments, null, 2)));
		}
		const raw = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = 'Raw message JSON';
		const rawView = document.createElement('pre');
		rawView.className = 'pr-view';
		rawView.textContent = JSON.stringify(message, null, 2);
		raw.append(summary, rawView);
		body.append(raw);

		const foot = document.createElement('div');
		foot.className = 'pr-dialog-foot';
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'secondary';
		close.textContent = 'Close';
		close.addEventListener('click', () => closeInspectMessageDialog());
		foot.append(close);

		card.append(head, body, foot);
		overlay.append(card);
		inspectMessageDialog = overlay;
		document.body.append(overlay);
		closeIcon.focus();
	}

	const inspectPromptsRefresh = $('inspect-prompts-refresh');
	if (inspectPromptsRefresh) {
		inspectPromptsRefresh.addEventListener('click', requestInspectPrompts);
	}

	/* ------------------------------------------------------------------ mcp & tools */

	const mcp = $('mcp');
	if (mcp) {
		mcp.addEventListener('input', () => markDirty('mcp', true));
	}
	const providersEditor = $('providers');
	if (providersEditor) {
		providersEditor.addEventListener('input', () => markDirty('providers', true));
	}
	for (const node of document.querySelectorAll('[id^="route-"]')) {
		node.addEventListener('change', () => markDirty('routes', true));
	}
	$('mcp-save').addEventListener('click', () => {
		pendingSave = 'mcp';
		post({ type: 'saveMcp', json: $('mcp').value, scope: activeScope });
	});
	$('mcp-reset').addEventListener('click', () => {
		markDirty('mcp', false);
		renderReadOnly();
		status('MCP edits discarded.');
	});
	$('mcp-reload').addEventListener('click', () => post({ type: 'reloadMcp' }));
	$('providers-save').addEventListener('click', () => {
		pendingSave = 'providers';
		post({ type: 'saveProviders', json: $('providers').value, scope: activeScope });
	});
	$('providers-reset').addEventListener('click', () => {
		markDirty('providers', false);
		renderModels();
		status('Provider edits discarded.');
	});
	$('providers-add').addEventListener('click', () => post({ type: 'configureModel', scope: activeScope }));
	$('open-local-models').addEventListener('click', () => post({ type: 'openLocalModels' }));
	const localReconnect = $('local-reconnect');
	if (localReconnect) {
		localReconnect.addEventListener('click', () => post({ type: 'reconnectLocal' }));
	}
	$('providers-probe').addEventListener('click', () => post({ type: 'probeProviders' }));
	$('routes-save').addEventListener('click', () => {
		pendingSave = 'routes';
		post({
			type: 'saveRoutes',
			routes: {
				compaction: $('route-compaction').value,
				softRoute: $('route-softRoute').value,
				hook: $('route-hook').value,
				dangerReview: $('route-dangerReview').value,
			},
			scope: activeScope,
		});
	});
	$('routes-reset').addEventListener('click', () => {
		markDirty('routes', false);
		fillRoutes();
		status('Routing edits discarded.');
	});
	$('plugins-reload').addEventListener('click', () => post({ type: 'plugins', action: 'reload' }));
	$('plugins-install').addEventListener('click', () => post({ type: 'plugins', action: 'install' }));

	/**
	 * The hover note a table row can carry. `title` is not enough for it: the native tooltip waits
	 * close to a second and is only raised by the element that carries the attribute, so the cells
	 * under the pointer stay blank. This one is a fixed, pointer-transparent card that opens from
	 * any point over the row — fast enough to feel immediate, delayed enough not to flash when the
	 * pointer merely passes through.
	 */
	const rowTip = (() => {
		const DELAY = 120;
		const GAP = 12;
		let node: any = null;
		let timer = 0;
		const place = (x?: any, y?: any) => {
			const rect = node.getBoundingClientRect();
			const left = x + GAP + rect.width > innerWidth - 8 ? x - GAP - rect.width : x + GAP;
			const top = y + GAP + rect.height > innerHeight - 8 ? y - GAP - rect.height : y + GAP;
			node.style.left = `${Math.max(8, left)}px`;
			node.style.top = `${Math.max(8, top)}px`;
		};
		return {
			show(text?: any, x?: any, y?: any) {
				if (!node) {
					node = document.createElement('div');
					node.className = 'row-tip';
					node.setAttribute('role', 'tooltip');
					node.hidden = true;
					document.body.append(node);
				}
				clearTimeout(timer);
				timer = setTimeout(() => {
					node.textContent = text;
					node.hidden = false;
					place(x, y);
				}, DELAY);
			},
			move(x?: any, y?: any) {
				if (node && !node.hidden) {
					place(x, y);
				}
			},
			hide() {
				clearTimeout(timer);
				if (node) {
					node.hidden = true;
				}
			},
		};
	})();

	// The note floats free of its table, so a scroll would strand it over other content: put it away
	// on any scroll. Capture, because the pages scroll inside their own container, not the window.
	document.addEventListener('scroll', rowTip.hide, true);

	/** One tooltip helper for the compact scope bar and any other data-tip control. */
	function bindDataTips() {
		for (const node of document.querySelectorAll('[data-tip]')) {
			if (node.dataset.tipBound) {
				continue;
			}
			node.dataset.tipBound = '1';
			node.addEventListener('pointerenter', (event?: any) => {
				const text = node.dataset.tip || node.title || '';
				if (text) {
					rowTip.show(text, event.clientX, event.clientY);
				}
			});
			node.addEventListener('pointermove', (event?: any) => rowTip.move(event.clientX, event.clientY));
			node.addEventListener('pointerleave', () => rowTip.hide());
		}
	}

	/**
	 * A read-only table. A row is its cell array, or `{ title, cells }` when the row carries a hover
	 * note. The Tools tab puts a tool's description there — too long to sit in a column of its own.
	 */
	function table(node?: any, headers?: any, rows?: any) {
		rowTip.hide();
		node.innerHTML = '';
		const thead = document.createElement('thead');
		const head = document.createElement('tr');
		for (const header of headers) {
			const th = document.createElement('th');
			th.scope = 'col';
			th.textContent = header;
			head.append(th);
		}
		thead.append(head);
		const tbody = document.createElement('tbody');
		for (const row of rows) {
			const tr = document.createElement('tr');
			if (row.title) {
				// The note is visual first; aria-description keeps it in the accessibility tree for
				// anyone who cannot hover, without replacing the row's own name the way aria-label would.
				tr.setAttribute('aria-description', row.title);
				tr.addEventListener('pointerenter', (event?: any) => rowTip.show(row.title, event.clientX, event.clientY));
				tr.addEventListener('pointermove', (event?: any) => rowTip.move(event.clientX, event.clientY));
				tr.addEventListener('pointerleave', () => rowTip.hide());
			}
			for (const cell of row.cells ?? row) {
				const td = document.createElement('td');
				td.textContent = cell.text;
				if (cell.mono) {
					td.className = 'mono';
				}
				if (cell.num) {
					td.className = 'num';
				}
				tr.append(td);
			}
			tbody.append(tr);
		}
		node.append(thead, tbody);
	}

	/**
	 * The plugin list: what each plugin is, where it came from, and whether it is loaded. A plugin
	 * that is enabled can be turned off here — the host writes that into the workspace's `cordis.yml`
	 * and applies the list again, so the change is the same one you would make by hand, and it
	 * survives a reload. A plugin that is not built in can also be uninstalled: its entry goes and
	 * its installed folder with it.
	 */
	function renderPlugins() {
		const plugins = state.plugins || { rows: [], project: '', user: '', writable: '', trusted: true };
		$('plugins-project').textContent = plugins.project || '(no workspace folder)';
		$('plugins-user').textContent = plugins.user || '(no home)';
		$('plugins-reload').disabled = !plugins.project && !plugins.user;
		$('plugins-note').textContent = plugins.trusted
			? ''
			: 'This workspace is not trusted, so its own list is not read and a plugin can only be toggled in yours.';
		const node = $('plugins');
		node.innerHTML = '';
		const head = document.createElement('tr');
		for (const header of ['plugin', 'from', 'resolves to', 'state', '']) {
			const th = document.createElement('th');
			th.textContent = header;
			head.append(th);
		}
		node.append(head);
		for (const row of plugins.rows || []) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = row.id;
			name.className = 'mono';
			name.title = row.error || '';
			tr.append(name);
			const from = document.createElement('td');
			from.textContent = row.source;
			tr.append(from);
			const target = document.createElement('td');
			target.textContent = row.target;
			target.className = 'mono';
			tr.append(target);
			const status = document.createElement('td');
			status.textContent = row.loaded ? 'loaded' : row.enabled ? 'not loaded' : 'off';
			if (row.error) {
				status.title = row.error;
				status.className = 'plugin-error';
			}
			tr.append(status);
			const actions = document.createElement('td');
			const button = document.createElement('button');
			button.className = 'secondary';
			button.type = 'button';
			button.textContent = row.enabled ? 'Disable' : 'Enable';
			button.disabled = !plugins.writable;
			button.title = row.enabled ? 'Turn this plugin off' : 'Turn this plugin on';
			button.addEventListener('click', () => post({ type: 'plugins', action: 'toggle', id: row.id, disabled: row.enabled }));
			actions.append(button);
			// A built-in plugin ships with Comonad and cannot be uninstalled, only turned off;
			// anything else is something the user put there — an installed copy in the library, or a
			// plugin of their own — and can be taken away again (the host asks before it deletes
			// anything).
			if (row.target !== 'built-in') {
				const remove = document.createElement('button');
				remove.className = 'secondary';
				remove.type = 'button';
				remove.textContent = 'Uninstall';
				remove.disabled = !plugins.writable;
				remove.title = 'Remove this plugin — and the copy in your library, when there is one';
				remove.addEventListener('click', () => post({ type: 'plugins', action: 'uninstall', id: row.id }));
				actions.append(remove);
			}
			tr.append(actions);
			node.append(tr);
		}
	}

	/** The Providers section: definition-grouped rows over the entry list, with a status dot each. */
	function renderProviderList() {
		const node = $('provider-list');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		const endpoints = (state && state.endpoints) || [];
		const statusById = new Map((providerStatus || []).map((row?: any) => [row.id, row]));
		const groups = new Map();
		for (const entry of endpoints) {
			const list = groups.get(entry.definitionId) || { label: entry.providerLabel || entry.definitionId, items: [] };
			list.items.push(entry);
			groups.set(entry.definitionId, list);
		}
		for (const group of groups.values()) {
			const header = document.createElement('div');
			header.className = 'provider-list-group';
			header.textContent = group.label + (group.items.length > 1 ? ` · ${group.items.length}` : '');
			node.append(header);
			for (const entry of group.items) {
				const status = statusById.get(entry.id);
				// No row yet: the credential read has not landed. Calling that "unknown" painted a
				// fresh provider green and grey at once, so it read as neither working nor broken.
				const pending = !status || status.probing === true;
				const key = status ? String(status.key || 'missing') : 'checking…';
				const keyMissing = key === 'missing';
				const row = document.createElement('div');
				row.className = 'provider-list-row';
				row.setAttribute('role', 'button');
				row.tabIndex = 0;
				const dot = document.createElement('span');
				dot.className =
					'provider-dot ' + (status && status.error ? 'is-error' : pending ? 'is-pending' : keyMissing ? 'is-warn' : 'is-ok');
				dot.title = status && status.error
					? status.error
					: !status
						? 'Reading the API key for this endpoint…'
						: status.probing
							? 'Probing the endpoint…'
							: keyMissing
								? 'no key'
								: key;
				row.append(dot);
				const text = document.createElement('span');
				text.className = 'provider-list-text';
				text.textContent = [entry.id, entry.base, entry.model].filter(Boolean).join(' · ');
				row.append(text);
				const origin = document.createElement('span');
				origin.className = 'provider-origin';
				origin.textContent = entry.origin || 'user';
				row.append(origin);
				// Where the key comes from. When both a keychain key and an env var exist, the
				// endpoint records which one wins — the row lets the user pick right there.
				const bothAvailable = Boolean(status && status.keyStored && status.keyEnvName);
				if (bothAvailable) {
					const chooser = document.createElement('select');
					chooser.className = 'provider-key provider-key-choose';
					chooser.title = 'Both a keychain key and an environment variable are set — choose which one this endpoint uses';
					chooser.append(
						option(['keychain', 'keychain'], 'keychain'),
						option(['env', `env ${status.keyEnvName}`], 'env'),
					);
					chooser.value = status.keyPreferred === 'env' ? 'env' : 'keychain';
					chooser.addEventListener('click', (event?: any) => event.stopPropagation());
					chooser.addEventListener('change', () =>
						post({ type: 'setKeySource', id: entry.id, source: chooser.value, scope: activeScope }),
					);
					row.append(chooser);
				} else {
					const keyChip = document.createElement('span');
					const kind = keyMissing ? 'is-missing' : key.startsWith('env ') ? 'is-env' : key.startsWith('keychain') ? 'is-stored' : 'is-unknown';
					keyChip.className = 'provider-key ' + kind;
					keyChip.textContent = key;
					keyChip.title = !status
						? 'Reading the API key for this endpoint…'
						: (keyMissing
							? 'No API key: run "Comonad: Configure Model Provider"'
							: key.startsWith('keychain')
								? `Saved in the VS Code keychain for this endpoint (${key.includes('workspace') ? 'workspace' : 'user'} scope)`
								: key.startsWith('env ')
									? `Read from the ${key.slice(4)} environment variable`
									: (status.error || 'The endpoint could not be resolved')) + ' — click to set the environment variable name';
					keyChip.addEventListener('click', (event?: any) => {
						event.stopPropagation();
						post({ type: 'editKeyEnv', id: entry.id, scope: activeScope });
					});
					row.append(keyChip);
				}
				const action = (label?: any, type?: any) => {
					const button = document.createElement('button');
					button.type = 'button';
					button.className = 'provider-action';
					button.textContent = label;
					button.addEventListener('click', (event?: any) => {
						event.stopPropagation();
						post({ type, id: entry.id, scope: activeScope });
					});
					row.append(button);
				};
				const raw = state.providerLayers && state.providerLayers[activeScope]
					? state.providerLayers[activeScope][entry.id]
					: undefined;
				action(raw !== undefined ? 'Reset' : 'Disable', raw !== undefined ? 'resetProvider' : 'disableProvider');
				if (status && status.keyStored && status.storedScope === activeScope) {
					action('Forget key', 'forgetKey');
				}
				row.title = 'Edit this provider';
				row.addEventListener('click', () => openProviderEditor(entry.id));
				row.addEventListener('keydown', (event?: any) => {
					if (event.target !== row) {
						return;
					}
					if (event.key === 'Enter' || event.key === ' ') {
						event.preventDefault();
						row.click();
					}
				});
				node.append(row);
			}
		}
		const layer = (state && state.providerLayers && state.providerLayers[activeScope]) || {};
		let disabled = 0;
		for (const [id, value] of Object.entries(layer)) {
			if (value !== null || endpoints.some((entry?: any) => entry.id === id)) {
				continue;
			}
			disabled += 1;
			const row = document.createElement('div');
			row.className = 'provider-list-row is-disabled';
			const text = document.createElement('span');
			text.className = 'provider-list-text';
			text.textContent = `${id} · disabled in this scope`;
			row.append(text);
			const action = document.createElement('button');
			action.type = 'button';
			action.className = 'provider-action';
			action.textContent = 'Enable';
			action.addEventListener('click', () => post({ type: 'resetProvider', id, scope: activeScope }));
			row.append(action);
			node.append(row);
		}
		if (!endpoints.length && !disabled) {
			const empty = document.createElement('p');
			empty.className = 'hint';
			empty.textContent = 'No providers yet — add one to run a model.';
			node.append(empty);
		}
		const issues = (state && state.providerIssues) || [];
		if (issues.length) {
			const problem = document.createElement('div');
			problem.className = 'provider-issues';
			problem.textContent = issues.join('\n');
			node.append(problem);
		}
	}

	/** Read-only local provider rows: they live on the VS Code UI machine. */
	function renderLocalProviders() {
		const node = $('local-provider-list');
		const empty = $('local-provider-empty');
		const status = $('local-provider-status');
		const reconnect = $('local-reconnect');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		const host = (state && state.localModelHost) || {};
		const hostState = host.state || 'idle';
		const rows = (state && state.localProviders) || [];
		const error = host.error || host.catalogError || '';
		const stale = Boolean(host.stale);
		if (status) {
			status.textContent = localStatusText(host, rows.length, error);
			status.dataset.state = hostState;
			status.classList.toggle('is-error', hostState === 'missing' || hostState === 'incompatible' || hostState === 'degraded');
		}
		if (reconnect) {
			reconnect.disabled = hostState === 'connecting' || hostState === 'missing';
		}
		if (empty) {
			empty.hidden = rows.length > 0;
			empty.textContent = !rows.length && hostState === 'missing'
				? 'Comonad Local is not installed. Install the local model host extension to use local providers.'
				: !rows.length && hostState === 'incompatible'
					? 'Comonad Local has an incompatible version. Update both extensions.'
					: !rows.length && hostState === 'degraded'
						? 'Comonad Local is disconnected — press Reconnect.'
						: !rows.length && hostState === 'connecting'
							? 'Connecting to Comonad Local…'
							: 'No local providers configured.';
		}
		for (const row of rows) {
			const item = document.createElement('div');
			item.className = 'provider-list-row';
			const dot = document.createElement('span');
			dot.className = 'provider-dot ' + (row.needsKey || stale ? 'is-warn' : 'is-ok');
			dot.title = stale
				? 'local host disconnected — showing the last known catalog'
				: row.needsKey ? 'no local key' : 'local provider';
			const text = document.createElement('span');
			text.className = 'provider-list-text';
			text.textContent = [row.id, row.base, row.model, row.models > 1 ? row.models + ' models' : ''].filter(Boolean).join(' · ');
			const badge = document.createElement('span');
			badge.className = 'provider-origin';
			badge.textContent = 'local';
			const key = document.createElement('span');
			key.className = 'provider-key ' + (stale || row.needsKey ? 'is-missing' : 'is-stored');
			key.textContent = stale ? 'stale' : row.needsKey ? 'missing key' : 'key ready';
			key.title = stale
				? 'The local host could not be asked; this row is the last known state'
				: row.needsKey
					? 'No key on the local host — open Comonad Local Model Settings to add one'
					: 'The local host holds a key for this provider';
			item.append(dot, text, badge, key);
			item.tabIndex = 0;
			item.setAttribute('role', 'button');
			item.title = 'Open Local Model Settings';
			item.addEventListener('click', () => post({ type: 'openLocalModels' }));
			item.addEventListener('keydown', (event?: any) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					post({ type: 'openLocalModels' });
				}
			});
			node.append(item);
		}
	}

	/** The one-line bridge state above the local rows: Connected, Connecting, or why it is not. */
	function localStatusText(host?: any, count?: any, error?: any) {
		const version = host && host.localVersion ? 'v' + host.localVersion : '';
		const state = (host && host.state) || 'idle';
		if (state === 'ready') {
			const providers = count ? count + ' provider' + (count === 1 ? '' : 's') : 'no providers';
			return ['Connected', version, providers, host.stale ? 'catalog stale' : '', host.lastOkAt ? 'last ok ' + ago(host.lastOkAt) : '']
				.filter(Boolean)
				.join(' · ');
		}
		if (state === 'connecting') {
			return ['Connecting…', version].filter(Boolean).join(' · ');
		}
		if (state === 'degraded') {
			return ['Disconnected', error, 'press Reconnect'].filter(Boolean).join(' · ');
		}
		if (state === 'missing') {
			return 'Not installed — install the Comonad Local extension on this machine.';
		}
		if (state === 'incompatible') {
			return ['Incompatible version', version, 'update both extensions'].filter(Boolean).join(' · ');
		}
		return 'Not available — install the Comonad Local extension on this machine.';
	}

	function ago(at?: any) {
		const seconds = Math.max(0, Math.round((Date.now() - Number(at)) / 1000));
		if (seconds < 60) {
			return seconds + 's ago';
		}
		return Math.round(seconds / 60) + 'm ago';
	}

	let editingProvider = '';
	let providerEditorDirty = false;

	function jsonField(id?: any, fallback?: any) {
		const node = $(id);
		const text = node ? String(node.value || '').trim() : '';
		if (!text) {
			return fallback;
		}
		return JSON.parse(text);
	}

	function setProviderEditorDirty(dirty?: any) {
		providerEditorDirty = Boolean(dirty);
		const badge = $('provider-editor-dirty');
		if (badge) {
			badge.hidden = !providerEditorDirty;
		}
	}

	function fillDefinitionSelect(current?: any) {
		const node = $('pe-definition');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		for (const def of (state && state.definitions) || []) {
			node.append(option([def.id, def.label || def.id], ''));
		}
		if (current) {
			node.value = current;
		}
	}

	function fillWireSelect(definitionId?: any, current?: any) {
		const node = $('pe-wire');
		if (!node) {
			return;
		}
		const def = ((state && state.definitions) || []).find((row?: any) => row.id === definitionId);
		node.innerHTML = '';
		node.append(option(['', 'Default (catalog family)'], ''));
		for (const wire of (def && def.wires) || []) {
			node.append(option([wire, wire], ''));
		}
		node.value = current || '';
	}

	function openProviderEditor(id?: any) {
		const editor = $('provider-editor');
		const entry = ((state && state.providerEntries) || []).find((row?: any) => row.id === id);
		if (!editor || !entry) {
			return;
		}
		editingProvider = entry.id;
		editor.hidden = false;
		$('provider-editor-title').textContent = 'Edit ' + entry.id;
		$('pe-id').value = entry.id;
		$('pe-id').disabled = true;
		fillDefinitionSelect(entry.provider || entry.id);
		$('pe-base').value = entry.base || '';
		fillWireSelect(entry.provider || entry.id, entry.wire || '');
		$('pe-model').value = entry.model || '';
		$('pe-key-source').value = entry.keySource === 'env' ? 'env' : 'keychain';
		$('pe-key-env').value = Array.isArray(entry.keyEnv) ? entry.keyEnv.join(', ') : entry.keyEnv || '';
		$('pe-chat-path').value = entry.chatPath || '';
		$('pe-models-path').value = entry.modelsPath || '';
		const dump = (value?: any) => (value === undefined ? '' : JSON.stringify(value, null, 2));
		$('pe-headers').value = dump(entry.headers);
		$('pe-options').value = dump(entry.options);
		$('pe-retry').value = dump(entry.retry);
		$('pe-timeouts').value = dump(entry.timeouts);
		$('pe-fallback').value = dump(entry.fallback);
		$('pe-models').value = dump(entry.models);
		$('pe-model-rules').value = dump(entry.modelRules);
		$('pe-auth').value = dump(entry.auth);
		$('provider-editor-errors').hidden = true;
		setProviderEditorDirty(false);
		editor.scrollIntoView({ block: 'nearest' });
	}

	function closeProviderEditor() {
		editingProvider = '';
		setProviderEditorDirty(false);
		const editor = $('provider-editor');
		if (editor) {
			editor.hidden = true;
		}
	}

	function readProviderEditor() {
		const id = String($('pe-id').value || editingProvider).trim().toLowerCase();
		const definition = String($('pe-definition').value || id);
		const keyEnv = String($('pe-key-env').value || '')
			.split(',')
			.map((name?: any) => name.trim())
			.filter(Boolean);
		const entry: any = {
			id,
			base: String($('pe-base').value || '').trim(),
			model: String($('pe-model').value || '').trim(),
			keySource: $('pe-key-source').value === 'env' ? 'env' : 'keychain',
		};
		if (definition && definition !== id) {
			entry.provider = definition;
		}
		if ($('pe-wire').value) {
			entry.wire = $('pe-wire').value;
		}
		if (keyEnv.length) {
			entry.keyEnv = keyEnv.length === 1 ? keyEnv[0] : keyEnv;
		}
		if ($('pe-chat-path').value.trim()) {
			entry.chatPath = $('pe-chat-path').value.trim();
		}
		if ($('pe-models-path').value.trim()) {
			entry.modelsPath = $('pe-models-path').value.trim();
		}
		const optional = [
			['headers', 'pe-headers'],
			['options', 'pe-options'],
			['retry', 'pe-retry'],
			['timeouts', 'pe-timeouts'],
			['fallback', 'pe-fallback'],
			['models', 'pe-models'],
			['modelRules', 'pe-model-rules'],
			['auth', 'pe-auth'],
		];
		for (const [key, field] of optional) {
			const value = jsonField(field, undefined);
			if (value !== undefined) {
				entry[key] = value;
			}
		}
		return entry;
	}

	function bindProviderEditor() {
		const editor = $('provider-editor');
		if (!editor) {
			return;
		}
		editor.addEventListener('input', () => setProviderEditorDirty(true));
		editor.addEventListener('change', () => setProviderEditorDirty(true));
		$('pe-definition').addEventListener('change', () => fillWireSelect($('pe-definition').value, $('pe-wire').value));
		$('pe-save').addEventListener('click', () => {
			try {
				post({ type: 'saveProvider', entry: readProviderEditor(), scope: activeScope });
				setProviderEditorDirty(false);
			} catch (error: any) {
				const box = $('provider-editor-errors');
				box.hidden = false;
				box.textContent = String(error && error.message ? error.message : error);
			}
		});
		$('pe-cancel').addEventListener('click', () => closeProviderEditor());
		$('pe-delete').addEventListener('click', () => {
			if (editingProvider) {
				post({ type: 'deleteProvider', id: editingProvider, scope: activeScope });
				closeProviderEditor();
			}
		});
		$('pe-set-key').addEventListener('click', () => {
			if (editingProvider) {
				post({ type: 'setProviderKey', id: editingProvider, scope: activeScope });
			}
		});
		$('pe-forget-key').addEventListener('click', () => {
			if (editingProvider) {
				post({ type: 'forgetKey', id: editingProvider, scope: activeScope });
			}
		});
	}

	/** The Models tab: the provider list, the JSON map, its status, and the routes. */
	function renderModels() {
		renderProviderList();
		renderLocalProviders();
		if (editingProvider && !providerEditorDirty) {
			openProviderEditor(editingProvider);
		}
		const providers = $('providers');
		if (providers && !editorDirty('providers') && document.activeElement !== providers) {
			const layer = (state && state.providerLayers && state.providerLayers[activeScope]) || {};
			const text = JSON.stringify(layer, null, 2);
			if (providers.value !== text) {
				providers.value = text;
			}
		}
		fillRoutes();
		const status = $('provider-status');
		if (status) {
			status.innerHTML = '';
			// Five fixed columns; what a fixed width cannot hold — the definition, the endpoint
			// URL, the prefix/skip rules, the fallback chain — rides in the row's hover note.
			table(
				status,
				['provider', 'model', 'key', 'listed', 'error'],
				providerStatus.map((row?: any) => ({
					title: [
						row.definitionId !== row.id ? `provider: ${row.definitionId}` : '',
						row.base,
						row.rules ? `rules: ${row.rules}` : '',
						row.fallback ? `fallback: ${row.fallback}` : '',
					]
						.filter(Boolean)
						.join('\n'),
					cells: [
						{ text: row.id, mono: true },
						{ text: row.model, mono: true },
						{ text: row.key, mono: row.key.startsWith('env ') },
						{ text: String(row.listed), num: true },
						{ text: row.error || '' },
					],
				})),
			);
		}
	}

	let editingMcp = '';

	function mcpServersOf() {
		return (state && state.mcpServers) || {};
	}

	function renderMcpList() {
		const node = $('mcp-list');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		const servers = mcpServersOf();
		const ids = Object.keys(servers);
		if (!ids.length) {
			const empty = document.createElement('p');
			empty.className = 'hint';
			empty.textContent = 'No MCP servers yet.';
			node.append(empty);
			return;
		}
		for (const id of ids) {
			const row = servers[id] || {};
			const item = document.createElement('div');
			item.className = 'provider-list-row';
			item.tabIndex = 0;
			item.setAttribute('role', 'button');
			const text = document.createElement('span');
			text.className = 'provider-list-text';
			text.textContent = [id, row.command || row.url || '', row.enabled === false ? 'disabled' : ''].filter(Boolean).join(' · ');
			item.append(text);
			item.addEventListener('click', () => openMcpEditor(id));
			node.append(item);
		}
	}

	function syncMcpKind() {
		const http = $('mcp-kind') && $('mcp-kind').value === 'http';
		if ($('mcp-stdio-fields')) {
			$('mcp-stdio-fields').hidden = http;
		}
		if ($('mcp-http-fields')) {
			$('mcp-http-fields').hidden = !http;
		}
	}

	function openMcpEditor(id?: any) {
		const editor = $('mcp-editor');
		if (!editor) {
			return;
		}
		const servers = mcpServersOf();
		const row = id ? servers[id] || {} : {};
		editingMcp = id || '';
		editor.hidden = false;
		$('mcp-id').value = id || '';
		$('mcp-id').disabled = Boolean(id);
		$('mcp-kind').value = row.url ? 'http' : 'stdio';
		$('mcp-command').value = row.command || '';
		$('mcp-args').value = Array.isArray(row.args) ? row.args.join('\n') : '';
		$('mcp-env').value = row.env
			? Object.keys(row.env)
					.map((key) => key + '=' + row.env[key])
					.join('\n')
			: '';
		$('mcp-url').value = row.url || '';
		$('mcp-headers').value = row.headers ? JSON.stringify(row.headers, null, 2) : '';
		$('mcp-capability').value = row.capability || '';
		$('mcp-timeout').value = row.timeoutMs ? String(row.timeoutMs) : '';
		$('mcp-enabled').checked = row.enabled !== false;
		syncMcpKind();
	}

	function readMcpEditor() {
		const id = String($('mcp-id').value || '').trim();
		if (!id) {
			throw new Error('A server name is required.');
		}
		const row: any = { enabled: $('mcp-enabled').checked };
		if ($('mcp-kind').value === 'http') {
			row.url = String($('mcp-url').value || '').trim();
			if ($('mcp-headers').value.trim()) {
				row.headers = JSON.parse($('mcp-headers').value);
			}
		} else {
			row.command = String($('mcp-command').value || '').trim();
			row.args = String($('mcp-args').value || '')
				.split('\n')
				.map((line?: any) => line.trim())
				.filter(Boolean);
			const env: any = {};
			for (const line of String($('mcp-env').value || '').split('\n')) {
				const at = line.indexOf('=');
				if (at > 0) {
					env[line.slice(0, at).trim()] = line.slice(at + 1);
				}
			}
			if (Object.keys(env).length) {
				row.env = env;
			}
		}
		if ($('mcp-capability').value.trim()) {
			row.capability = $('mcp-capability').value.trim();
		}
		if ($('mcp-timeout').value) {
			row.timeoutMs = Number($('mcp-timeout').value);
		}
		return { id, row };
	}

	function saveMcpServers(servers?: any) {
		pendingSave = 'mcp';
		const text = JSON.stringify(servers, null, 2);
		if ($('mcp')) {
			$('mcp').value = text;
		}
		post({ type: 'saveMcp', json: text, scope: activeScope });
	}

	function bindMcpEditor() {
		if (!$('mcp-add')) {
			return;
		}
		$('mcp-add').addEventListener('click', () => openMcpEditor(''));
		$('mcp-kind').addEventListener('change', syncMcpKind);
		$('mcp-editor-cancel').addEventListener('click', () => {
			editingMcp = '';
			$('mcp-editor').hidden = true;
		});
		$('mcp-editor-save').addEventListener('click', () => {
			try {
				const next = { ...mcpServersOf() };
				const edited = readMcpEditor();
				if (editingMcp && editingMcp !== edited.id) {
					delete next[editingMcp];
				}
				next[edited.id] = edited.row;
				saveMcpServers(next);
				editingMcp = edited.id;
			} catch (error: any) {
				status(String(error && error.message ? error.message : error), true);
			}
		});
		$('mcp-editor-delete').addEventListener('click', () => {
			if (!editingMcp) {
				return;
			}
			const next = { ...mcpServersOf() };
			delete next[editingMcp];
			saveMcpServers(next);
			editingMcp = '';
			$('mcp-editor').hidden = true;
		});
	}

	function renderReadOnly() {
		renderMcpList();
		const mcp = $('mcp');
		if (mcp && !editorDirty('mcp') && document.activeElement !== mcp) {
			const text = JSON.stringify(state.mcpServers || {}, null, 2);
			if (mcp.value !== text) {
				mcp.value = text;
			}
		}
		$('mcp-status').innerHTML = '';
		table($('mcp-status'), ['server', 'connected', 'tools', 'error'], (state.mcp || []).map((item?: any) => [
			{ text: item.name, mono: true },
			{ text: item.connected ? 'yes' : 'no' },
			{ text: String(item.tools), num: true },
			{ text: item.error || '' },
		]));
		table($('tools'), ['tool', 'capability', 'network', 'workspace'], (state.tools || []).map((tool?: any) => ({
			title: tool.description,
			cells: [
				{ text: tool.name, mono: true },
				{ text: tool.capability },
				{ text: tool.network ? 'yes' : '' },
				{ text: tool.workspace ? 'yes' : '' },
			],
		})));
	}

	/* ------------------------------------------------------------------ prompts */

	// The Prompts tab: Comonad's blocks (order, switch, editable static prefix) and the tool
	// definitions (order, switch, read-only definition). The host reads the slice on demand.
	let promptsData: any = null;
	/** The editable copy: arrays whose order is the send order. */
	let promptLayout: any = null;
	/** The row being dragged: { group, index }, or null. */
	let promptDrag: any = null;
	/** The open per-row sheet, or null. One at a time; the row it was opened from gets the focus back. */
	let promptDialog: any = null;
	let promptDialogOpener: any = null;
	let promptDialogSave: any = null;

	const promptKey = (group?: any, row?: any) => group + ':' + (group === 'comonad' ? row.id : row.name);

	function acceptPrompts(data?: any, saved?: any) {
		if (!data) {
			return;
		}
		promptsData = data;
		// A push can land while the user is editing. Only a save response (or a clean form) replaces
		// the local copy; a dirty one keeps its edits and merely refreshes the banner.
		if (!promptLayout || !promptDirty || saved) {
			// The open sheet points at a row of the copy being replaced, so it cannot stay up.
			closePromptDialog();
			promptLayout = {
				comonad: (data.comonad || []).map((row?: any) => ({ ...row })),
				tools: (data.tools || []).map((row?: any) => ({ ...row })),
			};
			promptDirty = false;
		}
		renderPrompts();
	}

	function promptMarkDirty() {
		promptDirty = true;
		updatePromptSave();
		status('Unsaved changes — save or discard them before leaving this page.', false);
	}

	function movePromptRow(group?: any, from?: any, to?: any) {
		const rows = promptLayout && promptLayout[group];
		if (!rows || from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) {
			return;
		}
		const moved = rows.splice(from, 1)[0];
		rows.splice(to, 0, moved);
		promptMarkDirty();
		renderPrompts();
	}

	function promptRowElement(group?: any, row?: any, index?: any) {
		const item = document.createElement('div');
		item.className = 'pr-item' + (row.enabled === false ? ' is-off' : '');
		item.draggable = true;
		item.addEventListener('dragstart', (event?: any) => {
			promptDrag = { group, index };
			item.classList.add('is-dragging');
			event.dataTransfer.effectAllowed = 'move';
			// Firefox needs some data on the transfer before it starts a drag.
			event.dataTransfer.setData('text/plain', promptKey(group, row));
		});
		item.addEventListener('dragend', () => {
			promptDrag = null;
			item.classList.remove('is-dragging');
			document.querySelectorAll('#pr-list .is-drop-target').forEach((node?: any) => node.classList.remove('is-drop-target'));
		});
		item.addEventListener('dragover', (event?: any) => {
			if (!promptDrag || promptDrag.group !== group) {
				return;
			}
			event.preventDefault();
			item.classList.add('is-drop-target');
		});
		item.addEventListener('dragleave', () => item.classList.remove('is-drop-target'));
		item.addEventListener('drop', (event?: any) => {
			if (!promptDrag || promptDrag.group !== group) {
				return;
			}
			event.preventDefault();
			const from = promptDrag.index;
			promptDrag = null;
			movePromptRow(group, from, index);
		});
		const line = document.createElement('div');
		line.className = 'pr-row';

		const toggle = document.createElement('label');
		toggle.className = 'switch';
		toggle.title = row.enabled === false ? 'Send this block' : 'Stop sending this block';
		const input = document.createElement('input');
		input.type = 'checkbox';
		input.checked = row.enabled !== false;
		input.addEventListener('change', () => {
			row.enabled = input.checked;
			promptMarkDirty();
			renderPrompts();
		});
		toggle.append(input, Object.assign(document.createElement('span'), { className: 'knob' }));

		const name = document.createElement('button');
		name.type = 'button';
		name.className = 'pr-name';
		name.textContent = row.name;
		name.title =
			group === 'comonad'
				? row.placement === 'runtime'
					? 'Sent as a model-only message before the user prompt, not in the system prompt'
					: 'View or edit the static prefix'
				: 'View this tool definition';
		// The whole card opens the row's sheet; the switch and the move buttons keep their own jobs.
		line.addEventListener('click', (event?: any) => {
			if (event.target.closest('.switch, .pr-controls')) {
				return;
			}
			openPromptDialog(group, row, name);
		});

		const note = document.createElement('span');
		note.className = 'pr-note';
		note.textContent =
			group === 'comonad'
				? (row.placement === 'runtime' ? 'runtime · ' : '') + (row.tokens || 0) + ' tokens'
				: (row.enabled === false ? 'off · ' : '') + (row.visible ? row.capability : row.reason || 'not offered') + ' · ' + row.tokens + ' tokens';

		const controls = document.createElement('div');
		controls.className = 'pr-controls';
		const control = (glyph?: any, tip?: any, onClick?: any, disabled?: any) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'icon';
			button.textContent = glyph;
			button.title = tip;
			button.disabled = disabled;
			button.addEventListener('click', onClick);
			controls.append(button);
		};
		control('↑', 'Move up', () => movePromptRow(group, index, index - 1), index === 0);
		control('↓', 'Move down', () => movePromptRow(group, index, index + 1), index === promptLayout[group].length - 1);

		line.append(toggle, name, note, controls);
		item.append(line);
		return item;
	}

	/** Puts the row's sheet away and hands the focus back to the row it was opened from. */
	function closePromptDialog() {
		if (!promptDialog) {
			return;
		}
		promptDialog.remove();
		promptDialog = null;
		promptDialogSave = null;
		const opener = promptDialogOpener;
		promptDialogOpener = null;
		if (opener && opener.isConnected) {
			opener.focus();
		}
	}

	/** One row's sheet over the tab: a Comonad block edits its static prefix and shows the text the
	 *  next turn would carry; a tool shows its registered definition read-only. Edits land in the
	 *  layout copy, so Save writes them like any other change on the page. */
	function openPromptDialog(group?: any, row?: any, opener?: any) {
		closePromptDialog();
		promptDialogOpener = opener || null;

		const overlay = document.createElement('div');
		overlay.className = 'pr-dialog';
		overlay.setAttribute('role', 'dialog');
		overlay.setAttribute('aria-modal', 'true');
		overlay.addEventListener('click', (event?: any) => {
			// The backdrop dismisses; a click inside the card stays.
			if (event.target === overlay) {
				closePromptDialog();
			}
		});
		overlay.addEventListener('keydown', (event?: any) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				closePromptDialog();
			}
		});

		const card = document.createElement('div');
		card.className = 'pr-dialog-card';
		const head = document.createElement('div');
		head.className = 'pr-dialog-head';
		const title = document.createElement('span');
		title.className = 'pr-dialog-title';
		const closeIcon = document.createElement('button');
		closeIcon.type = 'button';
		closeIcon.className = 'icon';
		closeIcon.textContent = '×';
		closeIcon.title = 'Close';
		closeIcon.setAttribute('aria-label', 'Close');
		closeIcon.addEventListener('click', () => closePromptDialog());
		head.append(title, closeIcon);

		const meta = document.createElement('p');
		meta.className = 'hint';
		const body = document.createElement('div');
		body.className = 'pr-dialog-body';

		let focusTarget: any = closeIcon;
		if (group === 'comonad') {
			title.textContent = 'Comonad — ' + row.name;
			overlay.setAttribute('aria-label', title.textContent);
			meta.textContent =
				(row.enabled === false ? 'off' : 'on') +
				' · ' +
				row.tokens +
				' tokens';
			const label = document.createElement('label');
			label.textContent = 'Static prefix';
			label.htmlFor = 'pr-prefix';
			const hint = document.createElement('p');
			hint.className = 'hint';
			hint.textContent =
				row.id === 'comonad-tools'
					? 'This guidance is sent when at least one tool is available. A turn with no tools uses the built-in no-tools sentence; the dynamic lines below are always appended.'
					: 'Only this static opening is editable. The generated content below it is rebuilt every turn and is shown read-only.';
			const area = document.createElement('textarea');
			area.id = 'pr-prefix';
			area.className = 'control';
			area.rows = 4;
			area.spellcheck = false;
			area.value = row.prefix;
			area.addEventListener('input', () => {
				row.prefix = area.value;
				promptMarkDirty();
			});
			const generated = document.createElement('label');
			generated.textContent = 'Generated this turn';
			const view = document.createElement('pre');
			view.className = 'pr-view';
			view.textContent = row.text || '(not sent this turn)';
			body.append(meta, label, hint, area, generated, view);
			focusTarget = area;
		} else {
			title.textContent = 'Tool — ' + row.name;
			overlay.setAttribute('aria-label', title.textContent);
			meta.textContent =
				(row.enabled === false ? 'off' : 'on') +
				' · ' +
				(row.visible ? 'offered' : row.reason || 'not offered') +
				' · ' +
				row.capability +
				' · ' +
				row.tokens +
				' tokens';
			const view = document.createElement('pre');
			view.className = 'pr-view';
			view.textContent = (row.description || '') + '\n\n' + JSON.stringify(row.parameters || {}, null, 2);
			body.append(meta, view);
			focusTarget = closeIcon;
		}

		const foot = document.createElement('div');
		foot.className = 'pr-dialog-foot';
		if (group === 'comonad') {
			const reset = document.createElement('button');
			reset.type = 'button';
			reset.className = 'secondary';
			reset.textContent = 'Reset prefix';
			reset.addEventListener('click', () => {
				row.prefix = row.defaultPrefix;
				body.querySelector('textarea').value = row.defaultPrefix;
				promptMarkDirty();
			});
			foot.append(reset);
		}
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'secondary';
		close.textContent = 'Close';
		close.addEventListener('click', () => closePromptDialog());
		const save = document.createElement('button');
		save.type = 'button';
		save.className = 'primary';
		save.textContent = 'Save';
		save.disabled = !promptDirty;
		save.title = 'Write this layout to settings';
		save.addEventListener('click', () => {
			savePrompts();
			closePromptDialog();
		});
		promptDialogSave = save;
		foot.append(close, save);

		card.append(head, body, foot);
		overlay.append(card);
		promptDialog = overlay;
		document.body.append(overlay);
		focusTarget.focus();
	}

	function renderPrompts() {
		const list = $('pr-list');
		if (!list) {
			return;
		}
		list.innerHTML = '';
		if (!promptLayout) {
			list.innerHTML = '<p class="hint">Reading the prompts…</p>';
			return;
		}
		const groups = [
			['Comonad', promptLayout.comonad, 'comonad'],
			['Tools', promptLayout.tools, 'tools'],
		];
		let rows = 0;
		for (const [label, entries, group] of groups) {
			if (!entries.length) {
				continue;
			}
			const heading = document.createElement('h3');
			heading.textContent = label;
			heading.append(Object.assign(document.createElement('span'), { className: 'pr-count', textContent: String(entries.length) }));
			list.append(heading);
			entries.forEach((row?: any, index?: any) => {
				list.append(promptRowElement(group, row, index));
				rows += 1;
			});
		}
		if (!rows) {
			list.innerHTML = '<p class="hint">Nothing to show yet.</p>';
		}

		const note = $('prompts-note');
		note.textContent = '';
		if (promptsData && promptsData.toolsBlockEnabled === false) {
			const line = document.createElement('p');
			line.className = 'hint';
			line.textContent = 'The Tools block is off: no tools will be sent this turn. Turn it back on to offer them.';
			note.append(line);
		}
		$('pr-chat').textContent =
			promptsData && promptsData.chat
				? 'The next turn would run as ' + promptsData.chat.mode + ' · ' + promptsData.chat.approval +
					' · response: ' + promptsData.chat.approvalResponse + ' · ' + promptsData.chat.sandbox + '.'
				: 'No active chat: tools are reported as not offered.';
		updatePromptSave();
	}

	function updatePromptSave() {
		const save = $('pr-save');
		if (save) {
			save.disabled = !promptDirty;
		}
		if (promptDialogSave) {
			promptDialogSave.disabled = !promptDirty;
		}
	}

	function savePrompts() {
		if (!promptLayout) {
			return;
		}
		post({
			type: 'savePrompts',
			prompts: promptLayout.comonad.map((row?: any) => ({ id: row.id, enabled: row.enabled !== false, prefix: row.prefix })),
			toolPrompts: promptLayout.tools.map((row?: any) => ({ name: row.name, enabled: row.enabled !== false })),
			scope: activeScope,
		});
	}

	function resetPrompts() {
		if (!promptsData || !promptLayout) {
			return;
		}
		const current = new Map(promptLayout.comonad.map((row?: any) => [row.id, row]));
		const defaults = (promptsData.defaults && promptsData.defaults.comonad) || [];
		promptLayout.comonad = defaults.map((row?: any, index?: any) => {
			const live: any = current.get(row.id) || {};
			return {
				...live,
				...row,
				order: index,
				enabled: true,
				prefix: row.prefix,
				body: live.body || '',
				text: live.text || '',
				tokens: live.tokens || 0,
			};
		});
		promptLayout.tools = promptLayout.tools
			.slice()
			.sort((left?: any, right?: any) => left.name.localeCompare(right.name))
			.map((row?: any) => ({ ...row, enabled: true }));
		promptMarkDirty();
		renderPrompts();
	}

	/* ------------------------------------------------------------------ inbound */

	/** Draws the tab on screen from the state the panel last pushed. Hidden tabs are not drawn at
	 *  all: their widgets are rebuilt when they are next shown, from this same cache. */
	function renderActive() {
		if (!state) {
			return;
		}
		renderRules();
		// Live controls are always safe to redraw: a focused field is left alone by put().
		// Policies, Agent and UI share this fill, so a remembered Policies tab is never left empty.
		renderLiveForm();
		switch (activeTab) {
			case 'subagents':
				renderSubagents();
				break;
			case 'mcp':
			case 'tools':
				renderReadOnly();
				break;
			case 'models':
				// Rendering must stay pure: a probe here would round-trip inside the render path
				// of the very state push its completion schedules.
				renderModels();
				break;
			case 'plugins':
				renderPlugins();
				break;
			case 'inspect':
				if (activeInspect === 'plugins') {
					renderPluginDeps();
				} else if (activeInspect === 'prompts') {
					renderInspectPrompts();
				}
				break;
			default:
				break;
		}
		syncScopeFields();
	}

	window.addEventListener('message', (event?: any) => {
		const message = event.data as SettingsHostMessage;
		switch (message.type) {
			case 'providerStatus':
				providerStatus = message.rows;
				if (activeTab === 'models') {
					renderModels();
				}
				break;
			case 'pluginTree': {
				const wrap = $('pg-detail-wrap');
				$('pg-detail-title').textContent = 'Dependency tree — ' + message.id;
				$('pg-detail').textContent = message.text;
				wrap.hidden = false;
				wrap.scrollIntoView({ block: 'nearest' });
				break;
			}
			case 'state':
				state = message;
				// The host keeps the last status snapshot and sends it with the rows it describes, so an
				// unrelated settings write cannot make an already-read key flash back to "checking…".
				if (Array.isArray(message.providerStatus)) {
					providerStatus = message.providerStatus;
				}
				scopeInfo = {
					folderOpen: Boolean(message.folderOpen),
					trusted: Boolean(message.trusted),
					sessionAvailable: Boolean(message.sessionAvailable ?? (message.session && message.session.id)),
					sessionTitle: message.sessionTitle || (message.session && message.session.title) || '',
				};
				showScope(activeScope, true);
				renderActive();
				decorateFields();
				if (search && search.value.trim()) {
					applySearch();
				}
				if (!ready) {
					ready = true;
					showTab(activeTab);
				} else {
					scheduleFlow();
				}
				break;
			case 'prompts':
				acceptPrompts(message.prompts, message.saved === true);
				if (message.saved === true) {
					status('Prompts saved.');
				}
				break;
			case 'inspectPrompts':
				inspectPromptsData = message.preview || null;
				inspectPromptsLoading = false;
				if (activeTab === 'inspect' && activeInspect === 'prompts') {
					renderInspectPrompts();
				}
				break;
			case 'models': {
				state.models = Array.isArray(message.models) ? message.models : state.models;
				const config = configOf() || (state && state.config) || {};
				fillModels(message.models, config.model);
				fillRoutes();
				break;
			}
			case 'dirs':
				dirs = message as any;
				renderDirs();
				break;
			case 'editProvider':
				if (typeof message.id === 'string' && message.id) {
					showTab('models');
					openProviderEditor(message.id);
				}
				break;
			case 'ok':
				if (pendingSave) {
					const saved = pendingSave;
					pendingSave = '';
					markDirty(saved, false);
					if (saved === 'providers') {
						renderModels();
					} else if (saved === 'mcp') {
						renderReadOnly();
					} else if (saved === 'routes') {
						fillRoutes();
					}
				}
				status(message.message);
				break;
			case 'scope':
				if (typeof message.scope === 'string') {
					showScope(message.scope, true);
				}
				break;
			case 'error':
				pendingSave = '';
				status(message.message, true);
				break;
		}
	});

	// Decorations that do not depend on host state can land before the first state push.
	decorateFields();
	bindDataTips();
	bindProviderEditor();
	bindMcpEditor();
	const agentModelOpen = $('agent-model-open');
	if (agentModelOpen) {
		agentModelOpen.addEventListener('click', () => showTab('models'));
	}
	for (const pane of document.querySelectorAll('section[data-pane]')) {
		pane.setAttribute('role', 'tabpanel');
		pane.id = 'pane-' + pane.dataset.pane;
		pane.setAttribute('aria-labelledby', 'tab-' + pane.dataset.pane);
	}

	// The panel is pushed its first state on open; this also covers a reload.
	post({ type: 'ready' });
})();
