// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Comonad chat panel. Runs inside the VS Code webview and talks to the extension over postMessage.
 */
import type { ChatGuestMessage, ChatHostMessage } from '../lib/chat-protocol';
import { messageTime } from '../lib/message-time';

declare function acquireVsCodeApi(): {
	postMessage(message: ChatGuestMessage): void;
	getState(): unknown;
	setState(state: unknown): void;
};

declare global {
	interface Window {
		__comonadMarkdown?: { render(text: string): string; highlightCode?(code: string, lang?: string): string };
	}
}

(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const post = (message: ChatGuestMessage): void => vscode.postMessage(message);
	const $ = (id: string): any => document.getElementById(id);
	const messagesEl = $('messages');
	/** The composer's mount: `window.__comonadComposer` owns everything inside this box. */
	const composerMount = $('input');
	const composerPastesEl = $('composer-pastes');
	const composerImagesEl = $('composer-images');
	const mentionEl = $('mention');
	const mentionHead = $('mention-head');
	const mentionList = $('mention-list');
	const environmentChip = $('environment');
	const changesPanel = $('changes-panel');
	const changesHead = $('changes-head');
	const changesTitle = $('changes-title');
	const changesList = $('changes-list');
	const changesToggle = $('changes-toggle');
	const changesActions = $('changes-actions');
	const todosEl = $('todos');
	const todosToggle = $('todos-toggle');
	const todosNew = $('todos-new');
	const todosChevron = $('todos-chevron');
	const todosTitle = $('todos-title');
	const todosList = $('todos-list');
	const barEl = $('bar');
	const chatsEl = $('chats');
	const chatsList = $('chats-list');
	const searchBox = $('search');
	const scopeButton = $('chats-scope');
	const jumpButton = $('jump-latest');
	const editor = $('editor');
	const deleteBar = $('delete-bar');
	const deleteHint = $('delete-hint');
	const deleteCount = $('delete-count');
	const deleteConfirm = $('delete-confirm');
	const deleteCancel = $('delete-cancel');
	const tip = $('tip');

	/* ------------------------------------------------------------------ tooltips */

	// A VS Code-style hover tip; each control carries its explanation in `data-tip`.

	let tipFor: any = null;

	function showTip(target?: any) {
		const text = target.dataset.tip;
		if (!text) {
			return;
		}
		tipFor = target;
		tip.textContent = text;
		tip.hidden = false;
		const rect = target.getBoundingClientRect();
		const width = tip.offsetWidth;
		const height = tip.offsetHeight;
		// While a pill menu is open the tip anchors to the menu itself, so it stays
		// put while the mouse moves between choices.
		const menu = target.closest('.pill-menu');
		const anchor = menu ? menu.getBoundingClientRect() : rect;
		let left;
		let top;
		if (menu && anchor.right + 8 + width <= window.innerWidth - 8) {
			left = anchor.right + 8;
			top = anchor.top;
		} else if (menu && anchor.left - 8 - width >= 8) {
			left = anchor.left - 8 - width;
			top = anchor.top;
		} else {
			left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
			top = anchor.top - height - 6 >= 8 ? anchor.top - height - 6 : anchor.bottom + 6;
		}
		tip.style.left = left + 'px';
		tip.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + 'px';
	}

	function hideTip() {
		tipFor = null;
		tip.hidden = true;
	}

	function refreshTip() {
		if (tipFor && !tipFor.isConnected) {
			hideTip();
			return;
		}
		if (tipFor) {
			showTip(tipFor);
		}
	}

	document.addEventListener('mouseover', (event?: any) => {
		const target = event.target.closest?.('[data-tip]');
		if (!target) {
			hideTip();
			return;
		}
		if (target !== tipFor) {
			showTip(target);
		}
	});
	document.addEventListener('mouseout', (event?: any) => {
		const target = event.target.closest?.('[data-tip]');
		if (target && !target.contains(event.relatedTarget)) {
			hideTip();
		}
	});
	document.addEventListener('focusin', (event?: any) => {
		const target = event.target.closest?.('[data-tip]');
		if (target) {
			showTip(target);
		}
	});
	document.addEventListener('focusout', (event?: any) => {
		const target = event.target.closest?.('[data-tip]');
		if (target && !target.contains(event.relatedTarget)) {
			hideTip();
		}
	});
	document.addEventListener('mousedown', (event?: any) => {
		hideTip();
		if (!event.target.closest?.('.pill') && !modelFlyout.contains(event.target) && !event.target.closest?.('#context-ring') && !event.target.closest?.('#context-card')) {
			closeMenus();
		}
		// The context card is a popover too: a click anywhere else folds it away. The ring itself is excluded so
		// its own click can toggle the card instead of closing it first.
		if (!event.target.closest?.('#context-ring') && !event.target.closest?.('#context-card')) {
			closeContextCard();
		}
		if (planMenuState && !event.target.closest?.('.plan-menu') && !event.target.closest?.('.plan-trigger')) {
			closePlanMenu(false);
		}
		// The chat list behaves like a popover: clicking anywhere else folds it away.
		if (!event.target.closest?.('#chats') && !event.target.closest?.('#history')) {
			closeChats();
		}
		if (mention && !event.target.closest?.('#mention') && !event.target.closest?.('#input')) {
			dismissMention();
		}
	});
	window.addEventListener('blur', () => {
		hideTip();
		hideFlyout();
		closePlanMenu(false);
		closeChats();
		dismissMention();
	});

	/* ------------------------------------------------------------------ pill menus */

	// The send-bar pills open their own menu instead of a native select, so every
	// choice can carry an explanation on hover.

	const pills = new Map();

	function setupPill(control?: any, send?: any) {
		const root = document.querySelector('.pill[data-control="' + control + '"]');
		const trigger = root.querySelector('.pill-trigger');
		const menu = root.querySelector('.pill-menu');
		const entry = { root, trigger, menu, send, current: '' };
		pills.set(control, entry);
		trigger.addEventListener('click', () => {
			if (menu.hidden) {
				openMenu(entry);
			} else {
				closeMenu(entry);
			}
		});
		return entry;
	}

	function openMenu(entry?: any) {
		closeMenus();
		entry.menu.hidden = false;
		entry.trigger.setAttribute('aria-expanded', 'true');
		entry.onOpen?.();
	}

	function closeMenu(entry?: any) {
		entry.menu.hidden = true;
		entry.trigger.setAttribute('aria-expanded', 'false');
		hideFlyout();
	}

	function closeMenus() {
		let closed = false;
		for (const entry of pills.values()) {
			if (!entry.menu.hidden) {
				closeMenu(entry);
				closed = true;
			}
		}
		return closed;
	}

	function fillPill(entry?: any, items?: any, current?: any, purpose?: any) {
		entry.current = current;
		entry.trigger.querySelector('.pill-label').textContent = choiceLabel(items, current);
		entry.trigger.dataset.tip = purpose + '\nCurrent: ' + choiceTitle(items, current);
		entry.menu.innerHTML = '';
		for (const item of items || []) {
			const row = document.createElement('button');
			row.type = 'button';
			row.className = 'pill-choice';
			row.dataset.value = item.id;
			row.disabled = item.disabled === true;
			row.setAttribute('aria-disabled', String(row.disabled));
			row.dataset.tip = item.disabled
				? item.disabledReason || 'This choice is unavailable on this host.'
				: item.description
					? item.label + ' — ' + item.description
					: item.label;
			row.innerHTML = '<span class="pill-choice-label">' + esc((item.id === current ? '✓ ' : '') + (item.label || item.id)) + '</span>';
			row.classList.toggle('is-on', item.id === current);
			row.addEventListener('click', () => {
				if (row.disabled) {
					return;
				}
				closeMenu(entry);
				if (item.id !== entry.current) {
					entry.send(item.id);
				}
			});
			entry.menu.appendChild(row);
		}
	}

	const modePill = setupPill('mode', (mode?: any) => {
		// The card's build default follows the pick at once; the next host state confirms it.
		if (state) {
			state.mode = mode;
		}
		syncPlanCards();
		post({ type: 'setMode', mode });
	});
	// The generation menu is not a setting: every entry runs a generation of that type. The host owns
	// the list (and its wording).
	const GENERATION_TIPS = {
		normal: 'answer the text in the box',
		continue: 'carry the last message on from where it stops',
		impersonate: 'write your next message for you',
		swipe: 'another version of the last reply, keeping the one you are reading',
		regenerate: 'the last reply again',
		quiet: 'a private reply with read-only tools, never added to the chat',
	};
	const generationPill = setupPill('generate', () => undefined);
	const approvalPill = setupPill('approval', (approval?: any) => post({ type: 'setApproval', approval }));
	const sandboxPill = setupPill('sandbox', (sandboxMode?: any) => post({ type: 'setSandboxMode', sandboxMode }));

	/* The model pill: Reasoning effort, Context budget and Model, Cursor-style. */

	/**
	 * The rung's name, from the endpoint's own word. We do not keep a table of levels: the
	 * catalog can say `minimal` or something no build has seen, and the menu must spell it the
	 * way the endpoint does.
	 */
	function effortLabel(id?: any) {
		return id === 'xhigh' ? 'XHigh' : String(id).charAt(0).toUpperCase() + String(id).slice(1);
	}

	/** One line about a rung. Known words get a sentence; an unknown word says what it is. */
	const EFFORT_NOTES = {
		low: 'a quick pass of thinking',
		medium: 'balanced thinking',
		high: 'deep thinking for hard work',
		xhigh: 'between high and max',
		max: 'the deepest thinking the endpoint offers, at the highest cost',
	};

	function effortNote(id?: any) {
		return EFFORT_NOTES[id] || "the provider's own level";
	}

	// The fallback ladder, used only when a model published no facts: these are the words this
	// build knows, which is all we can honestly offer without a catalog entry.
	const EFFORT_FALLBACK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

	// The window the model is treated as having. Auto takes the model's own, which is the only setting
	// that stays right when the model changes; the rest override it for a model whose window is not what
	// its provider documents. None of these cap the history — past the window, older turns are summarized.
	const LIMITS = [
		{ id: 32768, label: '32K' },
		{ id: 65536, label: '64K' },
		{ id: 131072, label: '128K' },
		{ id: 262144, label: '256K' },
		{ id: 524288, label: '512K' },
		{ id: 1048576, label: '1M' },
	];

	const modelPill: any = setupPill('model', (value?: any) => {
		if (value && typeof value === 'object') {
			post(value);
		} else {
			// The card's build default follows the pick at once; the next host state confirms it.
			if (state && typeof value === 'string') {
				state.model = value;
			}
			syncPlanCards();
			post({ type: 'setModel', model: value });
		}
	});

	const modelState = {
		models: [],
		setup: [],
		model: '',
		modelLabel: 'auto',
		reasoningEffort: 'auto',
		reasoningEffortResolved: '',
		contextWindow: 0,
		windowTokens: 0,
		modelWindow: 0,
		thinking: null,
	};

	// Hovering Reasoning / Context / Model expands the choices in a flyout on the right.
	const modelFlyout = document.createElement('div');
	modelFlyout.className = 'pill-menu pill-flyout';
	modelFlyout.hidden = true;
	document.body.append(modelFlyout);
	let flyoutPage = '';
	let modelQuery = '';
	let modelSearch: any = null;
	let modelList: any = null;
	let flyoutShowTimer = 0;
	let flyoutHideTimer = 0;

	/** A token count the way a window is spoken about: 128K, 1M. */
	function formatTokens(tokens?: any) {
		if (tokens >= 1_000_000) {
			return Math.round((tokens / 1_000_000) * 10) / 10 + 'M';
		}
		return Math.round(tokens / 1000) + 'K';
	}

	/** The number the way this menu names it: the fixed label when it is a fixed size, else a rounded one. */
	function windowLabel(tokens?: any) {
		const known = LIMITS.find((row?: any) => row.id === tokens);
		return known ? known.label : formatTokens(tokens);
	}

	/** The declared window, when the catalog published one; 0 means "we were not told". */
	function modelWindow() {
		return Number(modelState.modelWindow) || 0;
	}

	/** The Context row's value: the chat's override, or the window the model declared. */
	function formatLimit(value?: any) {
		const tokens = Number(value) || 0;
		if (tokens > 0) {
			return windowLabel(tokens);
		}
		const own = modelWindow() || modelState.windowTokens;
		return own > 0 ? `Auto (${windowLabel(own)})` : 'Auto';
	}

	/**
	 * The context ladder, bounded by what the model declares. Every row is a number the provider
	 * published: `Auto` is the model's own window, the fixed sizes stop at it, and a window that
	 * is not one of the fixed sizes gets its own row. A pick above the declared window is kept —
	 * it is a deliberate override — but it says so.
	 */
	function contextItems() {
		const own = modelWindow();
		const auto = {
			id: 0,
			label: 'Auto',
			description: own > 0 ? `the model's own ${windowLabel(own)}` : 'the documented fallback window',
		};
		if (!own) {
			return [auto, ...LIMITS.map((row?: any) => ({ ...row, description: `treat the window as ${row.label} tokens` }))];
		}
		const items = [auto];
		for (const row of LIMITS) {
			if (row.id <= own) {
				items.push({ ...row, description: `treat the window as ${row.label} tokens` });
			}
		}
		if (!LIMITS.some((row?: any) => row.id === own)) {
			items.push({ id: own, label: windowLabel(own), description: "the model's own window" });
		}
		const picked = Number(modelState.contextWindow) || 0;
		if (picked > own) {
			items.push({
				id: picked,
				label: `${windowLabel(picked)} — above the model's ${windowLabel(own)}`,
				description: 'the budget follows this number; the endpoint may refuse a conversation this long',
			});
		}
		return items;
	}


	function pageItems(page?: any) {
		if (page === 'reasoning') {
			return reasoningItems();
		}
		if (page === 'context') {
			return contextItems();
		}
		return modelState.models;
	}

	function pageCurrent(page?: any) {
		if (page === 'reasoning') {
			return modelState.reasoningEffort;
		}
		if (page === 'context') {
			return modelState.contextWindow;
		}
		return modelState.model;
	}

	function pagePick(page?: any, id?: any) {
		if (page === 'reasoning') {
			modelPill.send({ type: 'setReasoningEffort', effort: id });
		} else if (page === 'context') {
			modelPill.send({ type: 'setContextWindow', window: id });
		} else {
			modelPill.send(id);
		}
	}

	function placeFlyout(row?: any) {
		const menu = modelPill.menu.getBoundingClientRect();
		const rect = row.getBoundingClientRect();
		const width = modelFlyout.offsetWidth;
		const height = modelFlyout.offsetHeight;
		let left = menu.right + 6;
		if (left + width > window.innerWidth - 8) {
			left = Math.max(8, window.innerWidth - 8 - width);
		}
		// Align with the row, but never reach past the menu's bottom — a flyout that
		// is taller than the rest of the menu grows upward instead.
		let top = Math.min(rect.top - 4, menu.bottom - height);
		top = Math.max(8, Math.min(top, window.innerHeight - 8 - height));
		modelFlyout.style.left = left + 'px';
		modelFlyout.style.top = top + 'px';
	}

	/** Every whitespace token must appear in the label, id or hint: "deepseek flash" works. */
	function modelMatches(item?: any, query?: any) {
		if (!query) {
			return true;
		}
		const haystack = [item.label, item.modelId, item.providerLabel, item.description, item.id, item.scope, item.default ? 'default' : '']
			.filter(Boolean)
			.join(' ')
			.toLowerCase();
		return query
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean)
			.every((token?: any) => haystack.includes(token));
	}

	function flyoutGroup(label?: any) {
		const header = document.createElement('div');
		header.className = 'pill-flyout-group';
		header.textContent = label;
		return header;
	}

	function flyoutRows(): any[] {
		return modelList ? Array.from(modelList.querySelectorAll('button.pill-choice:not([disabled])')) : [];
	}

	function focusModelRow(index?: any) {
		const rows = flyoutRows();
		if (!rows.length) {
			return;
		}
		const target = index < 0 ? rows[rows.length - 1] : rows[Math.min(index, rows.length - 1)];
		target.focus();
	}

	function modelSearchKey(event?: any) {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			focusModelRow(event.key === 'ArrowDown' ? 0 : -1);
		} else if (event.key === 'Enter') {
			const rows = flyoutRows();
			if (rows.length === 1 && !rows[0].dataset.configure) {
				event.preventDefault();
				rows[0].click();
			}
		} else if (event.key === 'Escape') {
			event.preventDefault();
			if (modelQuery) {
				modelQuery = '';
				const field = modelSearch && modelSearch.querySelector('input');
				if (field) {
					field.value = '';
				}
				renderModelList();
			} else {
				hideFlyout(true);
				modelPill.trigger.focus();
			}
		}
	}

	/** The searchable model page: a fixed input and a list that can be refilled without losing focus. */
	function ensureModelFlyout() {
		modelFlyout.innerHTML = '';
		modelSearch = document.createElement('div');
		modelSearch.className = 'pill-flyout-search';
		const field = document.createElement('input');
		field.type = 'search';
		field.placeholder = 'Search models — name or id';
		field.value = modelQuery;
		field.setAttribute('aria-label', 'Search models');
		field.addEventListener('input', () => {
			modelQuery = field.value;
			renderModelList();
		});
		field.addEventListener('keydown', modelSearchKey);
		modelSearch.append(field);
		modelList = document.createElement('div');
		modelList.className = 'pill-flyout-list';
		modelList.addEventListener('keydown', (event?: any) => {
			const rows = flyoutRows();
			const at = rows.indexOf(document.activeElement);
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				const next = event.key === 'ArrowDown' ? at + 1 : at < 0 ? rows.length - 1 : at - 1;
				if (rows.length) {
					rows[Math.max(0, Math.min(next, rows.length - 1))].focus();
				}
			} else if (event.key === 'Escape') {
				event.preventDefault();
				hideFlyout(true);
				modelPill.trigger.focus();
			}
		});
		modelFlyout.append(modelSearch, modelList);
	}

	function renderModelList() {
		if (!modelList) {
			return;
		}
		modelList.innerHTML = '';
		const query = modelQuery.trim();
		const setupByDefinition = new Map();
		for (const row of modelState.setup || []) {
			if (!modelMatches(row, query)) {
				continue;
			}
			const list = setupByDefinition.get(row.providerId) || [];
			list.push(row);
			setupByDefinition.set(row.providerId, list);
		}
		const groups = new Map();
		for (const item of modelState.models) {
			if (item.id === 'auto' || !item.definitionId || !modelMatches(item, query)) {
				continue;
			}
			const groupKey = `${item.scope || 'remote'}:${item.definitionId}`;
			const list = groups.get(groupKey) || {
				label: [item.scope === 'local' ? 'Local' : item.scope === 'remote' ? 'Remote' : '', item.providerLabel || item.definitionId]
					.filter(Boolean)
					.join(' · '),
				items: [],
			};
			list.items.push(item);
			groups.set(groupKey, list);
		}
		const emit = (item?: any) => modelList.append(choiceRow(item, pageCurrent('model'), (id?: any) => pagePick('model', id), modelPill));
		for (const [groupKey, group] of groups) {
			modelList.append(flyoutGroup(group.label));
			for (const item of group.items) {
				emit(item);
			}
			const definitionId = groupKey.slice(groupKey.indexOf(':') + 1);
			for (const row of setupByDefinition.get(definitionId) || []) {
				emit(row);
			}
			setupByDefinition.delete(definitionId);
		}
		// Vendors with no endpoint yet still deserve their group.
		for (const [providerId, rows] of setupByDefinition) {
			modelList.append(flyoutGroup(rows[0].providerLabel || providerId));
			for (const row of rows) {
				emit(row);
			}
		}
		for (const item of modelState.models) {
			if (item.id === 'auto' && modelMatches(item, query)) {
				emit(item);
			}
		}
		if (!modelList.childElementCount) {
			const empty = document.createElement('div');
			empty.className = 'pill-flyout-empty';
			empty.textContent = 'No models match';
			modelList.append(empty);
		}
		// The way out when nothing is configured yet: the wizard writes the provider and its key.
		modelList.append(
			choiceRow(
				{ id: '__configure', label: '⚙ Configure a provider…', description: 'add an OpenAI-compatible endpoint' },
				'',
				() => modelPill.send({ type: 'configureModel' }),
				modelPill,
			),
		);
	}

	/** The rows of one page. Kept apart from placement so a list that lands while the flyout is open can refill it. */
	function fillFlyout(page?: any) {
		if (page === 'model') {
			if (!modelSearch || !modelList) {
				ensureModelFlyout();
			}
			modelSearch.hidden = false;
			renderModelList();
			return;
		}
		modelSearch = null;
		modelList = null;
		modelFlyout.innerHTML = '';
		for (const item of pageItems(page)) {
			modelFlyout.append(choiceRow(item, pageCurrent(page), (id?: any) => pagePick(page, id), modelPill));
		}
	}

	function showFlyout(page?: any, row?: any, focusSearch: any = false) {
		clearTimeout(flyoutShowTimer);
		clearTimeout(flyoutHideTimer);
		hideTip();
		flyoutPage = page;
		fillFlyout(page);
		modelFlyout.hidden = false;
		placeFlyout(row);
		if (page === 'model' && focusSearch) {
			const input = modelSearch && modelSearch.querySelector('input');
			if (input) {
				input.focus();
			}
		}
	}

	function scheduleFlyout(page?: any, row?: any) {
		clearTimeout(flyoutHideTimer);
		clearTimeout(flyoutShowTimer);
		flyoutShowTimer = setTimeout(() => showFlyout(page, row), 80);
	}

	function scheduleHideFlyout(delay: any = 180) {
		clearTimeout(flyoutShowTimer);
		clearTimeout(flyoutHideTimer);
		flyoutHideTimer = setTimeout(hideFlyout, delay);
	}

	function hideFlyout(force: any = false) {
		// Typing in the search field must survive a stray mouseleave; only a pick, Escape or an
		// explicit close passes `force`.
		if (!force && !modelFlyout.hidden && modelFlyout.contains(document.activeElement)) {
			return;
		}
		clearTimeout(flyoutShowTimer);
		clearTimeout(flyoutHideTimer);
		flyoutPage = '';
		modelQuery = '';
		modelSearch = null;
		modelList = null;
		modelFlyout.hidden = true;
		modelFlyout.innerHTML = '';
	}

	modelPill.menu.addEventListener('mouseleave', (event?: any) => {
		if (!modelFlyout.contains(event.relatedTarget)) {
			scheduleHideFlyout();
		}
	});
	modelFlyout.addEventListener('mouseenter', () => {
		clearTimeout(flyoutShowTimer);
		clearTimeout(flyoutHideTimer);
	});
	modelFlyout.addEventListener('mouseleave', (event?: any) => {
		if (!modelPill.menu.contains(event.relatedTarget)) {
			scheduleHideFlyout(120);
		}
	});
	// A focused search field or row owns the flyout until it closes itself.
	modelFlyout.addEventListener('focusin', () => {
		clearTimeout(flyoutShowTimer);
		clearTimeout(flyoutHideTimer);
	});
	modelFlyout.addEventListener('focusout', (event?: any) => {
		if (!modelFlyout.contains(event.relatedTarget) && !modelPill.menu.contains(event.relatedTarget)) {
			scheduleHideFlyout(120);
		}
	});

	function choiceRow(item?: any, current?: any, pick?: any, entry?: any) {
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'pill-choice';
		if (item.id === '__configure') {
			row.dataset.configure = 'true';
		}
		row.dataset.tip = item.description ? item.label + ' — ' + item.description : item.label;
		row.innerHTML =
			'<span class="pill-choice-label">' +
			esc((item.id === current ? '✓ ' : '') + (item.label || item.id)) +
			'</span>' +
			(item.scope ? '<span class="pill-choice-note">' + esc(item.scope) + '</span>' : '') +
			(item.default ? '<span class="pill-choice-note">default</span>' : '') +
			(item.needsKey ? '<span class="pill-choice-note">no key</span>' : '');
		row.classList.toggle('is-on', item.id === current);
		row.addEventListener('click', () => {
			// The menu the row belongs to is the one that has to close: a pick is an action, not a
			// setting that stays open for the next one.
			hideFlyout(true);
			closeMenu(entry);
			pick(item.id);
		});
		return row;
	}

	function flyoutRow(page?: any, label?: any, value?: any) {
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'pill-choice pill-choice-section';
		row.innerHTML =
			'<span class="pill-choice-label">' +
			esc(label) +
			'</span><span class="pill-choice-value">' +
			esc(value) +
			'</span><span class="pill-choice-arrow">›</span>';
		row.addEventListener('mouseenter', () => scheduleFlyout(page, row));
		row.addEventListener('click', () => {
			if (flyoutPage === page && !modelFlyout.hidden) {
				hideFlyout(true);
			} else {
				showFlyout(page, row, page === 'model');
			}
		});
		return row;
	}

	/**
	 * The rungs this model offers, spelled the way the endpoint spells them. `Auto` is always a
	 * choice and `Off` only appears where thinking can actually be turned off; the levels are the
	 * model's own ladder, so a pick can never name a rung nobody accepts. With no facts, the
	 * fallback is the words this build knows — and it says as much.
	 */
	function reasoningItems() {
		const thinking = modelState.thinking;
		const auto = {
			id: 'auto',
			label: 'Auto',
			// The endpoint names the rung it runs when nobody picks; saying it is cheaper than guessing.
			description: thinking && thinking.defaultEffort ? `the model's own default (${effortLabel(thinking.defaultEffort)})` : 'use the provider default',
		};
		const off = { id: 'none', label: 'Off', description: 'answer without extra thinking, where the model allows it' };
		const rungs = (thinking && thinking.efforts && thinking.efforts.length ? thinking.efforts : EFFORT_FALLBACK).map((id?: any) => ({
			id,
			label: effortLabel(id),
			description: effortNote(id),
		}));
		return thinking && !thinking.canDisable ? [auto, ...rungs] : [auto, off, ...rungs];
	}

	/** The Reasoning value, plus the rung the endpoint actually runs when the pick was trimmed. */
	function reasoningValue() {
		const label = effortLabel(modelState.reasoningEffort);
		const resolved = modelState.reasoningEffortResolved;
		return resolved && resolved !== modelState.reasoningEffort && resolved !== 'auto' ? label + ' → ' + effortLabel(resolved) : label;
	}

	function renderModelMenu() {
		const menu = modelPill.menu;
		menu.innerHTML = '';
		menu.append(flyoutRow('reasoning', 'Reasoning', reasoningValue()));
		menu.append(flyoutRow('context', 'Context window', formatLimit(modelState.contextWindow)));
		menu.append(flyoutRow('model', 'Model', modelState.modelLabel));
		const note = document.createElement('div');
		note.className = 'pill-flyout-note';
		note.textContent = 'These picks apply only to this chat.';
		menu.append(note);
	}

	function updateModelPill() {
		// The pill reads out the two things the menu picks at a glance: which model, and how hard
		// it is asked to think. The effort is secondary, so it is dimmed rather than merged into
		// the model name.
		const effort = effortLabel(modelState.reasoningEffort);
		const resolved = modelState.reasoningEffortResolved;
		// A trimmed pick says so on the pill, not only inside the menu.
		const shown =
			resolved && resolved !== modelState.reasoningEffort && resolved !== 'auto'
				? effort + ' → ' + effortLabel(resolved)
				: effort;
		modelPill.trigger.querySelector('.pill-label').innerHTML =
			esc(modelState.modelLabel) + '<span class="pill-effort">· ' + esc(shown) + '</span>';
		modelPill.trigger.dataset.tip =
			'Model — the model for new turns\nCurrent: ' + modelState.modelLabel + ' · Reasoning: ' + shown;
		if (!modelPill.menu.hidden) {
			renderModelMenu();
		}
	}

	modelPill.onOpen = () => {
		renderModelMenu();
	};

	let state: any = null;
	let shownSession: any = null;
	/** The open @ picker, if any. */
	let mention: any = null;
	/**
	 * The query run the reader closed by hand (Escape, a click away, losing focus). The composer keeps
	 * reporting the same `@…`/`/…` run while the caret stays in it; without this it would reopen the
	 * picker on the next keystroke, which is not what dismissing it means.
	 */
	let mentionDismissed: any = null;
	let running = false;
	/** The chat whose turn is running, so Stop targets it after the user switches away. */
	let runningSession: any = null;
	/** A stop was requested and the host has not settled the turn yet. */
	let stopping = false;
	let pinned = true;
	/** Tool step per call id, so a result can be written back into the step that asked for it. */
	const toolCards = new Map();
	/** The subagent conversation requested or on screen, if any. */
	let subagentView: any = null;
	let subagentWanted: any = null;
	/** Tool cards opened in the overlay, so a step update does not fold them again. */
	const subagentOpen = new Map();
	/** The overlay always renders the full work process, whatever the chat's display form is. */
	let subagentRendering = false;
	/** The Task Graph payload on screen, and whether its modal is open or requested. */
	let taskGraphView: any = null;
	let taskGraphWanted = false;
	let taskGraphShown = false;
	let taskGraphTick = 0;

	/* ------------------------------------------------------------------ markdown */

	const esc = (s?: any) =>
		String(s).replace(/[&<>"']/g, (c?: any) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

	/**
	 * Markdown is rendered by the `resources/markdown.js` bundle loaded before this script: CommonMark
	 * blocks and inlines, the `.codeblock` markup and the optional math hooks all live there. The
	 * fallback keeps the transcript readable if the bundle ever fails to load.
	 */
	function md(src?: any) {
		const api = globalThis.__comonadMarkdown;
		if (api && typeof api.render === 'function') {
			try {
				return api.render(String(src));
			} catch {
				// Fall through to escaped text: a renderer failure must not blank the message.
			}
		}
		const text = String(src);
		return text ? '<p>' + esc(text).replace(/\n/g, '<br/>') + '</p>' : '';
	}

	/** The same bundle owns the highlighter the tool cards use for a command line. */
	function highlightCode(lang?: any, code?: any) {
		const api = globalThis.__comonadMarkdown;
		if (api && typeof api.highlightCode === 'function') {
			try {
				return api.highlightCode(String(lang || ''), String(code ?? ''));
			} catch {
				// Fall through to the plain source.
			}
		}
		return esc(String(code ?? ''));
	}

	/* ------------------------------------------------------------------ message bricks */

	/** The transcript follows the newest output only while the reader is still at the end. */
	function scroll(force?: any) {
		if (force || pinned) {
			pinned = true;
			messagesEl.scrollTop = messagesEl.scrollHeight;
		}
		paintJump();
	}

	/** The way back: shown exactly when the transcript has stopped following the end. */
	function paintJump() {
		jumpButton.hidden = pinned;
	}

	// What the reader last saw, so a scroll the content itself caused is not read as the reader
	// scrolling away.
	let lastHeight = messagesEl.scrollHeight;
	let lastTop = messagesEl.scrollTop;

	messagesEl.addEventListener('scroll', () => {
		if (planMenuState) {
			closePlanMenu(false);
		}
		const height = messagesEl.scrollHeight;
		const top = messagesEl.scrollTop;
		const distance = height - top - messagesEl.clientHeight;
		// A picture decoding above the reader grows the transcript, and scroll anchoring moves the
		// offset to hold their place; that scroll event is not the reader leaving the end. Only growth
		// that moved the offset down (never a wheel, which unpins first) keeps the transcript following.
		const grew = height > lastHeight && top >= lastTop;
		lastHeight = height;
		lastTop = top;
		if (distance < 8) {
			// A few pixels of slack, not a screen line: reading the last lines while a reply streams is
			// exactly when the transcript must stop moving under the pointer.
			pinned = true;
		} else if (pinned && grew) {
			scroll(true);
			return;
		} else {
			pinned = false;
		}
		paintJump();
	});

	// The footer (todos, the changes panel) and the panel's own size take room from the transcript
	// without scrolling it: a reader at the end keeps seeing the end.
	if (typeof ResizeObserver === 'function') {
		const follow = new ResizeObserver(() => scroll());
		follow.observe(messagesEl);
		const footerEl = document.querySelector('footer');
		if (footerEl) {
			follow.observe(footerEl);
		}
	}

	// A wheel turned upward unpins before its scroll event lands, so a token painted in the same
	// frame cannot snap the reader back to the bottom first.
	messagesEl.addEventListener(
		'wheel',
		(event?: any) => {
			if (event.deltaY < 0) {
				pinned = false;
				paintJump();
			}
		},
		{ passive: true },
	);

	let touchY = 0;
	messagesEl.addEventListener(
		'touchstart',
		(event?: any) => {
			touchY = event.touches[0]?.clientY ?? 0;
		},
		{ passive: true },
	);
	messagesEl.addEventListener(
		'touchmove',
		(event?: any) => {
			const y = event.touches[0]?.clientY ?? 0;
			if (y > touchY) {
				pinned = false;
				paintJump();
			}
			touchY = y;
		},
		{ passive: true },
	);

	function add(cls?: any, html?: any) {
		const el = document.createElement('div');
		el.className = 'msg ' + cls;
		el.innerHTML = html;
		messagesEl.appendChild(el);
		scroll();
		return el;
	}

	const ICONS = {
		copy: '<svg viewBox="0 0 16 16"><rect x="5.6" y="5.6" width="8" height="8" rx="1.6"/><path d="M10.4 3.4A1.6 1.6 0 0 0 8.8 2.4H4a1.6 1.6 0 0 0-1.6 1.6v4.8c0 .7.4 1.3 1 1.5"/></svg>',
		check: '<svg viewBox="0 0 16 16"><path d="M3.4 8.6l3 3 6.2-6.6"/></svg>',
		fork: '<svg viewBox="0 0 16 16"><circle cx="4.6" cy="3.8" r="1.8"/><circle cx="4.6" cy="12.2" r="1.8"/><circle cx="11.4" cy="3.8" r="1.8"/><path d="M4.6 5.6v4.8M11.4 5.6c0 2.4-2 3.2-4.2 3.6"/></svg>',
		again: '<svg viewBox="0 0 16 16"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.8"/><path d="M13.4 2.6v3.3h-3.3"/></svg>',
		pencil: '<svg viewBox="0 0 16 16"><path d="M10.8 2.6l2.6 2.6-8.1 8.1-3.3.7.7-3.3z"/><path d="M9.4 4l2.6 2.6"/></svg>',
		trash: '<svg viewBox="0 0 16 16"><path d="M3.5 4.5h9"/><path d="M6.5 2.5h3"/><path d="M4.7 4.5l.5 8.5h5.6l.5-8.5"/><path d="M6.8 6.8v4M9.2 6.8v4"/></svg>',
		bolt: '<svg viewBox="0 0 16 16"><path d="M9.2 1.8L3.8 8.9h3.1l-.5 5.3 5.6-7.3H8.8z"/></svg>',
		chevron: '<svg viewBox="0 0 16 16"><path d="M4.4 6.2L8 9.8l3.6-3.6"/></svg>',
		chevronRight: '<svg viewBox="0 0 16 16"><path d="M6.2 4.4L9.8 8l-3.6 3.6"/></svg>',
	};

	function actionRow(actions?: any) {
		const row = document.createElement('div');
		row.className = 'msg-actions';
		for (const { key, icon, label, tip, run, disabled } of actions) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = label === undefined ? 'act' : 'act text';
			button.dataset.act = key;
			button.dataset.tip = tip;
			button.setAttribute('aria-label', tip);
			button.disabled = disabled === true;
			button.setAttribute('aria-disabled', String(disabled === true));
			if (label === undefined) {
				button.innerHTML = ICONS[icon];
			} else {
				button.textContent = label;
			}
			button.addEventListener('click', () => run(button));
			row.appendChild(button);
		}
		return row;
	}

	/** Copies a message and flashes a check, like Cursor's copy button. */
	function copyAction(button?: any, text?: any) {
		post({ type: 'copy', text });
		if (button.classList.contains('is-done')) {
			return;
		}
		const icon = button.innerHTML;
		button.innerHTML = ICONS.check;
		button.classList.add('is-done');
		setTimeout(() => {
			button.innerHTML = icon;
			button.classList.remove('is-done');
		}, 1_200);
	}

	function addCommand(text?: any) {
		add('command', '<div class="bubble md">' + md(text) + '</div>');
	}

	function addNotice(text?: any) {
		add('notice', '<div class="line">' + esc(text) + '</div>');
	}

	/*
	 * A quiet reply is never written to the transcript, so it cannot live in a turn: the host repaints
	 * the transcript on its own (a resync, a chat switch, a display change) and `renderTurns` empties
	 * `#messages`. The authoritative copy is the host's `session.quietReplies`, replayed with every
	 * `turns` payload; this map only keeps the cards of chats visited in this webview, oldest first.
	 * Each entry's `anchor` is the transcript length the quiet turn ended at — its place in the chat.
	 */
	const quietReplies = new Map();

	/**
	 * The steps of the quiet turn that just streamed, keyed by chat, waiting for the `quiet-reply`
	 * that carries its final text. The host also accumulates the turn and sends its own steps with
	 * `quiet-reply`; this bubble harvest is the fallback when it does not.
	 */
	const pendingQuiet = new Map();

	/**
	 * What a quiet turn is worth keeping: its thoughts and the calls it really made. The final text
	 * comes separately in `quiet-reply`, so a text step would only duplicate it; a compaction note is
	 * not something the reader asked to see.
	 */
	function keptQuietSteps(turn?: any) {
		const kept = [];
		for (const step of turn.steps || []) {
			// A step still open here (the turn ended around it) has no settled duration yet: freeze it
			// locally so the card shows a number rather than a blank.
			if (step.kind === 'thought') {
				freeze(step);
				kept.push({
					kind: 'thought',
					text: step.text || '',
					ms: step.ms,
					tokens: step.tokens ?? estimateThoughtTokens(step.text || ''),
				});
			} else if (step.kind === 'tool') {
				freeze(step);
				kept.push({
					kind: 'tool',
					id: step.id,
					name: step.name,
					args: step.args,
					command: step.command,
					description: step.description,
					result: step.result,
					status: step.status,
					images: step.images,
					plan: step.plan,
					subagentId: step.subagentId,
					ms: step.ms,
					tokens: step.tokens,
				});
			}
		}
		return kept;
	}

	function quietCard(id?: any, entry?: any) {
		const el = document.createElement('div');
		el.className = 'msg quiet-reply';
		const label = document.createElement('div');
		label.className = 'quiet-label';
		label.textContent = 'Quiet · not added to the chat';
		label.dataset.tip = 'A quiet reply is never written to the transcript; it is kept at its place in the chat until you dismiss it.';
		// The thoughts and tool calls that led to the reply are the process behind it: they are drawn
		// with the same builders a written turn uses, from the steps harvested before the bubble went.
		// They are a snapshot, not a transcript, so they carry no live clock of their own.
		const steps = document.createElement('div');
		steps.className = 'steps quiet-steps';
		const now = Date.now();
		for (const step of entry.steps || []) {
			steps.appendChild(stepEl(step, false));
			paintTimer(step, false, now);
		}
		const body = document.createElement('div');
		body.className = 'body md quiet-body';
		body.innerHTML = md(entry.text || '(no reply)');
		el.append(
			label,
			...(steps.children.length ? [steps] : []),
			body,
			actionRow([
				{ key: 'copy', icon: 'copy', tip: 'Copy this reply', run: (button?: any) => copyAction(button, entry.text) },
				{
					key: 'dismiss',
					label: 'Dismiss',
					tip: 'Delete this quiet reply from the chat',
					run: () => {
						const list = quietReplies.get(id) || [];
						quietReplies.set(id, list.filter((item?: any) => item.id !== entry.id));
						el.remove();
						// The host keeps the cards on the session; only it can forget one for good.
						post({ type: 'quiet-dismiss', sessionId: id, id: entry.id });
					},
				},
			]),
		);
		return el;
	}

	/**
	 * Puts a card where the quiet turn happened: after every turn that had already ended at or before
	 * its anchor, before the next one. A summary that covers that boundary takes the card into the
	 * folded originals with those turns, so a fold never leaves it floating above the summary.
	 * A card with no finite anchor (an old file, or a reply the host could not store) is appended to
	 * the end, which is where it was drawn before anchors existed.
	 */
	function placeQuietCard(el?: any, entry?: any) {
		const anchor = Number(entry.anchor);
		const covers = Number(summaryInfo && summaryInfo.covers) || 0;
		const folded = messagesEl.querySelector('.summary-originals');
		const holder = folded && anchor > 0 && anchor <= covers ? folded : messagesEl;
		const next = Array.from(holder.children).find(
			(child?: any) => child.classList.contains('turn') && Number(child._turn && child._turn.at) > anchor,
		);
		holder.insertBefore(el, next || null);
	}

	/** Draws the shown chat's quiet history, each card at its own boundary: after every redraw. */
	function renderQuietReplies(sessionId?: any) {
		messagesEl.querySelectorAll('.msg.quiet-reply').forEach((el?: any) => el.remove());
		const id = String(sessionId || '');
		// Newest first: two cards on the same boundary keep the older one above, because each insert
		// lands before the turn the previous one anchored to.
		for (const entry of [...((id && quietReplies.get(id)) || [])].reverse()) {
			const el = quietCard(id, entry);
			// A rebuild is not an arrival: the streamed bubble already showed this reply rise into place.
			el.classList.add('no-anim');
			placeQuietCard(el, entry);
		}
	}

	/* ------------------------------------------------------------------ turns */

	// The transcript is a list of turns: one prompt plus the steps the agent took for it — its
	// thoughts, its text and its tool calls, in the order they happened. A live turn is built with
	// the same builders a replayed one is, so what you watch streaming is what a reload shows, and
	// a turn is never split in two by a refresh.

	let turns = [];
	let live: any = null;
	/** The SillyTavern-style delete selection: from a turn to the newest, or null when idle. */
	let deleteMode: any = null;
	/** The current model-context summary, as sent by the host; `null` when the chat has none. */
	let summaryInfo: any = null;
	/** The loaded page: where it starts, how many turns exist, and whether older turns remain. */
	let pageInfo = { firstTurnIndex: undefined, totalTurns: 0, hasMore: false };
	/** An impersonation is being written into the composer rather than into a turn of the chat. */
	let draft = false;
	/** The open prompt editor's restore function, if one is open. */
	let editing: any = null;

	/** Long prompts fold by default; this remembers the ones the reader opened, across redraws. */
	const promptOpen = new Set();
	/** Per-turn process visibility; absent lets `autoCollapseProcess` decide. Keyed like promptOpen. */
	const processChoice = new Map();
	/** The notice cards the reader opened, keyed like a folded prompt so a redraw keeps them. */
	const noticeOpen = new Set();
	/** Ids for the fold bodies: a redraw of the same card must not repeat an `aria-controls`. */
	let noticeSeq = 0;
	/** The statuses a notice can carry; anything else is drawn as a plain settled task. */
	const NOTICE_KINDS = new Set(['accepted', 'rejected', 'paused', 'blocked', 'cancelled', 'interrupted', 'running']);
	/** Mirrors DEFAULT_PROMPT_FOLD_LINES in services/settings.ts; the state carries the reader's pick. */
	const DEFAULT_PROMPT_FOLD_LINES = 10;
	/** A wrapped row holds roughly this many characters, so one long paragraph folds too. */
	const CHARS_PER_FOLD_ROW = 90;

	/** The reader's folded height in rows, from Settings → UI; a missing or bad value reads as the default. */
	function promptFoldLines() {
		const lines = Math.round(Number(state && state.promptFoldLines));
		return Number.isFinite(lines) && lines > 0 ? lines : DEFAULT_PROMPT_FOLD_LINES;
	}

	/** `sessionId:index` is stable across renderTurns, prependTurns and resyncs that replace turn objects. */
	function promptStateKey(turn?: any) {
		return String(turn.sessionId || (state && state.sessionId) || '') + ':' + turn.index;
	}

	/**
	 * The spans a prompt body can paint: a valid pick, inside the text, in order, never overlapping,
	 * and no more of them than one prompt may carry. A bad span loses its pill, never the text.
	 */
	function validPromptSpans(text?: any, spans?: any) {
		const body = String(text ?? '');
		const kept = [];
		for (const span of Array.isArray(spans) ? spans : []) {
			if (!span || !referenceIsValid(span.request)) {
				continue;
			}
			const start = Number(span.start);
			const end = Number(span.end);
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.length) {
				continue;
			}
			const last = kept[kept.length - 1];
			if (last && start < last.end) {
				continue;
			}
			kept.push({ start, end, request: span.request });
			if (kept.length >= MAX_COMPOSER_REFS) {
				break;
			}
		}
		return kept;
	}

	/** Where a turn's picks sit in its prompt: the host's spans, whenever they are drawable. */
	function promptSpansOf(turn?: any) {
		if (!turn) {
			return [];
		}
		// A host turn carries `referenceSpans`; a live turn can hold either name. An empty
		// `promptSpans` must not hide a non-empty alias.
		const spans = Array.isArray(turn.promptSpans) && turn.promptSpans.length ? turn.promptSpans : turn.referenceSpans;
		return validPromptSpans(turn.prompt, spans);
	}

	/** The picks the pills already cover: their attachments are painted inline and need no chip. */
	function coveredReferenceKeys(turn?: any) {
		return new Set(promptSpansOf(turn).map((span?: any) => referenceKey(span.request)));
	}

	/** How many rows a bubble draws: one per pill, plus one for every chip the spans do not cover. */
	function promptChipCount(turn?: any) {
		const { views, pending } = promptChipViews(turn);
		return promptSpansOf(turn).length + views.length + pending.length;
	}

	function promptIsLong(turn?: any) {
		const text = String(turn.prompt || '');
		const lines = promptFoldLines();
		// A chip is a row of the bubble too: enough of them fill the folded height without any text.
		const rows = (text ? text.split('\n').length : 0) + promptChipCount(turn);
		return text.length > lines * CHARS_PER_FOLD_ROW || rows > lines;
	}

	/** Whether a bubble carries a prompt at all: text, pills, attachments, or the picks behind them. */
	function turnHasPrompt(turn?: any) {
		return Boolean(
			turn &&
				(turn.prompt ||
					(turn.promptAttachments && turn.promptAttachments.length) ||
					(turn.references && turn.references.length) ||
					promptSpansOf(turn).length),
		);
	}

	/** Applies the remembered state to a freshly drawn bubble and its action-row button. */
	function applyPromptState(turn?: any, button?: any) {
		const long = promptIsLong(turn);
		const open = long && promptOpen.has(promptStateKey(turn));
		if (turn._bubble) {
			turn._bubble.classList.toggle('collapsed', long && !open);
		}
		if (button) {
			button.hidden = !long;
			button.textContent = open ? 'Show less' : 'Show more';
			button.setAttribute('aria-expanded', String(open));
			button.dataset.tip = open ? 'Collapse this prompt' : 'Show the full prompt';
		}
	}

	function togglePrompt(turn?: any, button?: any) {
		const key = promptStateKey(turn);
		// The action row keeps its height while the bubble around it collapses. Anchoring to it puts
		// the button (and everything below) back where the reader had it; without this, the shorter
		// transcript left scrollTop on an offset that now points at later content.
		const anchor = button?.closest('.msg-actions') ?? turn._bubble;
		const before = anchor ? anchor.getBoundingClientRect().top : 0;
		if (promptOpen.has(key)) {
			promptOpen.delete(key);
		} else {
			promptOpen.add(key);
		}
		applyPromptState(turn, button);
		if (pinned) {
			// A reader already at the end stays at the end: the fold must not leave them mid-list.
			scroll(true);
			return;
		}
		if (anchor) {
			const delta = anchor.getBoundingClientRect().top - before;
			if (delta) {
				messagesEl.scrollTop += delta;
				paintJump();
			}
		}
	}

	/** The status word a notice item carries, as the class the stylesheet colours it by. */
	function noticeKindClass(kind?: any) {
		const name = String(kind || '').toLowerCase();
		return NOTICE_KINDS.has(name) ? name : 'settled';
	}

	/** Whether a notice card is expanded; keyed like a folded prompt so a redraw keeps it. */
	function noticeIsOpen(turn?: any) {
		return noticeOpen.has(promptStateKey(turn));
	}

	function applyNoticeState(turn?: any) {
		if (!turn._notice) {
			return;
		}
		const open = noticeIsOpen(turn);
		turn._notice.classList.toggle('open', open);
		turn._noticeHead.setAttribute('aria-expanded', String(open));
		turn._noticeHead.dataset.tip = open ? 'Hide the details' : 'Show the details';
	}

	function toggleNotice(turn?: any) {
		const key = promptStateKey(turn);
		if (noticeOpen.has(key)) {
			noticeOpen.delete(key);
		} else {
			noticeOpen.add(key);
		}
		applyNoticeState(turn);
	}

	/** One task of a notice card: how it settled, the id the board shows, and what it did. */
	function noticeItemEl(item?: any) {
		const li = document.createElement('li');
		li.className = 'notice-item ' + noticeKindClass(item && item.kind);
		const line = document.createElement('span');
		line.className = 'notice-line';
		const kind = document.createElement('span');
		kind.className = 'notice-kind';
		kind.textContent = String((item && item.kind) || '');
		const node = document.createElement('code');
		node.className = 'notice-node';
		node.textContent = String((item && item.id) || '');
		line.append(kind, node);
		const role = String((item && item.role) || '');
		if (role) {
			const meta = document.createElement('span');
			meta.className = 'notice-role';
			meta.textContent = role;
			line.appendChild(meta);
		}
		if (item && item.resumable) {
			const badge = document.createElement('span');
			badge.className = 'notice-badge';
			badge.textContent = 'resumable';
			line.appendChild(badge);
		}
		const title = document.createElement('span');
		title.className = 'notice-work';
		title.textContent = String((item && item.title) || '');
		li.append(line, title);
		const detail = String((item && item.detail) || '');
		if (detail) {
			const body = document.createElement('span');
			body.className = 'notice-detail';
			body.textContent = detail;
			li.appendChild(body);
		}
		return li;
	}

	/**
	 * The card a runtime notice draws instead of a bubble. A background-task update is not something
	 * the user said; it is a head that says how many tasks settled and a body that lists them, folded
	 * away by default so the reply the reader is waiting for stays where the eye lands.
	 */
	function noticeEl(turn?: any) {
		const root = document.createElement('div');
		root.className = 'msg user notice';
		const card = document.createElement('div');
		card.className = 'notice-card';
		const bodyId = 'notice-body-' + (noticeSeq += 1);
		const head = document.createElement('button');
		head.type = 'button';
		head.className = 'notice-head';
		head.setAttribute('aria-expanded', 'false');
		head.setAttribute('aria-controls', bodyId);
		head.innerHTML =
			'<span class="notice-glyph">' +
			ICONS.bolt +
			'</span>' +
			'<span class="notice-title"></span>' +
			'<span class="notice-chips"></span>' +
			'<span class="notice-when"></span>' +
			'<span class="notice-chevron">' +
			ICONS.chevron +
			'</span>';
		head.querySelector('.notice-title').textContent = (turn.notice && turn.notice.title) || 'Task update';
		const at = Number(turn.startedAt) || 0;
		head.querySelector('.notice-when').textContent = at ? ago(at) : '';
		const chips = head.querySelector('.notice-chips');
		const counts = (turn.notice && turn.notice.counts) || {};
		for (const kind of Object.keys(counts)) {
			const total = Number(counts[kind]) || 0;
			if (!total) {
				continue;
			}
			const chip = document.createElement('span');
			chip.className = 'notice-chip ' + noticeKindClass(kind);
			chip.textContent = total + ' ' + kind;
			chips.appendChild(chip);
		}
		const body = document.createElement('div');
		body.className = 'notice-body';
		body.id = bodyId;
		const inner = document.createElement('div');
		inner.className = 'notice-inner';
		body.appendChild(inner);
		const notice = turn.notice && Array.isArray(turn.notice.items) ? turn.notice : null;
		if (notice) {
			const list = document.createElement('ul');
			list.className = 'notice-items';
			for (const item of notice.items) {
				list.appendChild(noticeItemEl(item));
			}
			const more = Number(notice.more) || 0;
			if (more > 0) {
				const rest = document.createElement('li');
				rest.className = 'notice-more';
				rest.textContent = '+' + more + ' more — call task_status for the whole board';
				list.appendChild(rest);
			}
			inner.appendChild(list);
			const hint = document.createElement('p');
			hint.className = 'notice-hint';
			hint.textContent = 'Call task_status for the board and details.';
			inner.appendChild(hint);
		} else {
			// A notice written before the card existed carries no items: its text is all there is.
			const text = document.createElement('div');
			text.className = 'notice-prompt';
			text.innerHTML = renderPromptHtml(turn.prompt, promptSpansOf(turn));
			inner.appendChild(text);
		}
		card.append(head, body);
		root.appendChild(card);
		// Copy alone: a notice is not a prompt the reader can edit or re-run.
		const row = actionRow([{ key: 'copy', icon: 'copy', tip: 'Copy the update', run: (button?: any) => copyAction(button, turn.prompt) }]);
		const received = messageTimeEl(turn.startedAt, 'Received at');
		if (received) {
			row.prepend(received);
		}
		root.appendChild(row);
		turn._notice = card;
		turn._noticeHead = head;
		head.addEventListener('click', () => toggleNotice(turn));
		applyNoticeState(turn);
		return root;
	}

	function currentView() {
		if (subagentRendering) {
			return 'rendered';
		}
		return state && (state.display === 'token' || state.display === 'raw') ? state.display : 'rendered';
	}

	/** How a tool card starts: header only (the default), with its preview, or open. */
	function toolCardMode() {
		return state && (state.toolCard === 'preview' || state.toolCard === 'open') ? state.toolCard : 'collapsed';
	}

	function turnTools(turn?: any) {
		return (turn.steps || []).filter((step?: any) => step.kind === 'tool').length;
	}

	function turnAnswer(turn?: any) {
		const steps = (turn.steps || []).filter((step?: any) => step.kind === 'text' && (step.text || '').trim());
		return steps.length ? steps[steps.length - 1].text : '';
	}

	/** A turn's process is its thoughts and ordinary tool calls; plan cards are output, not process. */
	function turnHasProcess(turn?: any) {
		return (turn.steps || []).some((step?: any) => step.kind === 'thought' || (step.kind === 'tool' && !step.plan));
	}

	/** A turn with prose has an answer to keep visible when its process folds away. */
	function turnHasAnswer(turn?: any) {
		return (turn.steps || []).some((step?: any) => step.kind === 'text' && (step.text || '').trim());
	}

	function autoCollapseProcess() {
		return Boolean(state && state.autoCollapseProcess);
	}

	/**
	 * Whether this turn's process is hidden. An explicit per-turn choice wins; otherwise the setting
	 * decides. A running turn never folds: the answer it is still writing must stay attached to it.
	 */
	function processHidden(turn?: any) {
		if (currentView() !== 'rendered' || !turnHasProcess(turn) || !turnHasAnswer(turn)) {
			return false;
		}
		if ((live && live.turn === turn) || (turn.live && !turn.endedAt)) {
			return false;
		}
		const choice = processChoice.get(promptStateKey(turn));
		return choice === undefined ? autoCollapseProcess() : choice;
	}

	/** The process toggle belongs to settled, rendered turns that have both a process and an answer. */
	function processActionVisible(turn?: any, busy?: any) {
		return Boolean(
			!busy &&
				currentView() === 'rendered' &&
				turnHasProcess(turn) &&
				turnHasAnswer(turn) &&
				(!turn.live || turn.endedAt),
		);
	}

	/**
	 * The in-flow Process title at the top of the step column. It stays in first position in both
	 * folded and expanded states: the chevron says which way the next click will go.
	 */
	function processAnchorEl(turn?: any) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'process-anchor';
		button.dataset.act = 'process-open';
		const tip = 'Show this turn’s thinking and tool calls';
		button.dataset.tip = tip;
		button.setAttribute('aria-label', tip);
		button.setAttribute('aria-expanded', 'false');
		button.innerHTML = ICONS.chevronRight + '<span>Process</span>';
		button.addEventListener('click', () => toggleProcess(turn));
		return button;
	}

	/** Paints the turn class, the footer action and the in-flow anchor from one decision. */
	function applyProcessState(turn?: any) {
		if (!turn || !turn._root || !turn._steps) {
			return;
		}
		const canFold = processActionVisible(turn, Boolean(live && live.turn === turn));
		const hidden = canFold && processHidden(turn);
		turn._root.classList.toggle('process-hidden', hidden);
		// The footer toggle is permanent for a settled process; its label and ARIA state follow.
		const button = turn._foot && turn._foot.querySelector('[data-act="process"]');
		if (button) {
			const tip = hidden ? 'Show this turn’s thinking and tool calls' : 'Hide this turn’s thinking and tool calls';
			button.textContent = hidden ? 'Show process' : 'Hide process';
			button.setAttribute('aria-expanded', String(!hidden));
			button.setAttribute('aria-label', tip);
			button.dataset.tip = tip;
		}
		if (!turn._anchor) {
			return;
		}
		turn._anchor.hidden = !canFold;
		if (!canFold) {
			turn._anchor.remove();
			return;
		}
		const tip = hidden ? 'Show this turn’s thinking and tool calls' : 'Hide this turn’s thinking and tool calls';
		turn._anchor.setAttribute('aria-expanded', String(!hidden));
		turn._anchor.setAttribute('aria-label', tip);
		turn._anchor.dataset.tip = tip;
		turn._anchor.innerHTML = (hidden ? ICONS.chevronRight : ICONS.chevron) + '<span>Process</span>';
		// renderSteps() clears the step column on a redraw. The Process title is always the first
		// row of that column, above every thought and tool call, folded or open.
		turn._steps.prepend(turn._anchor);
	}

	function toggleProcess(turn?: any) {
		const wasHidden = processHidden(turn);
		processChoice.set(promptStateKey(turn), !wasHidden);
		applyProcessState(turn);
		if (pinned) {
			// A reader already at the end stays at the end across a very tall fold.
			scroll(true);
		}
		// The in-flow anchor remains in both states, so it is always the stable focus target.
		if (turn._anchor) {
			turn._anchor.focus({ preventScroll: !wasHidden });
		}
	}

	function turnRaw(turn?: any) {
		return (turn.steps || [])
			.map((step?: any) => {
				if (step.kind === 'thought') {
					return 'Thought\n' + (step.text || '');
				}
				if (step.kind === 'tool') {
					return '> ' + (step.name || 'tool') + ' ' + (step.args || '') + '\n' + (step.result || '');
				}
				if (step.kind === 'note' && step.note) {
					const note = step.note;
					const share = note.window > 0 ? Math.round((note.after / note.window) * 100) : 0;
					return (
						'Compaction\n' +
						note.folded +
						' earlier message' +
						(note.folded === 1 ? '' : 's') +
						' · ' +
						formatTokens(note.before) +
						' → ' +
						formatTokens(note.after) +
						' tokens · ' +
						share +
						'% of the ' +
						formatTokens(note.window) +
						' window\n' +
						(note.summary || '')
					);
				}
				return step.text || '';
			})
			.filter(Boolean)
			.join('\n\n');
	}

	/** `840ms`, `3.4s`, `1m 12s` — short enough to sit beside a label. */
	function formatDuration(ms?: any) {
		const value = Math.max(0, Number(ms) || 0);
		if (value < 1_000) {
			return Math.round(value) + 'ms';
		}
		if (value < 60_000) {
			return (value / 1_000).toFixed(value < 10_000 ? 1 : 0) + 's';
		}
		const minutes = Math.floor(value / 60_000);
		const seconds = Math.round((value % 60_000) / 1_000);
		return minutes + 'm ' + seconds + 's';
	}

	/**
	 * A message's short wall-clock stamp: `HH:mm` today, `MM-DD HH:mm` earlier this year, and
	/** The `<time>` element under a message; `null` when the transcript carries no timestamp. */
	function messageTimeEl(at?: any, tipPrefix?: any) {
		const text = messageTime(at);
		if (!text) {
			return null;
		}
		const value = Number(at);
		const stamp = document.createElement('time');
		stamp.className = 'msg-time';
		stamp.dateTime = new Date(value).toISOString();
		stamp.textContent = text;
		stamp.dataset.tip = (tipPrefix ? tipPrefix + ' ' : '') + new Date(value).toLocaleString();
		return stamp;
	}

	/* ------------------------------------------------------------------ tool cards */

	// A tool card's visible words: a one-line title, the utility summary under it, and the output.
	// Shell calls carry their title from the model (`description`), so the host sends it whole; every
	// other title/summary is derived from the name and the arguments here, where the DOM lives.

	const SHELL_TOOL = /^(?:run_shell|start_shell)/;

	const TOOL_LABELS = {
		run_shell: 'Run shell',
		run_shell_readonly: 'Run shell (read-only)',
		start_shell: 'Start shell',
		shell_output: 'Shell output',
		stop_shell: 'Stop shell',
		read_file: 'Read file',
		write_file: 'Write file',
		list_dir: 'List directory',
		grep_files: 'Search files',
		edit_text: 'Edit text',
		edit_ranges: 'Edit ranges',
		find_files: 'Find files',
		find_symbols: 'Find symbols',
		get_diagnostics: 'Get diagnostics',
		git_diff: 'Read git diff',
		run_task: 'Run task',
		fetch_url: 'Fetch URL',
		web_search: 'Search the web',
		ask_user: 'Ask you',
		agent: 'Run agent',
		delegate: 'Delegate tasks',
		task_graph: 'Record task graph',
		task_status: 'Task status',
		message: 'Coordination note',
		skill: 'Run skill',
		memory: 'Use memory',
		todo_write: 'Update todos',
		list_plans: 'List plans',
		read_plan: 'Read plan',
		write_plan: 'Write plan',
		edit_plan: 'Edit plan',
		calculate: 'Calculate',
		describe_numbers: 'Describe numbers',
		percentile: 'Percentile',
		convert_units: 'Convert units',
	};

	const TOOL_FAMILIES = {
		run_shell: 'terminal',
		run_shell_readonly: 'terminal',
		start_shell: 'terminal',
		shell_output: 'terminal',
		stop_shell: 'terminal',
		run_task: 'terminal',
		read_file: 'file',
		list_dir: 'file',
		git_diff: 'file',
		write_file: 'pencil',
		edit_text: 'pencil',
		edit_ranges: 'pencil',
		write_plan: 'pencil',
		edit_plan: 'pencil',
		grep_files: 'search',
		find_files: 'search',
		find_symbols: 'search',
		fetch_url: 'globe',
		web_search: 'globe',
		todo_write: 'list',
		list_plans: 'list',
		read_plan: 'list',
		agent: 'spark',
		skill: 'spark',
		memory: 'spark',
		ask_user: 'spark',
	};

	// The card's glyph is the tool's family, not its name: a shell is a prompt, a read is a page.
	const TOOL_ICONS = {
		terminal: '<svg viewBox="0 0 16 16"><path d="M3 4.2l3.1 3.6L3 11.4"/><path d="M8.4 11.4h4.4"/></svg>',
		file: '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>',
		pencil: '<svg viewBox="0 0 16 16"><path d="M10.6 2.7l2.7 2.7-7.8 7.8-3.3.6.6-3.3z"/><path d="M9.2 4.1l2.7 2.7"/></svg>',
		search: '<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="3.8"/><path d="M10 10l3.3 3.3"/></svg>',
		globe: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.2"/><path d="M2.8 8h10.4M8 2.8c1.5 1.4 2.3 3.2 2.3 5.2S9.5 11.8 8 13.2C6.5 11.8 5.7 10 5.7 8S6.5 4.2 8 2.8z"/></svg>',
		list: '<svg viewBox="0 0 16 16"><path d="M6 4.5h7M6 8h7M6 11.5h7"/><path d="M3.2 4.5h.1M3.2 8h.1M3.2 11.5h.1"/></svg>',
		spark: '<svg viewBox="0 0 16 16"><path d="M8 2.2l1.4 3.8 3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4l3.8-1.4z"/></svg>',
		tool: '<svg viewBox="0 0 16 16"><path d="M9.6 2.6a3.4 3.4 0 0 0-3.2 4.5L2.6 10.9l2.5 2.5 3.8-3.8a3.4 3.4 0 0 0 4.5-3.2l-2 2-2.3-.6-.6-2.3z"/></svg>',
	};
	const CHEVRON_ICON = '<svg viewBox="0 0 16 16"><path d="M4.8 6.4L8 9.6l3.2-3.2"/></svg>';
	// Two arrows closing on a line: a request folded onto the summary that stands in for it.
	const COMPACTION_ICON = '<svg viewBox="0 0 16 16"><path d="M2.8 5.4L5.2 8l-2.4 2.6"/><path d="M13.2 5.4L10.8 8l2.4 2.6"/><path d="M5.8 8h4.4"/></svg>';

	function toolIcon(name?: any) {
		return TOOL_ICONS[TOOL_FAMILIES[name]] || TOOL_ICONS.tool;
	}

	function humanToolName(name?: any) {
		const known = TOOL_LABELS[name];
		if (known) {
			return known;
		}
		const words = String(name || 'tool').replace(/_/g, ' ').trim() || 'tool';
		return words.charAt(0).toUpperCase() + words.slice(1);
	}

	/** A tool call's arguments as an object; clipped or malformed JSON is simply unknown. */
	function toolArgs(step?: any) {
		if (typeof step.args !== 'string' || !step.args.trim()) {
			return null;
		}
		try {
			const parsed = JSON.parse(step.args);
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}

	/* ------------------------------------------------------------------ delegation cards */

	/** The task ids a delegate/resume call named, read back from its (possibly clipped) args. */
	function taskIdsOf(step?: any) {
		const parsed = toolArgs(step);
		return parsed && Array.isArray(parsed.tasks)
			? parsed.tasks.filter((id?: any) => typeof id === 'string' && id.trim() !== '').map((id?: any) => id.trim())
			: [];
	}

	/** The board glyph for a task status; the same mapping drives the footer and a card. */
	function taskGlyph(status?: any) {
		return status === 'accepted'
			? '✔'
			: status === 'rejected' || status === 'cancelled'
				? '✕'
				: status === 'running'
					? '◐'
					: status === 'verifying'
						? '◑'
						: status === 'paused' || status === 'interrupted'
							? '⏸'
							: status === 'blocked'
								? '⊘'
								: '○';
	}

	/** The word after a task id: the rejection code when one exists, so `stopped` is not `coder`. */
	function taskStateLabel(task?: any) {
		if (!task) {
			return '';
		}
		if (task.status === 'rejected') {
			return (task.rejection && task.rejection.code) || 'rejected';
		}
		// A user Stop and a host restart are both `interrupted`; the reader gets one word for both.
		if (task.status === 'interrupted') {
			return 'stopped';
		}
		return task.status;
	}

	/** A task chip's tooltip: title, role/status, writes and the exact rejection or stop reason. */
	function taskTip(task?: any) {
		if (!task) {
			return '';
		}
		return [
			task.title,
			task.role + ' · ' + taskStateLabel(task),
			task.writes && task.writes.length ? 'writes: ' + task.writes.join(', ') : '',
			task.rejection ? task.rejection.code + ': ' + task.rejection.reason : '',
			task.interrupted && task.interrupted.reason ? task.interrupted.reason : '',
		]
			.filter(Boolean)
			.join('\n');
	}

	function taskButton(id?: any, label?: any, tip?: any) {
		return (
			'<button type="button" class="tool-open-subagent" data-subagent="' +
			esc(id) +
			'" data-tip="' +
			esc(tip) +
			'">' +
			esc(label) +
			'</button>'
		);
	}

	/** Work a Stop may interrupt; the modal card and the delegation badge share the rule. */
	function taskLive(task?: any) {
		return Boolean(task) && (task.status === 'queued' || task.status === 'running' || task.status === 'verifying');
	}

	/** The compact Stop a delegation badge carries: it stops the task, it does not open anything. */
	function taskStopButton(id?: any, label?: any) {
		return (
			'<button type="button" class="delegation-stop" data-stop-task="' +
			esc(id) +
			'" aria-label="Stop task ' +
			esc(id) +
			'" data-tip="Stop this task — its transcript is kept so it can be resumed">' +
			esc(label || '■') +
			'</button>'
		);
	}

	/**
	 * The task state a delegate/resume card carries: its node, the worker's session and the last
	 * verifier. The worker finishing is not the delegation finishing, so the node's own status is
	 * the headline, not the child's `finished` flag.
	 */
	function delegationBadges(ids?: any, fallbackId?: any) {
		const board = state && state.taskBoard && Array.isArray(state.taskBoard.nodes) ? state.taskBoard.nodes : [];
		const nodes = ids.map((id?: any) => board.find((node?: any) => node.id === id)).filter(Boolean);
		if (!nodes.length) {
			return fallbackId ? taskButton(fallbackId, 'Open session', 'Open the subagent session') : '';
		}
		const shown = nodes.slice(0, 3);
		const hidden = nodes.length - shown.length;
		const badges = shown
			.map((task?: any) => {
				const verifier = (task.verificationSessionIds || []).slice(-1)[0];
				const worker = task.subagentSessionId
					? taskButton(task.subagentSessionId, 'Open ' + task.role, 'Open the ' + task.role + ' session')
					: '';
				const verify =
					verifier && verifier !== task.subagentSessionId ? taskButton(verifier, 'Verify', 'Open the verifier session') : '';
				const verifiers = task.status === 'verifying' ? (task.verificationSessionIds || []).length : 0;
				const label =
					taskStateLabel(task) +
					(task.status === 'verifying'
						? verifiers
							? ' · ' + verifiers + (verifiers === 1 ? ' verifier' : ' verifiers')
							: ' · awaiting verifier'
						: '');
				return (
					'<span class="delegation ' +
					esc(task.status) +
					'" data-tip="' +
					esc(taskTip(task)) +
					'">' +
					taskGlyph(task.status) +
					' <span class="delegation-name">' +
					esc(task.id) +
					' · ' +
					esc(label) +
					'</span>' +
					worker +
					verify +
					(taskLive(task) ? taskStopButton(task.id) : '') +
					'</span>'
				);
			})
			.join('');
		return hidden > 0
			? badges +
					'<span class="delegation-more" data-tip="' +
					esc(nodes.map((task?: any) => task.id).join('\n')) +
					'">+' +
					hidden +
					' more</span>'
			: badges;
	}

	/** Repaints every delegation card already on screen from the live board. */
	function syncDelegations() {
		for (const card of document.querySelectorAll('#messages .tool-card[data-task-ids]')) {
			const box = card.querySelector('.tool-delegation');
			if (!box) {
				continue;
			}
			const ids = String(card.dataset.taskIds || '')
				.split(',')
				.filter(Boolean);
			const html = delegationBadges(ids, card.dataset.subagent);
			if (box.innerHTML !== html) {
				box.innerHTML = html;
			}
		}
	}

	/** A shell step's command: sent whole by the host, or read back from the (clipped) args. */
	function shellCommandOf(step?: any) {
		if (step.command) {
			return step.command;
		}
		const parsed = SHELL_TOOL.test(step.name || '') ? toolArgs(step) : null;
		return parsed && typeof parsed.command === 'string' ? parsed.command : '';
	}

	/** The model's title for a shell call, sent whole by the host or read back from the args. */
	function shellDescriptionOf(step?: any) {
		if (step.description) {
			return step.description;
		}
		const parsed = SHELL_TOOL.test(step.name || '') ? toolArgs(step) : null;
		return parsed && typeof parsed.description === 'string' ? parsed.description : '';
	}

	/** One trimmed line, clipped for a header or a summary. */
	function oneLine(text?: any, limit?: any) {
		const clean = String(text || '')
			.replace(/\s+/g, ' ')
			.trim();
		return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
	}

	// Shell words that wrap another command, start a compound statement, or only navigate.
	const SHELL_WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'env', 'nohup', 'time', 'timeout', 'nice', 'ionice', 'stdbuf', 'xargs']);
	const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'select', 'in', '!', '{', '}', '(', ')']);
	const SHELL_HEADERS = new Set(['if', 'for', 'while', 'until', 'case', 'select', 'function']);
	const SHELL_NAVIGATION = new Set(['cd', 'export', 'set', 'unset', 'source', '.', ':']);
	// Options that take the next word as their value: `sudo -u root apt`, `nice -n 5 npm`.
	const SHELL_FLAG_VALUES = new Set(['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U', '-n', '-c', '-I', '-P', '-s', '-e']);
	const SHELL_REDIRECT = /^(?:\d*[<>]|&>)/;

	/** Unquoted command separators: `;`, newlines, pipes, `&&`, parentheses and background `&`. */
	function shellSegments(command?: any) {
		const text = String(command);
		const segments = [];
		let current = '';
		let quote = '';
		let escaped = false;
		for (let index = 0; index < text.length; index += 1) {
			const char = text[index];
			if (escaped) {
				current += char;
				escaped = false;
				continue;
			}
			if (char === '\\') {
				current += char;
				escaped = true;
				continue;
			}
			if (quote) {
				current += char;
				if (char === quote) {
					quote = '';
				}
				continue;
			}
			if (char === '"' || char === "'") {
				quote = char;
				current += char;
				continue;
			}
			// `2>&1`, `&>file`: the ampersand belongs to the redirection, not to the command chain.
			if (char === '&' && (current.endsWith('>') || current.endsWith('<') || text[index + 1] === '>')) {
				current += char;
				continue;
			}
			if (';\n()|&'.includes(char)) {
				segments.push(current);
				current = '';
				continue;
			}
			current += char;
		}
		segments.push(current);
		return segments;
	}

	/** The words of one simple command; quotes are stripped and redirections are left out. */
	function shellWords(segment?: any) {
		const words = [];
		let current = '';
		let quote = '';
		let escaped = false;
		for (const char of segment) {
			if (escaped) {
				current += char;
				escaped = false;
				continue;
			}
			if (char === '\\') {
				escaped = true;
				continue;
			}
			if (quote) {
				if (char === quote) {
					quote = '';
				} else {
					current += char;
				}
				continue;
			}
			if (char === '"' || char === "'") {
				quote = char;
				continue;
			}
			if (/\s/.test(char)) {
				if (current) {
					words.push(current);
					current = '';
				}
				continue;
			}
			current += char;
		}
		if (current) {
			words.push(current);
		}
		return words.filter((word?: any) => !SHELL_REDIRECT.test(word));
	}

	/**
	 * The utilities a shell command uses, deduplicated in order: `ls, echo, find, sort`. It is the
	 * subtitle of the card, not a parse of the shell — enough to recognize the call at a glance.
	 */
	function shellUtilities(command?: any) {
		const names = [];
		for (const segment of shellSegments(command)) {
			const words = shellWords(segment);
			let index = 0;
			while (index < words.length) {
				const word = words[index];
				if (SHELL_HEADERS.has(word)) {
					// `for x in …`, `if [ … ]`: the segment declares a block, not a command.
					index = words.length;
					break;
				}
				if (SHELL_NAVIGATION.has(word)) {
					// `cd src && …`: navigating is not what the call is about; drop the segment.
					index = words.length;
					break;
				}
				if (SHELL_WRAPPERS.has(word)) {
					index += 1;
					// `timeout 10 npm`: the duration belongs to the wrapper, not to the command.
					if (word === 'timeout' && index < words.length && !words[index].startsWith('-')) {
						index += 1;
					}
					continue;
				}
				if (word.startsWith('-')) {
					index += 1;
					if (SHELL_FLAG_VALUES.has(word) && index < words.length) {
						index += 1;
					}
					continue;
				}
				if (SHELL_KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
					index += 1;
					continue;
				}
				break;
			}
			if (index >= words.length) {
				continue;
			}
			const name = words[index].split('/').pop();
			if (!name || name === '[' || name === 'test' || names.includes(name)) {
				continue;
			}
			names.push(name);
		}
		const head = names.slice(0, 4);
		if (names.length > 4) {
			head.push('…');
		}
		return head.join(', ');
	}

	const SUMMARY_KEYS = ['path', 'file_path', 'file', 'pattern', 'query', 'url', 'question', 'description', 'prompt', 'name', 'id', 'todos', 'tasks'];

	/** The one argument worth showing beside a non-shell tool's title. */
	function argSummary(step?: any, parsed?: any) {
		if (!parsed) {
			return oneLine(step.args || '', 100);
		}
		for (const key of SUMMARY_KEYS) {
			const value = parsed[key];
			if (typeof value === 'string' && value.trim()) {
				return oneLine(value, 100);
			}
			if (typeof value === 'number') {
				return String(value);
			}
			if (Array.isArray(value)) {
				return '[' + value.length + (value.length === 1 ? ' item' : ' items') + ']';
			}
		}
		const fields = Object.entries(parsed).filter(([, value]) => typeof value === 'string' || typeof value === 'number');
		return fields.length ? oneLine(fields.slice(0, 2).map(([key, value]) => key + '=' + value).join(' '), 100) : '';
	}

	/** The first lines a collapsed card previews: output when done, the command while running. */
	function previewOf(step?: any) {
		const source = step.result !== undefined ? step.result : shellCommandOf(step);
		if (!source) {
			return '';
		}
		const lines = String(source)
			.replace(/\r/g, '')
			.replace(/^\n+/, '')
			.replace(/\s+$/, '')
			.split('\n');
		if (!lines.length || (lines.length === 1 && !lines[0])) {
			return '';
		}
		const limit = step.result === undefined ? 2 : 5;
		const head = lines.slice(0, limit).map((line?: any) => (line.length > 240 ? line.slice(0, 240) + '…' : line));
		if (lines.length > limit) {
			head.push('…');
		}
		const text = head.join('\n');
		return step.result === undefined ? '$ ' + text : text;
	}

	/* ------------------------------------------------------------------ images */

	// The host sends image metadata, never the bytes: each id is fetched once and shared by every
	// thumbnail that names it, so a chat with several open panels does not broadcast megabytes.
	const attachmentUrls = new Map();
	const pendingAttachments = new Set();
	const ATTACHMENT_CACHE_LIMIT = 24;

	function requestAttachment(id?: any) {
		if (!id || attachmentUrls.has(id) || pendingAttachments.has(id)) {
			return;
		}
		pendingAttachments.add(id);
		post({ type: 'attachment', id });
	}

	function imageThumb(part?: any) {
		const img = document.createElement('img');
		img.className = 'thumb';
		img.dataset.attachmentId = part.id;
		img.alt = part.name || 'image';
		img.title = [part.name, part.mime, part.width && part.height ? part.width + '×' + part.height : '']
			.filter(Boolean)
			.join(' · ');
		// Reserve the box the picture will fill from the size in its header. Without it the <img> is
		// empty until the bytes arrive, and the transcript grows a frame after the scroll that was
		// meant to bring the card into view — which a reader following the end sees as the bottom
		// disappearing. The thumbnail's CSS caps are mirrored here so the reserved box is final.
		const width = Number(part.width);
		const height = Number(part.height);
		if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
			const scale = Math.min(1, 180 / width, 120 / height);
			img.width = Math.max(1, Math.round(width * scale));
			img.height = Math.max(1, Math.round(height * scale));
		}
		const url = attachmentUrls.get(part.id);
		if (url) {
			img.src = url;
		} else {
			requestAttachment(part.id);
		}
		// A picture whose header carried no size, or one that decodes after the scroll that placed it,
		// still belongs to the end a following reader is watching; scroll() leaves an unpinned one be.
		img.addEventListener('load', () => scroll());
		return img;
	}

	function imageThumbs(parts?: any) {
		const images = Array.isArray(parts) ? parts.filter((part?: any) => !part.kind || part.kind === 'image') : [];
		if (!images.length) {
			return null;
		}
		// A span, not a div: a tool card keeps its pictures inside the <summary>.
		const box = document.createElement('span');
		box.className = 'thumbs';
		for (const part of images) {
			box.appendChild(imageThumb(part));
		}
		return box;
	}

	function imageLabel(part?: any) {
		const size = part.width && part.height ? ' · ' + part.width + '×' + part.height : '';
		return (part.name || 'image') + size;
	}

	/**
	 * A tool's pictures wait behind one chip until the card is opened. A card that read a screenshot
	 * is a log line, and printing the picture while folded moves every line under it; the chip names
	 * what is waiting, and opening the card — by the chip or by its header — shows the picture in the
	 * body, where folding the card puts it away again.
	 */
	function imageReveal(step?: any, details?: any) {
		const images = Array.isArray(step.images) ? step.images.filter((part?: any) => !part.kind || part.kind === 'image') : [];
		if (!images.length) {
			return null;
		}
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'image-reveal';
		button.dataset.tip = images.length === 1 ? 'Show this image' : 'Show these images';
		button.textContent = images.length === 1 ? '🖼 ' + imageLabel(images[0]) : '🖼 ' + images.length + ' images';
		button.addEventListener('click', (event?: any) => {
			// The chip lives inside the card's <summary>: its click opens the picture, not the card
			// twice. The toggle listener below is the one place that builds it.
			event.preventDefault();
			event.stopPropagation();
			details.open = true;
		});
		return button;
	}

	/**
	 * The parts one chip stands for. A resolved reference leaves several parts (a file body, a symbol
	 * body), and all of them carry the pick in `source.request`: one pick, one chip. A part without a
	 * request is an attachment stored before picks were kept, so it keeps a chip of its own.
	 */
	function referenceViews(parts?: any) {
		const views = [];
		const groups = new Map();
		const entries = Array.isArray(parts) ? parts.map((part?: any, index?: any) => ({ part, index })) : [];
		for (const { part, index } of entries) {
			if (!part || (part.kind !== 'text' && part.kind !== 'document')) {
				continue;
			}
			const request = part.source && part.source.request;
			// A part with no pick (or with one a stored session mangled) is a chip of its own.
			if (!referenceIsValid(request)) {
				views.push({ parts: [part], index });
				continue;
			}
			const key = referenceKey(request);
			const group = groups.get(key);
			if (group) {
				group.parts.push(part);
			} else {
				const created = { request, parts: [part], index };
				groups.set(key, created);
				views.push(created);
			}
		}
		return views;
	}

	/**
	 * The chips a bubble still draws: an attachment no pill covers (an older request-less part, a
	 * reference a participant added) and a pick whose parts have not arrived and has no pill either.
	 */
	function promptChipViews(turn?: any) {
		const parts = Array.isArray(turn && turn.promptAttachments) ? turn.promptAttachments : [];
		const covered = coveredReferenceKeys(turn);
		const views = referenceViews(parts).filter((view?: any) => !view.request || !covered.has(referenceKey(view.request)));
		const known = new Set();
		for (const part of parts) {
			const request = part && part.source && part.source.request;
			if (referenceIsValid(request)) {
				known.add(referenceKey(request));
			}
		}
		const pending = [];
		for (const item of Array.isArray(turn && turn.references) ? turn.references : []) {
			const entry = composerRefEntry(item);
			if (!entry || covered.has(entry.key) || known.has(entry.key)) {
				continue;
			}
			known.add(entry.key);
			pending.push(entry);
		}
		return { views, pending };
	}

	/** One chip: a pick opens the first text file or symbol it resolved; a paste opens its block. */
	function referenceChip(view?: any, turn?: any) {
		const parts = view.parts;
		const first = parts[0];
		const source = first.source || {};
		const chip = document.createElement('span');
		// A pick whose every part failed reads as an error and carries the reason in its tip.
		const failed = parts.every((part?: any) => part.form === 'error');
		chip.className = 'ref' + (failed ? ' error' : '');
		if (view.request) {
			chip.textContent = referenceGlyph(view.request) + referenceNotation(view.request);
		} else if (first.kind === 'document') {
			const pages = first.pages ? ' · p.' + first.pages.start + (first.pages.end === first.pages.start ? '' : '-' + first.pages.end) : '';
			const total = first.pageCount ? '/' + first.pageCount : '';
			chip.textContent = '📄 ' + (first.name || 'PDF') + pages + total;
		} else if (first.name) {
			// A composer paste: its name, never its (possibly very long) body.
			chip.textContent = '📋 ' + first.name;
		} else {
			const range = source.range ? ':' + source.range.start + (source.range.end === source.range.start ? '' : '-' + source.range.end) : '';
			chip.textContent = (first.form === 'folder' ? '📁 ' : first.form === 'symbol' ? 'ƒ ' : '') + (source.symbol || source.path || first.form) + range;
		}
		// Only a resolved file/symbol and a composer paste carry a target; folders, PDFs and error
		// notes stay inert. The dataset is the click handler's only input.
		const target = view.request
			? parts.find(
					(part?: any) =>
						part.kind === 'text' &&
						(part.form === 'file' || part.form === 'symbol' || part.form === 'source') &&
						typeof (part.source && part.source.path) === 'string' &&
						Boolean(part.source.path),
				)
			: first.kind === 'text' &&
					first.origin === 'reference' &&
					(first.form === 'file' || first.form === 'symbol' || first.form === 'source') &&
					typeof source.path === 'string' &&
					Boolean(source.path)
				? first
				: undefined;
		const canPaste = first.kind === 'text' && first.origin === 'user' && first.form === 'note' && Boolean(turn);
		if (target) {
			chip.dataset.refPath = target.source.path;
			if (target.source.range && target.source.range.unit === 'line') {
				chip.dataset.refStart = String(target.source.range.start);
				chip.dataset.refEnd = String(target.source.range.end);
			}
			chip.tabIndex = 0;
			chip.setAttribute('role', 'link');
		} else if (canPaste) {
			chip.dataset.pasteTurn = String(turn.index);
			chip.dataset.pasteIndex = String(view.index);
			chip.dataset.pasteSession = turn.sessionId || (state && state.sessionId) || '';
			chip.tabIndex = 0;
			chip.setAttribute('role', 'link');
		}
		const preview = typeof first.text === 'string' ? first.text.slice(0, 2_000) : '';
		if (preview) {
			chip.title = target
				? 'Open in the editor\n\n' + preview
				: canPaste
					? 'Open the full pasted text\n\n' + preview
					: preview;
		} else if (target) {
			chip.title = 'Open in the editor';
		} else if (canPaste) {
			chip.title = 'Open the full pasted text';
		}
		return chip;
	}

	/** A pick whose parts have not landed yet, with no pill of its own: its chip names what is read. */
	function pendingChip(entry?: any) {
		const chip = document.createElement('span');
		chip.className = 'ref pending';
		chip.textContent = referenceGlyph(entry.reference) + entry.notation;
		chip.title = 'Reading ' + entry.reference.path + '…';
		return chip;
	}

	/**
	 * The pills follow their attachments: pending until the parts land, then error or omitted when the
	 * resolver says so, and openable once there is a file behind them. Only the pills change here —
	 * the bubble and the text around them are never rebuilt.
	 */
	function updatePromptPills(turn?: any) {
		const pills = turn && turn._bubble ? [...turn._bubble.querySelectorAll('.prompt-body .ref-inline')] : [];
		if (!pills.length) {
			return;
		}
		const groups = new Map();
		for (const part of Array.isArray(turn.promptAttachments) ? turn.promptAttachments : []) {
			const request = part && part.source && part.source.request;
			if (!referenceIsValid(request)) {
				continue;
			}
			const key = referenceKey(request);
			const group = groups.get(key);
			if (group) {
				group.push(part);
			} else {
				groups.set(key, [part]);
			}
		}
		const liveTurn = Boolean(live && live.turn === turn);
		for (const pill of pills) {
			const parts = groups.get(pill.dataset.refKey || '') || [];
			if (!parts.length) {
				// The pick's own path (written with the pill) still opens; only its state is pending.
				pill.classList.toggle('pending', liveTurn);
				pill.classList.remove('error', 'omitted');
				pill.title = liveTurn ? 'Reading this reference…' : pill.dataset.refPath || pill.textContent || '';
				continue;
			}
			const failed = parts.every((part?: any) => part.form === 'error');
			const omitted = parts.every((part?: any) => part.form === 'note');
			pill.classList.remove('pending');
			pill.classList.toggle('error', failed);
			pill.classList.toggle('omitted', omitted);
			const target =
				failed || omitted
					? undefined
					: parts.find(
							(part?: any) =>
								part.kind === 'text' &&
								(part.form === 'file' || part.form === 'symbol' || part.form === 'source') &&
								typeof (part.source && part.source.path) === 'string' &&
								Boolean(part.source.path),
						);
			if (target) {
				pill.dataset.refPath = target.source.path;
				if (target.source.range && target.source.range.unit === 'line') {
					pill.dataset.refStart = String(target.source.range.start);
					pill.dataset.refEnd = String(target.source.range.end);
				} else {
					delete pill.dataset.refStart;
					delete pill.dataset.refEnd;
				}
				pill.tabIndex = 0;
				pill.setAttribute('role', 'link');
				const preview = typeof target.text === 'string' ? target.text.slice(0, 2_000) : '';
				pill.title = preview ? 'Open in the editor\n\n' + preview : 'Open in the editor';
			} else {
				delete pill.dataset.refPath;
				delete pill.dataset.refStart;
				delete pill.dataset.refEnd;
				pill.removeAttribute('tabindex');
				pill.removeAttribute('role');
				pill.title = failed
					? 'This reference could not be read'
					: omitted
						? 'This reference was left out of the prompt'
						: pill.textContent || '';
			}
		}
	}

	function renderPromptAttachments(turn?: any) {
		if (!turn || !turn._bubble) {
			return;
		}
		// The picks already sit inline: the resolved parts change the pills and add the leftovers.
		updatePromptPills(turn);
		const old = turn._bubble.querySelector('.refs');
		if (old) {
			old.remove();
		}
		const { views, pending } = promptChipViews(turn);
		if (!views.length && !pending.length) {
			return;
		}
		const box = document.createElement('div');
		box.className = 'refs';
		for (const view of views) {
			box.appendChild(referenceChip(view, turn));
		}
		for (const entry of pending) {
			box.appendChild(pendingChip(entry));
		}
		turn._bubble.appendChild(box);
	}

	/** One attachment's bytes, for every thumbnail that is already waiting on it. */
	function attachmentReply(message?: any) {
		const id = String(message.id || '');
		pendingAttachments.delete(id);
		const url = typeof message.url === 'string' ? message.url : '';
		if (url) {
			attachmentUrls.set(id, url);
			if (attachmentUrls.size > ATTACHMENT_CACHE_LIMIT) {
				const oldest = attachmentUrls.keys().next().value;
				if (oldest !== undefined) {
					attachmentUrls.delete(oldest);
				}
			}
		}
		for (const img of document.querySelectorAll('img.thumb[data-attachment-id="' + CSS.escape(id) + '"]')) {
			if (url) {
				img.src = url;
			} else {
				img.classList.add('missing');
				img.alt = 'image unavailable';
				img.title = 'image unavailable';
			}
		}
	}

	/* ------------------------------------------------------------------ plan build picker */

	/** Build selections per plan card, keyed by session + call id: replay rebuilds the step objects. */
	const planChoices = new Map();
	/** The one open picker: { trigger, step, field, active, items } or null. */
	let planMenuState: any = null;
	let planMenuEl: any = null;

	const PLAN_MODE_FALLBACK = [
		{ id: 'sw', label: 'Edit', description: 'change files; tests run in a scratch shell' },
		{ id: 'aw', label: 'Execute', description: 'change files; any shell command' },
	];

	function planModeChoices() {
		const modes = state && Array.isArray(state.modes)
			? state.modes.filter((item?: any) => item && (item.id === 'sw' || item.id === 'aw'))
			: [];
		return modes.length ? modes : PLAN_MODE_FALLBACK;
	}

	function planModelChoices() {
		return modelState.models;
	}

	function planChoiceKey(step?: any) {
		const plan = (step && step.plan) || {};
		return (plan.sessionId || '') + ':' + ((step && step.id) || plan.name || '');
	}

	/** A card's explicit build picks. Until one is made the card follows the live session below. */
	function planChoice(step?: any) {
		const key = planChoiceKey(step);
		let choice = planChoices.get(key);
		if (!choice) {
			choice = {};
			planChoices.set(key, choice);
			if (planChoices.size > 200) {
				planChoices.delete(planChoices.keys().next().value);
			}
		}
		return choice;
	}

	/** The mode the build will run in: an explicit pick, else the session's — only sw/aw can build. */
	function planBuildMode(choice?: any) {
		if (choice && (choice.mode === 'sw' || choice.mode === 'aw')) {
			return choice.mode;
		}
		return state && (state.mode === 'sw' || state.mode === 'aw') ? state.mode : 'sw';
	}

	/** The model the build will run with: an explicit pick, else the session's. */
	function planBuildModel(choice?: any) {
		if (choice && typeof choice.model === 'string' && choice.model) {
			return choice.model;
		}
		return (state && typeof state.model === 'string' && state.model) || 'auto';
	}

	function planModelItem(id?: any) {
		return planModelChoices().find((item?: any) => item.id === id);
	}

	function planModelLabel(id?: any) {
		const item = planModelItem(id);
		if (item) {
			return item.label;
		}
		if (state && state.model === id && state.modelLabel) {
			return state.modelLabel;
		}
		return id === 'auto' ? 'Auto' : id;
	}

	function planModeLabel(id?: any) {
		const item = planModeChoices().find((choice?: any) => choice.id === id);
		return (item && item.label) || (id === 'aw' ? 'Execute' : 'Edit');
	}

	function planTrigger(field?: any, label?: any, tip?: any) {
		const trigger = document.createElement('button');
		trigger.type = 'button';
		trigger.className = 'pill-trigger plan-trigger';
		trigger.dataset.planPick = field;
		trigger.setAttribute('aria-haspopup', 'listbox');
		trigger.setAttribute('aria-expanded', 'false');
		trigger.dataset.tip = tip;
		const text = document.createElement('span');
		text.className = 'pill-label';
		text.dataset.planLabel = field;
		text.textContent = label;
		const chev = document.createElement('span');
		chev.className = 'chev';
		chev.setAttribute('aria-hidden', 'true');
		chev.textContent = '▾';
		trigger.append(text, chev);
		return trigger;
	}

	function planField(label?: any, trigger?: any) {
		const field = document.createElement('div');
		field.className = 'plan-field';
		const text = document.createElement('span');
		text.className = 'plan-field-label';
		text.textContent = label;
		field.append(text, trigger);
		return field;
	}

	/** A finished plan: its own card, not a tool row, so the build controls are always visible. */
	function planCard(step?: any, plan?: any) {
		const tool = step.name || 'write_plan';
		const card = document.createElement('div');
		card.className = 'tool-card plan-card';
		card.dataset.status = step.status === 'error' ? 'error' : 'ok';
		card.dataset.tool = tool;
		if (step.id) {
			card.dataset.callId = step.id;
		}
		card.dataset.plan = plan.name;
		card.dataset.relative = plan.relative || '';
		card.dataset.session = plan.sessionId || '';

		const head = document.createElement('div');
		head.className = 'plan-head';
		const glyph = document.createElement('span');
		glyph.className = 'plan-glyph';
		glyph.setAttribute('aria-hidden', 'true');
		glyph.innerHTML = toolIcon(tool);
		const heading = document.createElement('span');
		heading.className = 'plan-heading';
		const eyebrow = document.createElement('span');
		eyebrow.className = 'plan-eyebrow';
		const dot = document.createElement('span');
		dot.className = 'plan-dot';
		eyebrow.append(dot, document.createTextNode(plan.edited ? 'Plan updated' : 'Plan ready'));
		const name = document.createElement('span');
		name.className = 'plan-name';
		name.textContent = plan.name;
		const path = document.createElement('span');
		path.className = 'plan-path';
		path.textContent = plan.relative || plan.name;
		heading.append(eyebrow, name, path);
		head.append(glyph, heading);
		card.append(head);

		const choice = planChoice(step);
		const controls = document.createElement('div');
		controls.className = 'plan-controls';
		const modelTrigger = planTrigger('model', planModelLabel(planBuildModel(choice)), 'Model for the implementing turn');
		const modeTrigger = planTrigger('mode', planModeLabel(planBuildMode(choice)), 'Agent mode for the implementing turn');
		const actions = document.createElement('div');
		actions.className = 'plan-actions';
		const preview = document.createElement('button');
		preview.type = 'button';
		preview.className = 'plan-preview';
		preview.dataset.plan = plan.name;
		preview.dataset.planAction = 'preview';
		preview.dataset.session = plan.sessionId || '';
		preview.dataset.tip = 'Open this plan in the Markdown preview';
		preview.textContent = 'Preview';
		const build = document.createElement('button');
		build.type = 'button';
		build.className = 'plan-build primary';
		build.dataset.plan = plan.name;
		build.dataset.planAction = 'build';
		build.dataset.session = plan.sessionId || '';
		build.textContent = 'Build plan';
		actions.append(preview, build);
		controls.append(planField('Model', modelTrigger), planField('Mode', modeTrigger), actions);
		card.append(controls);

		if (step.result !== undefined) {
			const trace = document.createElement('details');
			trace.className = 'plan-trace';
			const summary = document.createElement('summary');
			const record = document.createElement('span');
			record.textContent = 'Tool record';
			const meta = document.createElement('span');
			meta.className = 'plan-trace-meta';
			meta.textContent = tool + ' · ' + (card.dataset.status === 'error' ? 'error' : 'ok');
			summary.append(record, meta);
			const out = document.createElement('pre');
			out.className = 'plan-trace-out';
			out.textContent = step.result || '(no output)';
			trace.append(summary, out);
			card.append(trace);
		}

		step._card = card;
		(card as any)._planStep = step;
		syncPlanCard(card);
		return card;
	}

	function setPlanTrigger(card?: any, field?: any, label?: any, tip?: any, warning?: any) {
		const trigger = card.querySelector('button[data-plan-pick="' + field + '"]');
		if (!trigger) {
			return;
		}
		const text = trigger.querySelector('[data-plan-label="' + field + '"]');
		if (text) {
			text.textContent = label;
		}
		trigger.dataset.tip = tip;
		trigger.classList.toggle('is-warning', Boolean(warning));
	}

	function syncPlanCard(card?: any) {
		const step = card && card._planStep;
		if (!step || !step.plan) {
			return;
		}
		const choice = planChoice(step);
		const model = planBuildModel(choice);
		const mode = planBuildMode(choice);
		const modelItem = planModelItem(model);
		const modelLabel = planModelLabel(model);
		const modeItem = planModeChoices().find((item?: any) => item.id === mode);
		const modeLabel = planModeLabel(mode);
		const modelTip =
			'Model for the implementing turn\nCurrent: ' +
			(modelItem && modelItem.description ? modelLabel + ' — ' + modelItem.description : modelLabel);
		const modeTip =
			'Agent mode for the implementing turn\nCurrent: ' +
			(modeItem && modeItem.description ? modeLabel + ' — ' + modeItem.description : modeLabel);
		setPlanTrigger(card, 'model', modelLabel, modelTip, Boolean(modelItem && modelItem.needsKey));
		setPlanTrigger(card, 'mode', modeLabel, modeTip, false);
		const build = card.querySelector('button.plan-build');
		if (build) {
			const blocked = running
				? 'A turn is running — wait for it to finish.'
				: modelItem && modelItem.needsKey
					? 'This model has no API key — pick another one.'
					: '';
			build.disabled = Boolean(blocked);
			build.dataset.tip =
				blocked || 'Implement ' + step.plan.name + ' with ' + modelLabel + ' in ' + modeLabel + ' mode';
		}
	}

	function syncPlanCards() {
		for (const card of document.querySelectorAll('.plan-card')) {
			syncPlanCard(card);
		}
		if (planMenuState) {
			fillPlanMenu();
		}
	}

	function planMenuRows() {
		return planMenuEl ? [...planMenuEl.querySelectorAll('button.plan-option')] : [];
	}

	function planOptionRow(item?: any, current?: any) {
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'pill-choice plan-option';
		row.setAttribute('role', 'option');
		row.setAttribute('aria-selected', String(item.id === current));
		row.tabIndex = -1;
		row.dataset.planValue = item.id;
		row.classList.toggle('is-on', item.id === current);
		row.dataset.tip = item.description ? item.label + ' — ' + item.description : item.label;
		const text = document.createElement('span');
		text.className = 'plan-option-text';
		const label = document.createElement('span');
		label.className = 'pill-choice-label';
		label.textContent = (item.id === current ? '✓ ' : '') + (item.label || item.id);
		text.append(label);
		if (item.description) {
			const detail = document.createElement('span');
			detail.className = 'plan-option-detail';
			detail.textContent = item.description;
			text.append(detail);
		}
		row.append(text);
		if (item.needsKey) {
			const note = document.createElement('span');
			note.className = 'pill-choice-note';
			note.textContent = 'no key';
			row.append(note);
			row.disabled = true;
			row.setAttribute('aria-disabled', 'true');
		}
		return row;
	}

	function fillPlanMenu() {
		const current = planMenuState;
		if (!current || !planMenuEl) {
			return;
		}
		const items = current.field === 'model' ? planModelChoices() : planModeChoices();
		const choice = planChoice(current.step);
		const selected = current.field === 'model' ? planBuildModel(choice) : planBuildMode(choice);
		const previous = current.active;
		planMenuEl.innerHTML = '';
		planMenuEl.setAttribute('aria-label', current.field === 'model' ? 'Model for the build' : 'Agent mode for the build');
		current.items = items;
		for (const item of items) {
			planMenuEl.append(planOptionRow(item, selected));
		}
		const rows = planMenuRows();
		if (!rows.length) {
			const hint = document.createElement('div');
			hint.className = 'plan-menu-hint';
			hint.textContent =
				current.field === 'model' ? 'No models configured — add a provider in Settings.' : 'No build modes available.';
			planMenuEl.append(hint);
			current.active = -1;
			return;
		}
		const chosen = items.findIndex((item?: any) => item.id === selected && !item.needsKey);
		const enabled = rows.findIndex((row?: any) => !row.disabled);
		current.active =
			previous >= 0 && previous < rows.length && !rows[previous].disabled
				? previous
				: chosen >= 0
					? chosen
					: enabled;
		if (!planMenuEl.hidden) {
			setPlanActive(current.active);
		}
	}

	function ensurePlanMenu(trigger?: any) {
		if (!planMenuEl) {
			planMenuEl = document.createElement('div');
			planMenuEl.id = 'plan-picker';
			planMenuEl.className = 'pill-menu plan-menu';
			planMenuEl.setAttribute('role', 'listbox');
			planMenuEl.hidden = true;
			planMenuEl.addEventListener('keydown', planMenuKey);
			planMenuEl.addEventListener('click', (event?: any) => {
				const row = event.target.closest('button.plan-option');
				if (row && !row.disabled) {
					event.preventDefault();
					event.stopPropagation();
					pickPlanValue(planMenuRows().indexOf(row));
				}
			});
		}
		// The overlay makes every other body child inert, so its menu must live inside it.
		const parent = trigger.closest('#subagent-view') || document.body;
		if (planMenuEl.parentElement !== parent) {
			parent.append(planMenuEl);
		}
		return planMenuEl;
	}

	function placePlanMenu(trigger?: any) {
		const rect = trigger.getBoundingClientRect();
		const width = planMenuEl.offsetWidth;
		const height = planMenuEl.offsetHeight;
		let left = rect.left;
		if (left + width > window.innerWidth - 8) {
			left = Math.max(8, window.innerWidth - 8 - width);
		}
		let top = rect.bottom + 6;
		if (top + height > window.innerHeight - 8 && rect.top - 6 - height >= 8) {
			top = rect.top - 6 - height;
		}
		top = Math.max(8, Math.min(top, window.innerHeight - 8 - height));
		planMenuEl.style.left = left + 'px';
		planMenuEl.style.top = top + 'px';
	}

	function planMenuNextEnabled(from?: any, delta?: any) {
		const rows = planMenuRows();
		if (!rows.length) {
			return -1;
		}
		let index = from;
		for (let step = 0; step < rows.length; step += 1) {
			index = (index + delta + rows.length) % rows.length;
			if (!rows[index].disabled) {
				return index;
			}
		}
		return -1;
	}

	function setPlanActive(index?: any) {
		const current = planMenuState;
		const rows = planMenuRows();
		if (!current || !rows.length || index < 0) {
			return;
		}
		current.active = index;
		rows.forEach((row?: any, at?: any) => {
			const active = at === index;
			row.classList.toggle('active', active);
			if (active) {
				row.focus({ preventScroll: true });
				row.scrollIntoView({ block: 'nearest' });
			}
		});
	}

	function planMenuKey(event?: any) {
		if (!planMenuState) {
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closePlanMenu(true);
		} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			setPlanActive(planMenuNextEnabled(planMenuState.active, event.key === 'ArrowDown' ? 1 : -1));
		} else if (event.key === 'Home') {
			event.preventDefault();
			setPlanActive(planMenuNextEnabled(-1, 1));
		} else if (event.key === 'End') {
			event.preventDefault();
			setPlanActive(planMenuNextEnabled(planMenuRows().length, -1));
		} else if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			pickPlanValue(planMenuState.active);
		} else if (event.key === 'Tab') {
			closePlanMenu(false);
		}
	}

	function pickPlanValue(index?: any) {
		const current = planMenuState;
		const item = current && current.items[index];
		if (!item || item.needsKey) {
			return;
		}
		const card = current.trigger.closest('.plan-card');
		const choice = planChoice(current.step);
		if (current.field === 'model') {
			choice.model = item.id;
		} else {
			choice.mode = item.id;
		}
		closePlanMenu(true);
		if (card) {
			syncPlanCard(card);
		}
	}

	function openPlanMenu(trigger?: any) {
		const card = trigger.closest('.plan-card');
		const step = card && card._planStep;
		const field = trigger.dataset.planPick;
		if (!step || (field !== 'model' && field !== 'mode')) {
			return;
		}
		closePlanMenu(false);
		closeToolMenus();
		closeMenus();
		hideFlyout();
		closeMention();
		ensurePlanMenu(trigger);
		planMenuState = { trigger, step, field, active: -1, items: [] };
		// Fill while hidden, then reveal and position: the measuring and focus wait for layout.
		fillPlanMenu();
		planMenuEl.hidden = false;
		trigger.setAttribute('aria-expanded', 'true');
		placePlanMenu(trigger);
		setPlanActive(planMenuState.active);
	}

	function closePlanMenu(returnFocus?: any) {
		const current = planMenuState;
		if (!current) {
			return;
		}
		planMenuState = null;
		if (planMenuEl) {
			planMenuEl.hidden = true;
			planMenuEl.innerHTML = '';
		}
		current.trigger.setAttribute('aria-expanded', 'false');
		if (returnFocus && current.trigger.isConnected) {
			current.trigger.focus();
		}
	}

	window.addEventListener('resize', () => {
		if (planMenuState) {
			closePlanMenu(false);
		}
	});

	/**
	 * One tool call: a title, a utility summary and a preview of the output while closed; the whole
	 * command (highlighted) and the whole output when open. The preview lives in the summary so it
	 * stays visible while the card is folded; the copy menu is a sibling so it can never toggle it.
	 */
	function toolCard(step?: any) {
		// The host attaches `plan` only for a plan writer; the payload is the source of truth.
		const plan = step.plan && typeof step.plan.name === 'string' ? step.plan : null;
		if (plan) {
			return planCard(step, plan);
		}
		const parsed = toolArgs(step);
		const shell = SHELL_TOOL.test(step.name || '');
		const command = shellCommandOf(step);
		const failed = step.status === 'error' || /^Error:/.test(step.result || '');
		const state = step.result === undefined ? 'running' : failed ? 'error' : 'ok';
		const title = shell ? oneLine(shellDescriptionOf(step), 120) || humanToolName(step.name) : humanToolName(step.name);
		const summary = shell ? shellUtilities(command) || oneLine(command, 100) : argSummary(step, parsed);
		// A delegation card names the whole task, not just the one worker child it may link.
		const delegation = step.name === 'delegate' || step.name === 'resume';
		const delegationIds = delegation ? taskIdsOf(step) : [];
		const delegationHtml = delegation
			? '<span class="tool-delegation">' + delegationBadges(delegationIds, step.subagentId) + '</span>'
			: '';
		const openSubagent =
			!delegation && step.name === 'agent' && step.subagentId
				? '<button type="button" class="tool-open-subagent" data-subagent="' + esc(step.subagentId) + '" data-tip="Open the subagent session">Open session</button>'
				: '';
		const mode = toolCardMode();
		// `collapsed` is header-only: the preview is not built at all, not merely hidden.
		const preview = mode === 'collapsed' ? '' : previewOf(step);

		const card = document.createElement('div');
		card.className = 'tool-card';
		card.dataset.status = state;
		if (step.name) {
			card.dataset.tool = step.name;
		}
		if (step.id) {
			card.dataset.callId = step.id;
		}
		if (delegation && delegationIds.length) {
			card.dataset.taskIds = delegationIds.join(',');
		}
		if (delegation && step.subagentId) {
			card.dataset.subagent = step.subagentId;
		}

		const details = document.createElement('details');
		details.className = 'tool-details';
		// Set the state before listening: a programmatic open must not be read back as a click.
		// An explicit per-card toggle wins; otherwise the configured mode decides the first state.
		details.open = step._open === undefined ? mode === 'open' : step._open === true;

		const head = document.createElement('summary');
		head.className = 'tool-head';
		head.innerHTML =
			'<span class="tool-head-row">' +
			'<span class="tool-glyph"><span class="spin"></span><span class="tool-icon">' +
			toolIcon(step.name) +
			'</span><span class="tool-chev">' +
			CHEVRON_ICON +
			'</span></span>' +
			'<span class="tool-title">' +
			esc(title) +
			'</span>' +
			(summary ? '<span class="tool-summary">' + esc(summary) + '</span>' : '') +
			(openSubagent || delegationHtml) +
			'<span class="timer tool-time"></span></span>' +
			(preview ? '<span class="tool-preview"></span>' : '');
		if (preview) {
			// Output is text, never markup: a command may print anything.
			head.querySelector('.tool-preview').textContent = preview;
		}
		// A picture is not printed on the folded card: one chip names it, and opening the card shows it.
		const reveal = imageReveal(step, details);
		if (reveal) {
			head.appendChild(reveal);
		}

		const body = document.createElement('div');
		body.className = 'tool-body';
		if (command) {
			const pre = document.createElement('pre');
			pre.className = 'tool-command';
			pre.innerHTML = '<span class="tool-prompt">$ </span><code>' + highlightCode('bash', command) + '</code>';
			body.appendChild(pre);
		} else if (step.args) {
			// Clipped args do not parse; they are still the record, so show them as they came.
			const formatted = parsed && Object.keys(parsed).length ? JSON.stringify(parsed, null, 2) : step.args;
			const pre = document.createElement('pre');
			pre.className = 'tool-args';
			pre.textContent = formatted;
			if (pre.textContent) {
				body.appendChild(pre);
			}
		}
		if (step.result !== undefined) {
			const out = document.createElement('pre');
			out.className = 'tool-out';
			out.textContent = step.result || '(no output)';
			body.appendChild(out);
		}

		details.appendChild(head);
		details.appendChild(body);
		card.appendChild(details);

		const inputText = command || step.args || '';
		if (inputText || step.result) {
			const more = document.createElement('button');
			more.type = 'button';
			more.className = 'tool-more';
			more.setAttribute('aria-haspopup', 'menu');
			more.setAttribute('aria-expanded', 'false');
			more.setAttribute('aria-label', 'Tool actions');
			more.dataset.tip = 'Copy command or output';
			more.textContent = '…';

			const menu = document.createElement('div');
			menu.className = 'tool-menu';
			menu.setAttribute('role', 'menu');
			menu.hidden = true;
			if (inputText) {
				const copy = document.createElement('button');
				copy.type = 'button';
				copy.setAttribute('role', 'menuitem');
				copy.dataset.copy = 'input';
				copy.textContent = command ? 'Copy command' : 'Copy arguments';
				menu.appendChild(copy);
			}
			if (step.result) {
				const copy = document.createElement('button');
				copy.type = 'button';
				copy.setAttribute('role', 'menuitem');
				copy.dataset.copy = 'output';
				copy.textContent = 'Copy output';
				menu.appendChild(copy);
			}
			card.appendChild(more);
			card.appendChild(menu);
		}

		// The pictures are built the first time the body is shown, not while the card is folded: the
		// bytes are fetched only when someone asked to look, and folding the card puts them away.
		let imagesShown = false;
		const showImages = () => {
			if (imagesShown) {
				return;
			}
			imagesShown = true;
			const thumbs = imageThumbs(step.images);
			if (thumbs) {
				body.insertBefore(thumbs, body.firstChild);
			}
		};

		details.addEventListener('toggle', () => {
			step._open = details.open;
			if (details.open) {
				showImages();
			}
		});
		if (details.open) {
			showImages();
		}
		step._card = card;
		step._details = details;
		step._timer = head.querySelector('.tool-time');
		return card;
	}

	/**
	 * A fold is a card in the step flow, not a chat line: the stats stay readable while folded and
	 * the summary the fold produced is one click away. It borrows the tool card's shell so the theme,
	 * chevron and focus behave exactly like the calls around it.
	 */
	function compactionCard(step?: any) {
		const note = step.note || {};
		const folded = Math.max(0, Number(note.folded) || 0);
		const before = Math.max(0, Number(note.before) || 0);
		const after = Math.max(0, Number(note.after) || 0);
		const window = Math.max(0, Number(note.window) || 0);
		const covers = Math.max(0, Number(note.covers) || 0);
		const anchor = Math.max(covers, Number(note.anchor) || covers);
		const share = window > 0 ? Math.round((after / window) * 100) : 0;

		const card = document.createElement('div');
		card.className = 'tool-card compaction-card';
		card.dataset.status = 'ok';

		const details = document.createElement('details');
		details.className = 'tool-details';
		details.open = step._open === true;

		const head = document.createElement('summary');
		head.className = 'tool-head';
		head.innerHTML =
			'<span class="tool-head-row">' +
			'<span class="tool-glyph"><span class="tool-icon">' +
			COMPACTION_ICON +
			'</span><span class="tool-chev">' +
			CHEVRON_ICON +
			'</span></span>' +
			'<span class="tool-title">Conversation summarized</span>' +
			'<span class="tool-summary">' +
			esc(
				folded +
					' earlier message' +
					(folded === 1 ? '' : 's') +
					' · ' +
					formatTokens(before) +
					' → ' +
					formatTokens(after) +
					' tokens · ' +
					share +
					'% of the ' +
					formatTokens(window) +
					' window',
			) +
			'</span></span>';

		const body = document.createElement('div');
		body.className = 'tool-body compaction-body';

		let filled = false;
		const fill = () => {
			if (filled) {
				return;
			}
			filled = true;
			const stats = document.createElement('div');
			stats.className = 'compaction-stats';
			for (const [value, label] of [
				[String(folded), folded === 1 ? 'message folded' : 'messages folded'],
				[formatTokens(after), 'tokens now (was ' + formatTokens(before) + ')'],
				[share + '%', 'of the ' + formatTokens(window) + ' window'],
			]) {
				const item = document.createElement('span');
				item.className = 'compaction-stat';
				const strong = document.createElement('b');
				strong.textContent = value;
				item.append(strong, document.createTextNode(' ' + label));
				stats.appendChild(item);
			}
			const summary = document.createElement('div');
			summary.className = 'compaction-summary body md';
			summary.innerHTML = md(String(note.summary || ''));
			const keep = document.createElement('p');
			keep.className = 'compaction-keep';
			keep.textContent =
				'The chat itself is unchanged: the first ' +
				covers +
				' messages are represented by this summary; the latest ' +
				Math.max(0, anchor - covers) +
				' stayed in full.';
			body.append(stats, summary, keep);
		};

		details.addEventListener('toggle', () => {
			step._open = details.open;
			if (details.open) {
				fill();
			}
		});
		if (details.open) {
			fill();
		}
		details.append(head, body);
		card.appendChild(details);
		step._card = card;
		step._details = details;
		return card;
	}

	/** One element for one step; the single place a thought, a text block or a call is drawn. */
	function stepEl(step?: any, busy?: any) {
		if (step.kind === 'thought') {
			const fold = document.createElement('details');
			fold.className = 'thinking';
			fold.innerHTML =
				'<summary><span class="label">' +
				(busy ? 'Thinking…' : 'Thought') +
				'</span><span class="timer"></span><span class="thought-tokens"></span></summary><div class="think"></div>';
			fold.querySelector('.think').textContent = step.text || '';
			step._think = fold.querySelector('.think');
			step._summary = fold.querySelector('.label');
			step._timer = fold.querySelector('.timer');
			step._tokens = fold.querySelector('.thought-tokens');
			paintThoughtTokens(step, false);
			return fold;
		}
		if (step.kind === 'tool') {
			return toolCard(step);
		}
		if (step.kind === 'note') {
			return compactionCard(step);
		}
		// The markdown body is re-rendered on every text delta, so the duration sits beside it in a
		// wrapper rather than inside — otherwise the streaming repaint would wipe its own timer.
		const wrap = document.createElement('div');
		wrap.className = 'step-text';
		const body = document.createElement('div');
		body.className = 'body md';
		body.innerHTML = md(step.text || '');
		wrap.appendChild(body);
		if (step.ms !== undefined || step.at !== undefined) {
			const timer = document.createElement('span');
			timer.className = 'timer step-timer';
			wrap.appendChild(timer);
			step._timer = timer;
		}
		step._body = body;
		return wrap;
	}

	// The bytes-per-token fallback the kernel uses when no tokenizer is loaded; the host's count
	// replaces this estimate the moment the turn settles.
	const utf8 = new TextEncoder();
	function estimateThoughtTokens(text?: any) {
		return text ? Math.ceil(utf8.encode(text).length / 3.35) : 0;
	}

	/** A thought's size beside its duration: counted live, then taken from the host at turn-end. */
	function paintThoughtTokens(step?: any, live?: any) {
		if (!step._tokens) {
			return;
		}
		const tokens = step.tokens ?? (live ? estimateThoughtTokens(step.text || '') : undefined);
		step._tokens.textContent = tokens ? tokens.toLocaleString() + ' tokens' : '';
	}

	/**
	 * Writes a step's duration: the settled value the host reported, else — while the step is still
	 * running — how long it has been going, so a slow call shows a ticking number rather than a spinner.
	 */
	function paintTimer(step?: any, live?: any, now?: any) {
		if (!step._timer) {
			return;
		}
		const ms = step.ms ?? (live ? now - (step.startedAt ?? now) : undefined);
		step._timer.textContent = ms === undefined ? '' : formatDuration(ms);
	}

	/** Stops a step's clock at the local measurement; the host's number replaces it at `turn-end`. */
	function freeze(step?: any) {
		if (!step) {
			return;
		}
		if (step.ms === undefined && step.startedAt !== undefined) {
			step.ms = Math.max(0, Date.now() - step.startedAt);
		}
		// A thought that nothing is writing any more is a thought that is over: it reads in the past
		// tense from the moment the next step starts, not only once the whole turn ends.
		if (step.kind === 'thought' && step._summary) {
			step._summary.textContent = 'Thought';
		}
	}

	/**
	 * Writes the open buffers to the DOM. Called before a pointer moves on: `paint` runs on the next
	 * frame, and a step closed within the same frame as its last delta would otherwise keep the empty
	 * text it was created with — the whole thought lost because a tool call followed immediately.
	 */
	function flushOpen() {
		paint(true);
	}

	function appendStep(turn?: any, step?: any, busy?: any) {
		// A placeholder drawn before the first streamed step must not sit above the real content.
		turn._steps.querySelector('.no-reply')?.remove();
		turn._steps.appendChild(stepEl(step, busy));
		return step;
	}

	function renderSteps(turn?: any) {
		const view = currentView();
		turn._steps.innerHTML = '';
		if (view === 'raw') {
			const pre = document.createElement('pre');
			pre.className = 'trace-pre';
			pre.textContent = turnRaw(turn) || '(empty)';
			turn._steps.appendChild(pre);
			return;
		}
		let tools = 0;
		for (const step of turn.steps || []) {
			if (step.kind === 'tool') {
				tools += 1;
				if (view === 'token') {
					continue;
				}
			} else if (view === 'token' && step.kind !== 'text') {
				continue;
			}
			appendStep(turn, step, false);
		}
		if (view === 'token' && tools) {
			const line = document.createElement('p');
			line.className = 'muted';
			line.textContent = tools + (tools === 1 ? ' tool call' : ' tool calls');
			turn._steps.appendChild(line);
		}
		if (!turn._steps.children.length) {
			const empty = document.createElement('p');
			empty.className = 'muted no-reply';
			empty.textContent = '(no reply text)';
			turn._steps.appendChild(empty);
		}
		// A turn built from the transcript carries the durations the host measured.
		const now = Date.now();
		for (const step of turn.steps || []) {
			paintTimer(step, false, now);
		}
	}

	/** The live footer's label: elapsed time even before the first token or tool call. */
	function workingLabel(turn?: any) {
		const seconds = turn.startedAt ? Math.max(0, Math.round((Date.now() - turn.startedAt) / 1000)) : 0;
		return seconds >= 1 ? 'Working… · ' + seconds + 's' : 'Working…';
	}

	/** The turn's dated footer: how long it worked, how many tools it used, what it offers. */
	function renderFoot(turn?: any) {
		const foot = turn._foot;
		if (!foot) {
			return;
		}
		foot.innerHTML = '';
		if (turn.command) {
			return;
		}
		const busy = Boolean(live && live.turn === turn);
		const meta = document.createElement('span');
		meta.className = 'foot-meta';
		if (busy) {
			meta.textContent = workingLabel(turn);
		} else {
			const tools = turnTools(turn);
			const seconds = turn.startedAt && turn.endedAt ? Math.max(0, Math.round((turn.endedAt - turn.startedAt) / 1000)) : 0;
			meta.textContent = [
				turn.stopped ? 'Stopped' : seconds >= 1 ? 'Worked for ' + seconds + 's' : 'Worked',
				tools ? tools + (tools === 1 ? ' tool' : ' tools') : '',
			]
				.filter(Boolean)
				.join(' · ');
		}
		foot.appendChild(meta);
		// The reply's completion time; a running turn has no endedAt yet and keeps only Working…
		if (!busy) {
			const replied = messageTimeEl(turn.endedAt || turn.startedAt, 'Replied at');
			if (replied) {
				foot.appendChild(replied);
			}
		}
		// More than one variant of the reply: upstream's `‹ n/m ›`, on the turn the variants belong to.
		if (Array.isArray(turn.swipes) && turn.swipes.length > 1) {
			const shown = Math.min(Math.max(turn.swipeId || 0, 0), turn.swipes.length - 1);
			const nav = document.createElement('span');
			nav.className = 'swipes';
			const step = (label?: any, delta?: any, tip?: any, disabled?: any) => {
				const control = document.createElement('button');
				control.type = 'button';
				control.className = 'swipe-step';
				control.textContent = label;
				control.disabled = disabled;
				control.dataset.tip = tip;
				control.addEventListener('click', () => post({ type: 'setSwipe', turn: turn.index, index: shown + delta }));
				return control;
			};
			const count = document.createElement('span');
			count.className = 'swipe-count';
			count.textContent = shown + 1 + '/' + turn.swipes.length;
			count.dataset.tip = 'This reply has ' + turn.swipes.length + ' versions. Generate another with the ▾ menu or /swipe.';
			nav.append(
				step('‹', -1, 'Previous version', shown === 0),
				count,
				step('›', 1, 'Next version', shown === turn.swipes.length - 1),
			);
			foot.appendChild(nav);
		}
		const actions: any[] = [
			{ key: 'copy', icon: 'copy', tip: 'Copy reply', run: (button?: any) => copyAction(button, turnAnswer(turn) || turnRaw(turn)) },
			{
				key: 'fork',
				icon: 'fork',
				tip: busy
					? 'Wait for this turn to finish before forking from it'
					: 'Fork chat from here — this turn and everything before it, as a new chat',
				disabled: busy,
				run: () => post({ type: 'fork', turn: turn.index }),
			},
			{
				key: 'again',
				icon: 'again',
				tip: 'Regenerate — run the last prompt again',
				run: () => post({ type: 'regenerate', turn: turn.index }),
			},
		];
		if (processActionVisible(turn, busy)) {
			const hidden = processHidden(turn);
			actions.unshift({
				key: 'process',
				label: hidden ? 'Show process' : 'Hide process',
				tip: hidden ? 'Show this turn’s thinking and tool calls' : 'Hide this turn’s thinking and tool calls',
				run: () => toggleProcess(turn),
			});
		}
		foot.appendChild(actionRow(actions));
		applyProcessState(turn);
	}

	/** The reply column: the step list and the dated footer, shared by a bubble and a notice card. */
	function replyEl(turn?: any, root?: any) {
		const reply = document.createElement('div');
		reply.className = 'msg assistant';
		const steps = document.createElement('div');
		steps.className = 'steps';
		reply.appendChild(steps);
		const foot = document.createElement('div');
		foot.className = 'foot';
		reply.appendChild(foot);
		root.appendChild(reply);
		turn._steps = steps;
		turn._foot = foot;
		turn._anchor = processAnchorEl(turn);
		turn._anchor.hidden = true;
		return reply;
	}

	/** Builds the turn's frame: the prompt bubble, the step column and the footer. */
	function turnEl(turn?: any, container: any = messagesEl, readOnly: any = false) {
		const root = document.createElement('div');
		root.className = 'turn';
		turn._root = root;
		(root as any)._turn = turn;

		if (turn && (turn.notice || (turn.origin === 'runtime' && turnHasPrompt(turn)))) {
			// A runtime notice is a card, not something the user said: it folds to a head so the reply
			// below it is what the reader sees. Its text still lives in the transcript for the model.
			root.appendChild(noticeEl(turn));
			replyEl(turn, root);
			container.appendChild(root);
			return root;
		}

		const prompt = document.createElement('div');
		prompt.className = turn && turn.synthetic ? 'msg user synthetic' : 'msg user';
		// The text alone is wrapped: reference chips and image thumbnails stay visible when it folds.
		prompt.innerHTML =
			'<div class="bubble"><div class="prompt-body">' + renderPromptHtml(turn.prompt, promptSpansOf(turn)) + '</div></div>';
		turn._bubble = prompt.querySelector('.bubble');
		const promptThumbs = imageThumbs(turn.promptAttachments);
		if (promptThumbs) {
			turn._bubble.appendChild(promptThumbs);
		}
		renderPromptAttachments(turn);
		const actions = [];
		const long = !turn.command && promptIsLong(turn);
		if (!turn.command) {
			actions.push({ key: 'copy', icon: 'copy', tip: 'Copy message', run: (button?: any) => copyAction(button, turn.prompt) });
			if (!readOnly && turnHasPrompt(turn)) {
				actions.push({ key: 'edit', icon: 'pencil', tip: 'Edit this prompt and run it again', run: () => beginEdit(turn) });
				actions.push({
					key: 'delete',
					icon: 'trash',
					tip: 'Delete this message and every later turn',
					run: () => startDeleteMode(turn),
				});
			}
			if (long) {
				actions.push({ key: 'expand', label: 'Show more', tip: 'Show the full prompt', run: (button?: any) => togglePrompt(turn, button) });
			}
		}
		const row = actionRow(actions);
		const sent = messageTimeEl(turn.startedAt, 'Sent at');
		if (sent) {
			row.prepend(sent);
		}
		if (row.children.length) {
			prompt.appendChild(row);
			if (long) {
				applyPromptState(turn, row.querySelector('.act[data-act="expand"]'));
			}
		}
		if (turnHasPrompt(turn)) {
			// A continuation and an impersonation have no prompt of their own — the host sends them with
			// no text, and an empty bubble is not a message. A quiet turn does carry the prompt it was
			// asked, in a bubble that is removed once the reply becomes a quiet card. An image-only
			// prompt, or one that is only references, is a message even though its text is empty.
			root.appendChild(prompt);
		}

		replyEl(turn, root);
		container.appendChild(root);
		return root;
	}

	/** Closes an open prompt editor, putting the bubble it replaced back. */
	function closeEdit() {
		const restore = editing;
		editing = null;
		if (restore) {
			restore();
		}
	}

	/**
	 * Turns a prompt bubble into an editor. The edit replaces this turn and everything after it, so
	 * the footer count says that before anything is sent; the host asks separately about files.
	 */
	function beginEdit(turn?: any) {
		if (deleteMode || running || (state && state.suspended) || turn.command || turn.notice || !turnHasPrompt(turn) || !window.__comonadComposer) {
			return;
		}
		closeEdit();
		const bubble = turn._bubble;
		const message = turn._root && turn._root.querySelector('.msg.user');
		if (!bubble || !message) {
			return;
		}
		const actions = message.querySelector('.msg-actions');
		const original = bubble.innerHTML;
		bubble.classList.add('editing');
		if (actions) {
			actions.hidden = true;
		}
		bubble.innerHTML = '';

		const area = document.createElement('div');
		area.className = 'edit-input composer-input';
		area.setAttribute('aria-label', 'Edit prompt');
		bubble.appendChild(area);
		// The edit box is a composer too: its pills open their picks the same way.
		area.addEventListener('click', composerPillClick);

		// The editor is the composer again, in the bubble: the same module as a second instance. The
		// stored spans put every pick back where the composer wrote it; a message stored before pills
		// existed has reference attachments but no spans, and its chips stay a read-only row.
		const stored = referencesOfAttachments(turn.promptAttachments);
		const spans = promptSpansOf(turn);
		const legacy = !spans.length && (stored.references.length > 0 || stored.locked);
		const editComposer = window.__comonadComposer.create(
			area,
			{
				onChange() {},
				onQuery() {},
				onSend() {
					sendEdit();
				},
				onKeyDown(event?: any) {
					if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) {
						return false;
					}
					// The document's Escape stops a running turn; this one only closes the editor.
					event.preventDefault();
					event.stopPropagation();
					cancelEdit();
					return true;
				},
				onPasteText() {
					return false;
				},
				onPasteFiles() {},
			},
			{ text: '', spans: [] },
		);
		// `setDocument` leaves the caret at the end, ready to keep typing where the prompt stopped.
		editComposer.setDocument(turn.prompt || '', spans);

		let restored = false;
		const restore = () => {
			if (!restored) {
				restored = true;
				editComposer.destroy();
			}
			bubble.classList.remove('editing');
			bubble.innerHTML = original;
			if (actions) {
				actions.hidden = false;
			}
		};
		editing = restore;

		function cancelEdit() {
			editing = null;
			restore();
			composer.focus();
		}

		function sendEdit() {
			const text = editComposer.getText();
			// A message may be pills only: the picks are what it carries.
			if (!text && !legacy && !editComposer.getSpans().length) {
				editComposer.focus();
				return;
			}
			const restoreFiles = Boolean(restoreBox && restoreBox.checked);
			// A list the editor could not rebuild is left to the host, which keeps the turn's parts.
			const references = legacy ? undefined : editComposer.getReferences();
			const referenceSpans = legacy ? undefined : editComposer.getSpans();
			editing = null;
			restore();
			post({ type: 'editPrompt', turn: turn.index, text, restoreFiles, references, referenceSpans });
			composer.focus();
		}

		if (legacy) {
			const refsRow = document.createElement('div');
			refsRow.className = 'refs edit-refs';
			for (const entry of stored.references.map((reference?: any) => composerRefEntry(reference)).filter(Boolean)) {
				const chip = document.createElement('span');
				chip.className = 'ref locked';
				chip.textContent = referenceGlyph(entry.reference) + entry.notation;
				chip.title = entry.reference.path + ' — kept as stored';
				refsRow.appendChild(chip);
			}
			if (refsRow.children.length) {
				bubble.appendChild(refsRow);
			}
		}

		const bar = document.createElement('div');
		bar.className = 'edit-bar';
		const later = turns.filter((item?: any) => item.index > turn.index).length;
		const hint = document.createElement('span');
		hint.className = 'edit-hint';
		hint.textContent =
			(later
				? 'Sending discards this reply and ' + later + ' later turn' + (later === 1 ? '' : 's') + '.'
				: 'Sending replaces this reply.') + (legacy ? ' Older references are kept as they are.' : '');
		bar.appendChild(hint);

		let restoreBox: any = null;
		if (turn.files) {
			const label = document.createElement('label');
			label.className = 'edit-restore';
			label.dataset.tip = 'Files the agent wrote since this prompt go back to their earlier content. Shell changes are not tracked.';
			restoreBox = document.createElement('input');
			restoreBox.type = 'checkbox';
			label.append(restoreBox, document.createTextNode(' Restore files too'));
			bar.appendChild(label);
		}

		const cancel = document.createElement('button');
		cancel.type = 'button';
		cancel.className = 'ghost edit-btn';
		cancel.textContent = 'Cancel';
		cancel.addEventListener('click', cancelEdit);
		const send = document.createElement('button');
		send.type = 'button';
		send.className = 'primary edit-btn';
		send.textContent = 'Send';
		send.addEventListener('click', sendEdit);
		bar.append(cancel, send);
		bubble.appendChild(bar);

		editComposer.focus();
	}

	/** Only the last turn may be regenerated, and never while a turn is running or without a prompt. */
	function refreshActions() {
		const last = turns.length ? turns[turns.length - 1] : null;
		for (const button of messagesEl.querySelectorAll('.foot .act[data-act="again"]')) {
			button.hidden = !last || button.closest('.turn') !== last._root || running;
		}
		const suspended = Boolean(state && state.suspended);
		const blocked = running || suspended || taskWorkInFlight();
		for (const button of messagesEl.querySelectorAll('.msg.user .act[data-act="edit"], .msg.user .act[data-act="delete"]')) {
			const turn = button.closest('.turn')?._turn;
			// An image-only or reference-only prompt has no text but is still a prompt to run again.
			button.hidden = blocked || !turn || Boolean(turn.command) || !turnHasPrompt(turn);
		}
	}

	function totalTurnsNow() {
		return Number(pageInfo.totalTurns) || (turns.length ? turns[0].index + turns.length : 0);
	}

	/** The transcript length the loaded page ends at, so a delete selection can notice a changed chat. */
	function endNow() {
		return turns.length ? turns[turns.length - 1].at : undefined;
	}

	/** Task work the transcript must not be cut under; the host checks the same thing again. */
	function taskWorkInFlight() {
		const counts = state && state.taskBoard && state.taskBoard.counts;
		if (!counts) {
			return false;
		}
		return (counts.queued || 0) + (counts.running || 0) + (counts.verifying || 0) > 0;
	}

	/**
	 * Enters SillyTavern's delete mode: every turn becomes a target, and the chosen turn plus every
	 * later one are tinted until the user confirms in the host's modal.
	 */
	function startDeleteMode(turn?: any) {
		if (deleteMode) {
			if (turn) {
				selectDeleteTurn(turn);
			}
			return;
		}
		if (running || submitting) {
			addNotice('A turn is still running in this chat — wait for it to finish or stop it before deleting messages.');
			return;
		}
		if (state && state.suspended) {
			addNotice('This chat has a suspended tool call. Resume or stop it before deleting messages.');
			return;
		}
		if (!state || !state.sessionId) {
			addNotice('There is no chat to edit yet.');
			return;
		}
		if (taskWorkInFlight()) {
			addNotice('This chat has tasks in flight. Stop them in the Task Graph before deleting messages.');
			return;
		}
		if (!turns.length) {
			addNotice('This chat has no messages to delete.');
			return;
		}
		closeEdit();
		closeMention();
		closeMenus();
		closeToolMenus();
		closePlanMenu(false);
		closeSubagentView();
		closeTaskGraphView();
		deleteMode = {
			sessionId: state.sessionId,
			from: null,
			at: undefined,
			prompt: undefined,
			totalTurns: totalTurnsNow(),
			end: endNow(),
			busy: false,
		};
		messagesEl.classList.add('selecting');
		editor.classList.add('deleting');
		editor.inert = true;
		deleteBar.hidden = false;
		applyDeleteSelection();
		if (turn) {
			selectDeleteTurn(turn);
		}
		updateDeleteBar();
		deleteCancel.focus();
		requestAnimationFrame(() => {
			if (pinned) {
				scroll(true);
			}
		});
	}

	function selectDeleteTurn(turn?: any) {
		if (!deleteMode || deleteMode.busy || !turn) {
			return;
		}
		deleteMode.from = turn.index;
		deleteMode.at = turn.at;
		deleteMode.prompt = turn.prompt;
		applyDeleteSelection();
		updateDeleteBar();
	}

	/** Gives every turn its checkbox in the gutter and tints the selected suffix. */
	function applyDeleteSelection() {
		if (!deleteMode) {
			return;
		}
		for (const turn of turns) {
			const root = turn._root;
			if (!root) {
				continue;
			}
			let pick: any = null;
			for (const child of root.children) {
				if (child.classList && child.classList.contains('turn-pick')) {
					pick = child;
					break;
				}
			}
			if (!pick) {
				pick = document.createElement('button');
				pick.type = 'button';
				pick.className = 'turn-pick';
				pick.setAttribute('role', 'checkbox');
				pick.setAttribute('aria-label', 'Select this message and every later one');
				pick.dataset.tip = 'Select this message and every later one';
				root.insertBefore(pick, root.firstChild);
			}
			const selected = deleteMode.from !== null && turn.index >= deleteMode.from;
			pick.setAttribute('aria-checked', selected ? 'true' : 'false');
			root.classList.toggle('selected', selected);
		}
	}

	function updateDeleteBar() {
		if (!deleteMode) {
			return;
		}
		const count = deleteMode.from === null ? 0 : Math.max(0, totalTurnsNow() - deleteMode.from);
		deleteHint.textContent =
			deleteMode.from === null
				? 'Choose the first message to delete — it and every later turn will be removed.'
				: 'The selected turn and every later turn will be deleted.';
		deleteCount.textContent = count ? count + (count === 1 ? ' turn' : ' turns') : '';
		deleteConfirm.disabled = !count || deleteMode.busy;
		deleteConfirm.textContent = deleteMode.busy ? 'Waiting…' : 'Delete…';
	}

	/** Leaves the mode and restores the composer. Idempotent: a repaint may call it twice. */
	function exitDeleteMode() {
		const was = Boolean(deleteMode);
		deleteMode = null;
		messagesEl.classList.remove('selecting');
		editor.classList.remove('deleting');
		editor.inert = false;
		deleteBar.hidden = true;
		deleteHint.textContent = '';
		deleteCount.textContent = '';
		deleteConfirm.disabled = true;
		deleteConfirm.textContent = 'Delete…';
		for (const pick of messagesEl.querySelectorAll('.turn-pick')) {
			pick.remove();
		}
		for (const root of messagesEl.querySelectorAll('.turn')) {
			root.classList.remove('selected');
		}
		if (was && window.__comonadComposer) {
			composer.focus();
		}
	}

	function requestDelete() {
		if (!deleteMode || deleteMode.from === null || deleteMode.busy) {
			return;
		}
		deleteMode.busy = true;
		updateDeleteBar();
		post({ type: 'deleteMessages', sessionId: deleteMode.sessionId, turn: deleteMode.from });
	}

	function welcomeHtml() {
		const workspace = (state && state.workspace) || '';
		const setup =
			state && state.modelReady === false
				? '<div class="welcome-setup"><p>' +
					esc(state.setupHint || 'Add a provider to start chatting.') +
					'</p><button type="button" class="primary" data-setup="provider">Add provider</button></div>'
				: '';
		return (
			'<div class="welcome-head"><span class="welcome-mark" aria-hidden="true">◉</span><h2>Comonad</h2></div>' +
			'<div class="welcome-workspace"><span class="welcome-label">Workspace</span><code>' +
			esc(workspace || 'no folder open') +
			'</code></div>' +
			setup +
			'<div class="welcome-keys"><span><code>/</code> for commands</span><span><code>@</code> to reference context</span><span><code>$</code> for skills</span></div>'
		);
	}

	function welcome() {
		return add('welcome', welcomeHtml());
	}

	function refreshWelcome() {
		const card = messagesEl.querySelector('.msg.welcome');
		if (card) {
			card.innerHTML = welcomeHtml();
		}
	}

	/** Draws a whole transcript: the one path used by a reload, a chat switch and a display change. */
	function summaryTitle(summary?: any) {
		const messages = Number(summary && summary.covers) || 0;
		const covered = Number(summary && summary.coveredTurns) || 0;
		const scope = messages ? messages + ' message' + (messages === 1 ? '' : 's') : 'earlier history';
		return 'Conversation summary · ' + scope + (covered ? ' · ' + covered + ' turn' + (covered === 1 ? '' : 's') : '');
	}

	function summaryCard(summary?: any) {
		const card = document.createElement('section');
		card.className = 'summary-card';
		const head = document.createElement('div');
		head.className = 'summary-head';
		const title = document.createElement('span');
		title.className = 'summary-title';
		title.textContent = summaryTitle(summary);
		const actions = document.createElement('span');
		actions.className = 'summary-actions';
		const rebuild = document.createElement('button');
		rebuild.type = 'button';
		rebuild.className = 'summary-btn';
		rebuild.textContent = 'Rebuild';
		rebuild.title = 'Rebuild this summary from the full conversation';
		rebuild.addEventListener('click', () => {
			if (deleteMode) {
				return;
			}
			rebuild.disabled = true;
			post({ type: 'rebuildSummary', sessionId: state && state.sessionId });
		});
		actions.appendChild(rebuild);
		head.append(title, actions);
		const body = document.createElement('div');
		body.className = 'summary-body';
		body.innerHTML = md(String(summary && summary.text ? summary.text : ''));
		card.append(head, body);
		return card;
	}

	function summaryDetails() {
		const details = document.createElement('details');
		details.className = 'summary-originals';
		const head = document.createElement('summary');
		head.textContent = 'Show original messages';
		details.appendChild(head);
		return details;
	}

	/** Move loaded turns in and out of the summary details as coverage changes. */
	function updateSummaryDetails(summary?: any) {
		const details = messagesEl.querySelector('.summary-originals');
		if (!details) {
			return;
		}
		const covers = summary ? Number(summary.covers) || 0 : 0;
		for (const turn of turns) {
			if (!turn._root) {
				continue;
			}
			// A turn with no host boundary yet is the live one: a summary cannot cover it.
			if (summary && Number.isFinite(turn.at) && turn.at <= covers) {
				if (turn._root.parentElement !== details) {
					details.appendChild(turn._root);
				}
			} else if (turn._root.parentElement === details) {
				const firstUncovered = turns.find((other?: any) => other !== turn && other._root && other._root.parentElement === messagesEl);
				messagesEl.insertBefore(turn._root, firstUncovered ? firstUncovered._root : null);
			}
		}
		const count = details.querySelectorAll('.turn').length;
		details.querySelector('summary').textContent = 'Show original messages' + (count ? ' (' + count + ')' : '');
		// A quiet card anchored inside the coverage is folded with the turns around it, and comes back
		// out when the coverage shrinks. A redraw draws the cards after this, so only a set already on
		// screen has to move here.
		if (messagesEl.querySelector('.msg.quiet-reply')) {
			renderQuietReplies(state && state.sessionId);
		}
	}

	function renderLoadOlder() {
		const old = messagesEl.querySelector('.load-older');
		if (old) {
			old.remove();
		}
		if (!pageInfo.hasMore || pageInfo.firstTurnIndex === undefined) {
			return;
		}
		const box = document.createElement('div');
		box.className = 'load-older';
		const button = document.createElement('button');
		button.type = 'button';
		button.textContent = 'Load older messages';
		button.addEventListener('click', () => {
			button.disabled = true;
			post({ type: 'loadOlder', before: pageInfo.firstTurnIndex, sessionId: state && state.sessionId });
		});
		box.appendChild(button);
		const details = messagesEl.querySelector('.summary-originals');
		const anchor = details ? details.nextSibling : messagesEl.firstChild;
		messagesEl.insertBefore(box, anchor);
	}

	function updateSummary(summary?: any) {
		summaryInfo = summary || null;
		const card = messagesEl.querySelector('.summary-card');
		const details = messagesEl.querySelector('.summary-originals');
		if (!summaryInfo) {
			if (details) {
				for (const turn of turns) {
					if (turn._root && turn._root.parentElement === details) {
						messagesEl.insertBefore(turn._root, details);
					}
				}
			}
			if (card) {
				card.remove();
			}
			if (details) {
				details.remove();
			}
			renderLoadOlder();
			// The details took every card folded into it with them: draw them again among the turns.
			renderQuietReplies(state && state.sessionId);
			return;
		}
		if (!card) {
			const next = messagesEl.firstChild;
			messagesEl.insertBefore(summaryCard(summaryInfo), next);
			messagesEl.insertBefore(summaryDetails(), next);
		} else {
			card.querySelector('.summary-title').textContent = summaryTitle(summaryInfo);
			card.querySelector('.summary-body').innerHTML = md(String(summaryInfo.text || ''));
		}
		if (!messagesEl.querySelector('.summary-originals')) {
			messagesEl.insertBefore(summaryDetails(), card.nextSibling);
		}
		updateSummaryDetails(summaryInfo);
		renderLoadOlder();
	}

	function prependTurns(message?: any) {
		const list = message.turns || [];
		if (!list.length) {
			return;
		}
		const oldHeight = messagesEl.scrollHeight;
		const oldTop = messagesEl.scrollTop;
		const fragment = document.createDocumentFragment();
		for (const turn of list) {
			turnEl(turn, fragment);
			renderSteps(turn);
			renderFoot(turn);
		}
		const anchor = Array.from(messagesEl.children).find((child?: any) => child.classList.contains('turn')) || null;
		messagesEl.insertBefore(fragment, anchor);
		turns = [...list, ...turns];
		summaryInfo = message.summary || summaryInfo;
		pageInfo = {
			firstTurnIndex: message.firstTurnIndex,
			totalTurns: message.totalTurns,
			hasMore: message.hasMore === true,
		};
		if (summaryInfo) {
			updateSummary(summaryInfo);
		}
		if (deleteMode) {
			applyDeleteSelection();
			updateDeleteBar();
		}
		renderLoadOlder();
		// The older turns landed before the first `.turn`; a card anchored inside the range just
		// loaded has to move down with its boundary instead of staying at the top of the page.
		renderQuietReplies(state && state.sessionId);
		for (const messageEl of messagesEl.querySelectorAll('.msg')) {
			messageEl.classList.add('no-anim');
		}
		syncDelegations();
		if (pinned) {
			scroll(true);
		} else {
			messagesEl.scrollTop = oldTop + (messagesEl.scrollHeight - oldHeight);
		}
	}

	let renderedSession: any = null;
	let renderedView = '';
	let renderedCard = '';

	function reusableTurns(sessionId?: any, list?: any) {
		if (sessionId !== renderedSession || currentView() !== renderedView || toolCardMode() !== renderedCard) {
			return false;
		}
		const nodes = [...messagesEl.querySelectorAll(':scope > .turn')];
		if (!nodes.length || nodes.length > list.length) {
			return false;
		}
		for (let i = 0; i < nodes.length; i++) {
			const prev = nodes[i]._turn;
			const next = list[i];
			if (!prev || !next || prev.index !== next.index || prev.prompt !== next.prompt || prev.at !== next.at) {
				return false;
			}
		}
		return true;
	}

	function renderTurns(list?: any, sessionId?: any, summary?: any, page?: any, runningHere?: any) {
		closePlanMenu(false);
		turns = list || [];
		summaryInfo = summary || null;
		pageInfo = page || {
			firstTurnIndex: turns[0] ? turns[0].index : undefined,
			totalTurns: turns.length,
			hasMore: Boolean(turns[0] && turns[0].index > 0),
		};
		// A repaint of the same transcript keeps the selection; a moved chat or a changed transcript
		// drops it. This is what makes a hidden panel's resync and a display change harmless.
		const keepDelete =
			Boolean(deleteMode) &&
			deleteMode.sessionId === sessionId &&
			totalTurnsNow() === deleteMode.totalTurns &&
			endNow() === deleteMode.end &&
			(deleteMode.from === null ||
				turns.some(
					(turn?: any) => turn.index === deleteMode.from && turn.at === deleteMode.at && turn.prompt === deleteMode.prompt,
				));
		if (deleteMode && !keepDelete) {
			exitDeleteMode();
		}
		live = null;
		// The editor's own DOM is about to be thrown away: destroy the instance before the redraw.
		closeEdit();
		const reuse = !runningHere && reusableTurns(sessionId, turns);
		if (reuse) {
			const nodes = [...messagesEl.querySelectorAll(':scope > .turn')];
			for (let i = nodes.length; i < turns.length; i++) {
				turnEl(turns[i]);
				renderSteps(turns[i]);
				renderFoot(turns[i]);
			}
			refreshActions();
		} else {
			toolCards.clear();
			messagesEl.innerHTML = '';
			if (summaryInfo) {
				messagesEl.appendChild(summaryCard(summaryInfo));
				messagesEl.appendChild(summaryDetails());
			}
			if (!turns.length) {
				if (!summaryInfo) {
					welcome();
				}
			} else {
				for (const turn of turns) {
					turnEl(turn);
					renderSteps(turn);
					renderFoot(turn);
				}
				refreshActions();
			}
		}
		renderedSession = sessionId;
		renderedView = currentView();
		renderedCard = toolCardMode();
		if (summaryInfo) {
			updateSummaryDetails(summaryInfo);
		}
		if (deleteMode && keepDelete) {
			applyDeleteSelection();
			updateDeleteBar();
		}
		renderLoadOlder();
		// Quiet replies are nowhere else: the redraw that just emptied the transcript puts them back.
		renderQuietReplies(sessionId);
		// The whole transcript is drawn at once on open and on a chat switch: the rise animation
		// belongs to a message arriving during a turn, not to a replay of what was already there.
		for (const message of messagesEl.querySelectorAll('.msg')) {
			message.classList.add('no-anim');
		}
		syncDelegations();
		pinned = true;
		scroll(true);
		// A reload or a resync while a turn runs: the transcript the host persisted ends at the last
		// settled step, and the rest of the stream continues in this same turn. Whether this page is
		// the running turn's chat is decided by the host on the message itself, beside the transcript:
		// a stale snapshot, or a turn that ended while this guest was hidden, must never re-arm one.
		const lastTurn = turns[turns.length - 1];
		// Only the turn the host marks live may receive the stream after a redraw. Binding to a
		// settled previous turn is what made a prompt sent during pre-flight compaction disappear.
		if (runningHere && lastTurn && lastTurn.live) {
			resumeLive(lastTurn);
			tick();
		}
	}

	/** Registers a drawn turn's tool calls by id, so a result settles the card the redraw built. */
	function mapToolCards(turn?: any) {
		for (const step of (turn && turn.steps) || []) {
			if (step.kind === 'tool' && step.id) {
				toolCards.set(step.id, step);
			}
		}
	}

	/**
	 * Re-attaches the live stream to a turn drawn from the persisted transcript. The steps already
	 * on screen are the host's record of this turn; a thought or text block still being written
	 * continues in place, and every tool call is registered so its result settles its own card.
	 */
	function resumeLive(turn?: any) {
		if (!turn) {
			return;
		}
		live = { turn, thought: null, text: null, think: '', pending: false };
		mapToolCards(turn);
		const steps = turn.steps || [];
		const last = steps[steps.length - 1];
		if (last && last.kind === 'thought' && last._think) {
			live.thought = last;
			live.think = last.text || '';
			if (last._summary) {
				last._summary.textContent = 'Thinking…';
			}
		} else if (last && last.kind === 'text' && last._body) {
			live.text = last;
		}
		renderFoot(turn);
		refreshActions();
		tick();
	}

	/* ------------------------------------------------------------- subagent overlay */

	/**
	 * Only the topmost open dialog stays interactive. The subagent overlay sits above the Task
	 * Graph, so closing a child view returns to the map instead of unlocking the whole chat.
	 */
	function syncInert() {
		closePlanMenu(false);
		const active = subagentView ? 'subagent-view' : taskGraphShown ? 'task-graph-view' : null;
		for (const node of document.body.children) {
			node.inert = active !== null && node.id !== active;
		}
	}

	/**
	 * The open overlay's task chip and one chip per child session. A finished worker is only one
	 * step of a delegation: the verifier chips keep the whole batch visible without leaving it.
	 */
	function renderSubagentChildren(message?: any) {
		const box = $('subagent-children');
		if (!box) {
			return;
		}
		const task = message && message.task;
		const children = message && Array.isArray(message.children) ? message.children : [];
		if (!subagentView || !message || message.id !== subagentView.id || !task || !children.length) {
			box.hidden = true;
			box.innerHTML = '';
			return;
		}
		const taskChip =
			'<span class="task ' +
			esc(task.status) +
			'" data-tip="' +
			esc(taskTip(task)) +
			'">' +
			taskGlyph(task.status) +
			' ' +
			esc(task.id) +
			' · ' +
			esc(taskStateLabel(task)) +
			'</span>';
		const chips = children
			.map((child?: any) => {
				const label = (child.done ? '✔ ' : '◐ ') + child.role;
				return child.id === message.id
					? '<span class="subagent-child active" aria-current="true">' + esc(label) + '</span>'
					: '<button type="button" class="tool-open-subagent subagent-child" data-subagent="' +
							esc(child.id) +
							'" data-tip="Open the ' +
							esc(child.role) +
							' session">' +
							esc(label) +
							'</button>';
			})
			.join('');
		box.innerHTML = taskChip + chips;
		box.hidden = false;
	}

	/** A subagent's conversation, read-only: the parent chat keeps its place underneath. */
	function renderSubagentTurns(message?: any) {
		if (!message || !message.id) {
			return;
		}
		if (subagentWanted !== message.id && (!subagentView || subagentView.id !== message.id)) {
			return;
		}
		if (subagentView && subagentView.id !== message.id) {
			subagentOpen.clear();
		}
		subagentView = message;
		subagentWanted = message.id;
		const view = $('subagent-view');
		if (!view) {
			return;
		}
		const wasHidden = view.hidden;
		view.hidden = false;
		syncInert();
		if (wasHidden) {
			$('subagent-close')?.focus();
		}
		$('subagent-title').textContent = message.title || 'Subagent session';
		const task = message.task;
		$('subagent-status').textContent =
			task && task.status === 'interrupted' ? 'stopped' : message.done ? 'finished' : 'working…';
		const stop = $('subagent-stop');
		if (stop) {
			stop.hidden = !taskLive(task);
			stop.disabled = false;
			stop.textContent = 'Stop';
			stop.dataset.task = taskLive(task) && task ? task.id : '';
		}
		renderSubagentChildren(message);
		const root = $('subagent-messages');
		const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 24;
		const keepScroll = root.scrollTop;
		root.innerHTML = '';
		for (const turn of message.turns || []) {
			for (const step of turn.steps || []) {
				if (step.kind === 'tool' && step.id && subagentOpen.has(step.id)) {
					step._open = subagentOpen.get(step.id);
				}
			}
			turnEl(turn, root, true);
			subagentRendering = true;
			try {
				renderSteps(turn);
			} finally {
				subagentRendering = false;
			}
			const foot = turn._foot;
			if (!foot) {
				continue;
			}
			const meta = document.createElement('span');
			meta.className = 'foot-meta';
			const tools = turnTools(turn);
			const seconds = turn.startedAt && turn.endedAt ? Math.max(0, Math.round((turn.endedAt - turn.startedAt) / 1000)) : 0;
			meta.textContent = message.done
				? [seconds >= 1 ? 'Worked for ' + seconds + 's' : 'Worked', tools ? tools + (tools === 1 ? ' tool' : ' tools') : ''].filter(Boolean).join(' · ')
				: 'Working…';
			foot.appendChild(meta);
			if (message.done) {
				const replied = messageTimeEl(turn.endedAt || turn.startedAt, 'Replied at');
				if (replied) {
					foot.appendChild(replied);
				}
			}
		}
		for (const node of root.querySelectorAll('.msg')) {
			node.classList.add('no-anim');
		}
		root.scrollTop = atBottom ? root.scrollHeight : keepScroll;
	}

	/** A card already on screen (a repaint cleared the live step map) still gets its link. */
	function attachSubagentLink(callId?: any, id?: any) {
		if (!callId || !id) {
			return;
		}
		const card = [...document.querySelectorAll('#messages .tool-card')].find((item?: any) => item.dataset.callId === callId);
		const head = card && card.querySelector('.tool-head-row');
		// A delegation card owns its links (worker + verifier); never add a second, stale one.
		if (!head || card.dataset.taskIds || card.querySelector('.tool-delegation') || head.querySelector('.tool-open-subagent')) {
			return;
		}
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'tool-open-subagent';
		button.dataset.subagent = id;
		button.dataset.tip = 'Open the subagent session';
		button.textContent = 'Open session';
		const timer = head.querySelector('.tool-time');
		head.insertBefore(button, timer || null);
	}

	function closeSubagentView() {
		if (!subagentView && !subagentWanted) {
			return;
		}
		subagentView = null;
		subagentWanted = null;
		subagentOpen.clear();
		const view = $('subagent-view');
		if (view) {
			view.hidden = true;
		}
		syncInert();
		// Back goes to the map if it is still open underneath, otherwise to the composer.
		const mapClose = taskGraphShown ? $('task-graph-close') : null;
		if (mapClose) {
			mapClose.focus();
		} else {
			composer.focus();
		}
		post({ type: 'closeSubagent' });
	}

	/* ------------------------------------------------------------- task graph modal */

	/** Opens the Task Graph modal for the active chat; the payload arrives from the host. */
	function openTaskGraphView() {
		if (!state || !state.taskBoard || !Array.isArray(state.taskBoard.nodes) || !state.taskBoard.nodes.length) {
			return;
		}
		taskGraphWanted = true;
		post({ type: 'openTaskGraph' });
	}

	function closeTaskGraphView() {
		if (!taskGraphShown && !taskGraphWanted) {
			return;
		}
		taskGraphShown = false;
		taskGraphWanted = false;
		taskGraphView = null;
		const view = $('task-graph-view');
		if (view) {
			view.hidden = true;
		}
		if (taskGraphTick) {
			clearInterval(taskGraphTick);
			taskGraphTick = 0;
		}
		syncInert();
		const pill = $('task-graph-pill');
		const wrap = $('task-graph-wrap');
		if (pill && wrap && !wrap.hidden) {
			pill.focus();
		} else {
			composer.focus();
		}
		post({ type: 'closeTaskGraph' });
	}

	/** A duration span whose text the modal's ticker keeps current. */
	function taskGraphTimeHtml(start?: any, end?: any) {
		if (!start) {
			return '';
		}
		return '<span class="tg-time" data-start="' + esc(start) + '" data-end="' + esc(end || '') + '"></span>';
	}

	/** The root card: the chat/orchestrator, its state, context line and the graph objective. */
	function taskGraphRootHtml(root?: any, view?: any) {
		const working = running && (!runningSession || (state && runningSession === state.sessionId));
		const counts = (view && view.counts) || {};
		const tasks = view && Array.isArray(view.tasks) ? view.tasks : [];
		const accepted = counts.accepted || 0;
		const background = (view && view.background) || 0;
		const unread = (view && view.unread) || 0;
		return (
			'<div class="tg-card tg-root-card">' +
			'<div class="tg-task-head"><span class="tg-dot ' +
			(working ? 'running' : 'idle') +
			'"></span><span class="tg-task-title">' +
			esc((root && root.title) || 'Orchestrator') +
			'</span></div>' +
			'<div class="tg-task-meta"><span class="tg-state">' +
			esc('Orchestrator · ' + (working ? 'working' : 'idle')) +
			'</span><span class="tg-tokens">' +
			esc(accepted + '/' + tasks.length + ' accepted · ' + background + ' background' + (unread ? ' · ' + unread + ' new' : '')) +
			'</span></div>' +
			(root && root.detail ? '<div class="tg-detail" data-tip="' + esc(root.detail) + '">' + esc(root.detail) + '</div>' : '') +
			(view && view.objective
				? '<div class="tg-objective" data-tip="' + esc(view.objective) + '">' + esc(view.objective) + '</div>'
				: '') +
			'</div>'
		);
	}

	function taskGraphChildrenHtml(children?: any) {
		if (!Array.isArray(children) || !children.length) {
			return '';
		}
		return (
			'<div class="tg-children">' +
			children
				.map((child?: any) => {
					const label =
						'<span class="tg-dot ' +
						(child.done ? 'done' : 'working') +
						'"></span><span class="tg-agent-role">' +
						esc(child.role) +
						'</span>' +
						taskGraphTimeHtml(child.startedAt, child.finishedAt) +
						(child.tokens ? '<span class="tg-tokens">' + esc(formatTokens(child.tokens)) + ' tokens</span>' : '');
					return (
						'<button type="button" class="tool-open-subagent tg-agent" data-subagent="' +
						esc(child.id) +
						'" data-tip="Open the ' +
						esc(child.role) +
						' session">' +
						label +
						'</button>'
					);
				})
				.join('') +
			'</div>'
		);
	}

	function taskGraphTaskHtml(task?: any) {
		const after = Array.isArray(task.dependsOn) && task.dependsOn.length
			? '<div class="tg-after">after ' + esc(task.dependsOn.join(', ')) + '</div>'
			: '';
		const rejection = task.rejection
			? '<div class="tg-rejection">' + esc(task.rejection.code + ': ' + task.rejection.reason) + '</div>'
			: '';
		const tokens = task.tokens ? '<span class="tg-tokens">' + esc(formatTokens(task.tokens)) + ' tokens</span>' : '';
		const stop = taskLive(task)
			? '<button type="button" class="tg-stop" data-stop-task="' +
				esc(task.id) +
				'" data-tip="Stop this task — its transcript is kept so it can be resumed">Stop</button>'
			: '';
		const resume =
			task.status === 'interrupted' && task.resumable !== false
				? '<button type="button" class="tg-stop tg-resume" data-resume-task="' +
					esc(task.id) +
					'" data-tip="Resume this task in the session it already has">Resume</button>'
				: '';
		return (
			'<div class="tg-card tg-task ' +
			esc(task.status) +
			'" data-tip="' +
			esc(taskTip(task)) +
			'">' +
			'<div class="tg-task-head"><span class="tg-dot ' +
			esc(task.status) +
			'"></span><span class="tg-task-title">' +
			esc(task.title || task.id) +
			'</span><span class="tg-role">' +
			esc(task.role) +
			'</span>' +
			stop +
			resume +
			'</div>' +
			'<div class="tg-task-meta"><span class="tg-state ' +
			esc(task.status) +
			'">' +
			esc(task.stateLabel) +
			'</span>' +
			taskGraphTimeHtml(task.startedAt, task.finishedAt) +
			tokens +
			'</div>' +
			after +
			rejection +
			taskGraphChildrenHtml(task.children) +
			'</div>'
		);
	}

	/** Paints the running clocks without rebuilding the cards. */
	function paintTaskGraphTimes() {
		for (const el of document.querySelectorAll('#task-graph-view .tg-time')) {
			const start = Number(el.dataset.start);
			if (!start) {
				continue;
			}
			const end = Number(el.dataset.end) || Date.now();
			el.textContent = formatDuration(Math.max(0, end - start));
		}
	}

	/** Repaints only the root card, whose working dot follows the guest's live turn state. */
	function paintTaskGraphRoot() {
		const box = $('task-graph-root');
		if (!taskGraphShown || !box || !taskGraphView) {
			return;
		}
		box.innerHTML = taskGraphRootHtml(taskGraphView.root, taskGraphView.view);
	}

	/** Draws the Task Graph payload; a null view closes the modal. */
	function renderTaskGraph(message?: any) {
		if (!message || !message.view) {
			closeTaskGraphView();
			return;
		}
		if (state && message.sessionId && state.sessionId && message.sessionId !== state.sessionId) {
			return;
		}
		if (!taskGraphWanted && !taskGraphShown) {
			return;
		}
		const view = $('task-graph-view');
		if (!view) {
			return;
		}
		taskGraphView = message;
		taskGraphWanted = true;
		const wasHidden = view.hidden;
		taskGraphShown = true;
		view.hidden = false;
		const graph = message.view;
		const tasks = Array.isArray(graph.tasks) ? graph.tasks : [];
		const agents = tasks.reduce((sum?: any, task?: any) => sum + (Array.isArray(task.children) ? task.children.length : 0), 0);
		const subtitle = [
			tasks.length + (tasks.length === 1 ? ' task' : ' tasks'),
			agents + (agents === 1 ? ' agent' : ' agents'),
			graph.notes ? graph.notes + (graph.notes === 1 ? ' note' : ' notes') : '',
			'click an agent for details',
		]
			.filter(Boolean)
			.join(' · ');
		const subtitleEl = $('task-graph-subtitle');
		if (subtitleEl) {
			subtitleEl.textContent = subtitle;
		}
		$('task-graph-root').innerHTML = taskGraphRootHtml(message.root, graph);
		$('task-graph-tasks').innerHTML = tasks.map(taskGraphTaskHtml).join('');
		const live = tasks.filter(taskLive).length;
		const stopAll = $('task-graph-stop');
		if (stopAll) {
			stopAll.hidden = !live;
			stopAll.disabled = false;
			stopAll.textContent = live ? 'Stop all (' + live + ')' : 'Stop all';
		}
		paintTaskGraphTimes();
		if (!taskGraphTick) {
			taskGraphTick = setInterval(paintTaskGraphTimes, 1000);
		}
		syncInert();
		if (wasHidden) {
			$('task-graph-close')?.focus();
		}
	}

	/* ------------------------------------------------------------------ streaming */

	// A live turn is a turn like any other: events push new steps into it, in order, so a thought
	// that follows a tool call stays after it instead of being folded into one block.

	function beginTurn(message?: any) {
		// A turn started anywhere means the last quiet turn's steps will never be consumed: its reply
		// either already came or never will (a stop, a stream lost while hidden). Clear them so a
		// later reply with the same chat id cannot attach a stale process to itself.
		const sessionId = String(message.sessionId || (state && state.sessionId) || '');
		if (sessionId) {
			pendingQuiet.delete(sessionId);
		}
		// A turn started anywhere invalidates an editor that was open on an older prompt.
		closeEdit();
		// Only an impersonation streams into the composer. Every other start says so — a turn whose end
		// was lost while hidden must not leave the next turn's text in the box.
		draft = message.draft === true;
		// An impersonation is not a turn: upstream clears the composer and streams your next message
		// into it, so the chat is left alone until you send it yourself.
		if (message.draft) {
			live = null;
			// The impersonation writes the next user message into the box; a prompt left there and its
			// pills belong to the previous draft and must not ride along with it.
			composer.clear();
			return;
		}
		// A continue is not a turn of its own: its reply is written into the message it carries on, so
		// that message grows here rather than a second bubble appearing beside it. The host hands over
		// the transcript once the turn is over either way, so the two views always end the same.
		const continuing = message.continues === undefined ? null : turns.find((turn?: any) => turn.index === message.continues);
		if (continuing) {
			continuing.sessionId = continuing.sessionId || message.sessionId;
			const grown = [...(continuing.steps || [])].reverse().find((step?: any) => step.kind === 'text' && step._body);
			live = { turn: continuing, thought: null, text: grown ?? null, think: '', pending: false };
			renderFoot(continuing);
			refreshActions();
			scroll();
			return;
		}
		// An edited prompt replaces its turn and every later one: they are about to be cut from the
		// transcript, so none of them may stay on screen while the replacement streams.
		const from = message.replacesFrom === undefined ? undefined : Number(message.replacesFrom);
		if (from !== undefined && Number.isFinite(from)) {
			for (const removed of turns.filter((turn?: any) => turn.index >= from)) {
				// An edited prompt is a new message: it starts folded rather than inheriting an old
				// expansion. A regenerate/swipe below keeps its key because the text is the same.
				promptOpen.delete(promptStateKey(removed));
				noticeOpen.delete(promptStateKey(removed));
				processChoice.delete(promptStateKey(removed));
				removed._root?.remove();
			}
			turns = turns.filter((turn?: any) => turn.index < from);
		}
		const replacing = turns.find((turn?: any) => turn.index === message.replaces);
		if (replacing) {
			processChoice.delete(promptStateKey(replacing));
			turns = turns.filter((turn?: any) => turn !== replacing);
			replacing._root?.remove();
		}
		// Only the empty chat's card goes: a quiet reply lives in `#messages` too, and it is the only
		// copy of itself, so the first prompt of the chat must not take it with the welcome page.
		messagesEl.querySelector('.msg.welcome')?.remove();
		const last = turns.length ? turns[turns.length - 1] : null;
		const turn = {
			index: from !== undefined && Number.isFinite(from) ? from : last ? last.index + 1 : 0,
			sessionId: message.sessionId,
			// A swipe or a regenerate re-runs the same prompt, and the host sends no text with it.
			prompt: message.text || replacing?.prompt || '',
			promptAttachments: message.attachments || replacing?.promptAttachments || [],
			// Where the composer wrote its picks. A swipe reuses the prompt's own pills; a turn from
			// the host payload stores them as `referenceSpans`.
			promptSpans: Array.isArray(message.referenceSpans)
				? message.referenceSpans
				: (replacing?.promptSpans?.length ? replacing.promptSpans : replacing?.referenceSpans || []),
			// The picks this turn was started with. Their resolved attachments arrive later, so a pick
			// the spans do not cover still gets a chip — and a prompt that is only picks gets a bubble.
			references: Array.isArray(message.references) ? message.references : replacing?.references || [],
			steps: [],
			// A live turn has no transcript boundary yet: the host sends it with turn-end. Without
			// one, a mid-turn summary cannot fold the running turn (and its approval cards) into
			// the covered originals.
			startedAt: Date.now(),
			endedAt: undefined,
			command: false,
			stopped: false,
			files: false,
		};
		turns.push(turn);
		// The live marker goes up first: `turnEl` paints the picks as still being read, and the footer
		// reads it to show "Working…" while the turn runs.
		live = { turn, thought: null, text: null, think: '', pending: false };
		turnEl(turn);
		renderFoot(turn);
		// Start the clock now: a turn that spends its first seconds resolving references or
		// compacting has no steps yet, and a static "Working…" is indistinguishable from a freeze.
		tick();
		refreshActions();
		scroll(true);
	}

	/** Writes the buffers of the open steps into the DOM; text is re-rendered as markdown. */
	let lastMarkdownAt = 0;
	let markdownTimer = 0;
	function paint(forceMarkdown?: any) {
		if (!live) {
			return;
		}
		live.pending = false;
		if (live.thought) {
			live.thought._think.textContent = live.think;
			paintThoughtTokens(live.thought, true);
		}
		if (live.text) {
			const now = Date.now();
			if (forceMarkdown || now - lastMarkdownAt >= 50) {
				live.text._body.innerHTML = md(live.text.text);
				lastMarkdownAt = now;
				clearTimeout(markdownTimer);
				markdownTimer = 0;
			} else if (!markdownTimer) {
				markdownTimer = setTimeout(() => {
					markdownTimer = 0;
					paint(true);
				}, 50);
			}
		}
		scroll();
	}

	function schedule() {
		if (!live || live.pending) {
			return;
		}
		live.pending = true;
		requestAnimationFrame(() => {
			if (live) {
				paint();
			}
		});
	}

	// One interval for the whole live turn: it walks the open timers so a slow call shows a number
	// that climbs, like the work it stands for. `endTurn` settles every step from the host's numbers.
	let ticker = 0;

	function tick() {
		const paint2 = () => {
			const now = Date.now();
			for (const step of live ? live.turn.steps : []) {
				if (step.ms === undefined && step.startedAt !== undefined) {
					paintTimer(step, true, now);
				}
			}
			if (live) {
				const meta = live.turn._foot && live.turn._foot.querySelector('.foot-meta');
				if (meta) {
					meta.textContent = workingLabel(live.turn);
				}
			}
		};
		paint2();
		if (!ticker) {
			ticker = setInterval(paint2, 100);
		}
	}

	function appendText(text?: any) {
		if (!live) {
			return;
		}
		flushOpen();
		freeze(live.thought);
		live.thought = null;
		if (!live.text) {
			live.text = appendStep(live.turn, { kind: 'text', text: '', startedAt: Date.now(), at: Date.now() }, true);
			live.turn.steps.push(live.text);
			tick();
		}
		live.text.text += text;
		schedule();
	}

	function appendReasoning(text?: any) {
		if (!live) {
			return;
		}
		flushOpen();
		freeze(live.text);
		live.text = null;
		if (!live.thought) {
			live.thought = appendStep(live.turn, { kind: 'thought', text: '', startedAt: Date.now(), at: Date.now() }, true);
			live.turn.steps.push(live.thought);
			tick();
		}
		live.thought.text += text;
		live.think += text;
		schedule();
	}

	// A guest that missed the stream (a hidden view, a dropped message) asks the host for the
	// transcript it persisted while the turn ran. One request a second is enough: the answer
	// re-attaches the live turn, and the events after it land normally.
	let resyncAt = 0;

	function requestResync(force?: any) {
		// Same fallback as the redraw: the turn the guest announced is the one to resync, even when the
		// last state message predates it.
		const runningSessionId = (state && state.running ? state.runningSessionId : null) || runningSession;
		if (!force && (!runningSessionId || state.sessionId !== runningSessionId)) {
			return;
		}
		// A forced resync is recovery, not chatter: it must not be swallowed by the throttle.
		const now = Date.now();
		if (!force && now - resyncAt < 1_000) {
			return;
		}
		resyncAt = now;
		post({ type: 'resync' });
	}

	function toolStart(message?: any) {
		if (foreignSession(message)) {
			return;
		}
		if (!live) {
			requestResync();
			return;
		}
		flushOpen();
		freeze(live.thought);
		freeze(live.text);
		live.thought = null;
		live.text = null;
		// A redraw or a suspended-turn resume may have drawn this call from the transcript already
		// (a call that had not run yet). Settle that card instead of adding a twin that would spin
		// forever beside the real one.
		const known = message.id
			? live.turn.steps.find((step?: any) => step.kind === 'tool' && step.id === message.id && step.result === undefined)
			: null;
		if (known) {
			known.name = message.name || known.name;
			known.args = message.args || known.args || '';
			known.command = message.command || known.command || '';
			known.description = message.description || known.description || '';
			known.status = 'running';
			known.ms = undefined;
			known.startedAt = Date.now();
			known._open = (known._details && known._details.open) || known._open === true;
			if (known._card) {
				known._card.replaceWith(toolCard(known));
			}
			toolCards.set(message.id, known);
			tick();
			scroll();
			return;
		}
		const step = appendStep(
			live.turn,
			{
				kind: 'tool',
				id: message.id,
				name: message.name,
				args: message.args || '',
				command: message.command || '',
				description: message.description || '',
				status: 'running',
				startedAt: Date.now(),
				at: Date.now(),
			},
			true,
		);
		live.turn.steps.push(step);
		toolCards.set(message.id, step);
		tick();
		// A new call is not a reason to move a reader who scrolled away: the transcript follows the
		// end only while they are at it, exactly as it does for streamed text.
		scroll();
	}

	/**
	 * A fold that finished mid-turn belongs after the step that was current, inside the same turn:
	 * exactly where a replay's `turnsOf` puts it. Freezing the open buffers follows `toolStart` —
	 * a fold only happens between requests, but the invariant is cheap to keep.
	 */
	function appendCompaction(message?: any) {
		const note = message.note;
		if (!note || typeof note !== 'object') {
			return;
		}
		if (!live) {
			requestResync();
			return;
		}
		if (live.turn.sessionId && message.sessionId && live.turn.sessionId !== message.sessionId) {
			return;
		}
		// A reload or resync may already have drawn this fold from the persisted transcript. The id
		// is the same on both sides, so an arriving event never doubles the card.
		const id = 'compaction:' + note.version + ':' + note.anchor;
		if (live.turn.steps.some((step?: any) => step.kind === 'note' && step.id === id)) {
			return;
		}
		flushOpen();
		freeze(live.thought);
		freeze(live.text);
		live.thought = null;
		live.text = null;
		const step = appendStep(live.turn, { kind: 'note', id, note, at: note.at }, false);
		live.turn.steps.push(step);
		tick();
		scroll();
	}

	function toolResult(message?: any) {
		if (foreignSession(message)) {
			return;
		}
		const step = toolCards.get(message.id);
		if (!step) {
			// The card is gone (a redraw the guest never caught up with): the transcript has it,
			// so ask for it instead of leaving the result as a loose notice.
			requestResync();
			addNotice(message.output || '');
			return;
		}
		step.result = message.output || '';
		step.images = Array.isArray(message.images) ? message.images : [];
		step.plan = message.plan && typeof message.plan.name === 'string' ? message.plan : undefined;
		step.status = /^Error:/.test(step.result) ? 'error' : 'ok';
		freeze(step);
		// A click may not have dispatched its toggle yet: read the live element, then redraw the card
		// in place. `toolCard` stores the new element on the step, so the old one has to be held first
		// or the swapped-out card would replace itself.
		step._open = (step._details && step._details.open) || step._open === true;
		const card = step._card;
		if (planMenuState && card.contains(planMenuState.trigger)) {
			closePlanMenu(false);
		}
		card.replaceWith(toolCard(step));
		syncDelegations();
		paintTimer(step, false, Date.now());
		scroll();
	}

	/**
	 * A quiet turn is not a turn of the chat: its bubble existed only to show the stream, and the
	 * transcript never held it. Remove it — and do not ask for a resync, which would repaint the
	 * transcript and take the quiet card with it.
	 */
	function dropQuietTurn() {
		clearInterval(ticker);
		ticker = 0;
		if (!live) {
			return;
		}
		const turn = live.turn;
		// The steps exist only in this bubble: the transcript never held them, so harvest what is
		// worth keeping before it goes. The `quiet-reply` that follows paints them into the card; a
		// reply that never comes (a stop) leaves them for `beginTurn` to clear.
		const id = String(turn.sessionId || (state && state.sessionId) || '');
		if (id) {
			pendingQuiet.set(id, keptQuietSteps(turn));
		}
		for (const step of turn.steps || []) {
			if (step.kind === 'tool' && step.id && toolCards.get(step.id) === step) {
				// The bubble is gone: a late tool-result must not be told to settle a dead card.
				toolCards.delete(step.id);
			}
		}
		live = null;
		turn._root?.remove();
		// Leaving it in `turns` would make the guest number the next turn one past the transcript's.
		turns = turns.filter((item?: any) => item !== turn);
		// The first quiet prompt of an empty chat took the welcome card away; the chat is empty again.
		if (!turns.length && !messagesEl.querySelector('.msg.welcome') && !summaryInfo) {
			messagesEl.insertBefore(welcome(), messagesEl.firstChild);
		}
		refreshActions();
		scroll();
	}

	function endTurn(message?: any) {
		if (!live) {
			// The turn ended without this guest ever holding its live stream (a reload, a resync
			// that raced it). The host has the settled transcript now, so draw that instead of
			// leaving the reply missing.
			requestResync(true);
			return;
		}
		const turn = live.turn;
		paint();
		clearInterval(ticker);
		ticker = 0;
		// The host reports what each step actually cost, so a settled turn reads the same whether it
		// was watched live or reloaded afterwards.
		const settled = Array.isArray(message.steps) ? message.steps : [];
		turn.steps.forEach((step?: any, index?: any) => {
			const report = settled[index];
			if (report && report.kind === step.kind && (report.id ?? '') === (step.id ?? '')) {
				step.ms = report.ms;
				step.tokens = report.tokens;
			}
		});
		const settledAt = Date.now();
		for (const step of turn.steps) {
			paintTimer(step, true, settledAt);
		}
		// The window too: the footer then reads the same whether it was watched or reloaded.
		turn.startedAt = message.startedAt ?? turn.startedAt;
		turn.endedAt = message.endedAt ?? settledAt;
		// The host knows where the finished turn ends; that boundary is what lets a later summary
		// fold this turn once it is no longer the newest.
		if (Number.isFinite(message.at)) {
			turn.at = message.at;
		}
		turn.stopped = Boolean(message.stopped);
		turn.command = Boolean(message.command);
		// A normal turn is not republished, so this is how a just-finished reply learns an edit of it
		// can offer to restore files (the host computes it from the journal).
		turn.files = message.files === true;
		// A swipe or a regenerate answers with the whole variant list, which is what the ‹ n/m › nav draws.
		if (Array.isArray(message.swipes) && message.swipes.length > 1) {
			turn.swipes = message.swipes;
			turn.swipeId = message.swipeId ?? 0;
		}
		// A folded thought is no longer being written, exactly as on a replayed turn.
		for (const step of turn.steps) {
			if (step._summary) {
				step._summary.textContent = 'Thought';
			}
			if (step.kind === 'thought') {
				paintThoughtTokens(step, false);
			}
		}
		// Providers may stream empty thinking chunks; a blank fold is not a step on a replayed turn
		// either, so drop it here rather than let the live turn differ.
		turn.steps = turn.steps.filter((step?: any) => {
			if (step.kind === 'thought' && !(step.text || '').trim()) {
				step._summary?.closest('details')?.remove();
				return false;
			}
			return true;
		});
		live = null;
		// A resync or a dropped message can leave the drawn turn short of the steps the host
		// settled; the host's record is authoritative, so redraw it from there.
		if (currentView() !== 'rendered') {
			renderSteps(turn);
		} else if (settled.length > turn.steps.length) {
			turn.steps = settled;
			renderSteps(turn);
			// The redraw built new step objects: re-register them, or a later result would settle a card
			// that is no longer on screen.
			mapToolCards(turn);
		}
		renderFoot(turn);
		refreshActions();
		scroll();
	}

	/* ------------------------------------------------------------------ approvals */

	function approval(message?: any) {
		// A repost after a chat switch or a reload is the same card, not a second question.
		if (document.querySelector('.approval[data-id="' + message.id + '"]')) {
			return;
		}
		const calls = (message.calls || [])
			.map((call?: any) => '<li><b>' + esc(call.name) + '</b><span>' + esc(call.args || '') + '</span></li>')
			.join('');
		const root = document.createElement('div');
		root.className = 'msg approval';
		root.dataset.id = message.id;
		root.dataset.session = message.sessionId || '';
		root.innerHTML = '<div class="approval-card"><div class="a-title">⚠ Approval required</div><div class="a-reason">' +
			esc(message.reason || '') +
			'</div><ul class="calls">' +
			calls +
			'</ul><div class="actions"><button class="primary" data-d="allow">Allow once</button><button data-d="always">Always allow</button><button class="ghost" data-d="deny">Deny</button></div><p class="a-hint">Always allow writes a rule to Settings → Policies → Allow.</p></div>';
		// The question belongs to the turn that asked it, so it sits with that turn's steps.
		if (live) {
			live.turn._steps.appendChild(root);
		} else {
			messagesEl.appendChild(root);
		}
		// An approval belongs at the end of the turn, but it may not drag a reader there: the jump
		// button says a question is waiting without taking the page from under them.
		scroll();
	}

	/** A stopped turn withdraws its question: the card stays as a record, but nothing can be chosen. */
	function withdrawApprovals(ids?: any) {
		for (const id of ids || []) {
			const card = document.querySelector('.approval[data-id="' + id + '"]');
			if (!card) {
				continue;
			}
			card.classList.add('withdrawn');
			for (const button of card.querySelectorAll('button')) {
				button.disabled = true;
			}
			const actions = card.querySelector('.actions');
			if (actions) {
				actions.innerHTML = '<span class="a-cancelled">Cancelled</span>';
			}
		}
	}

	/* ------------------------------------------------------------------ questions */

	/** A one-row question textarea: the free-text answer, grown by the delegated input handler. */
	function questionInput(placeholder?: any) {
		const area = document.createElement('textarea');
		area.className = 'q-input q-manual';
		area.rows = 1;
		area.placeholder = placeholder;
		return area;
	}

	/** Multi-select Send turns on for a checked option or typed text; other cards keep it enabled. */
	function syncSend(card?: any) {
		if (!card.querySelector('input[type="checkbox"]')) {
			return;
		}
		const send = card.querySelector('button[data-q="send"]');
		if (send) {
			const checked = card.querySelector('input[type="checkbox"]:checked');
			const area = card.querySelector('textarea.q-input');
			send.disabled = !checked && !(area && area.value.trim());
		}
	}

	/** Submit the checked options and/or the typed answer; an empty card keeps its focus. */
	function submitQuestion(card?: any) {
		const answers = [...card.querySelectorAll('input[type="checkbox"]:checked')].map((box?: any) => box.value);
		const area = card.querySelector('textarea.q-input');
		const manual = area ? area.value.trim() : '';
		if (!answers.length && !manual) {
			if (area) {
				area.focus();
			}
			return;
		}
		settleQuestion(card, answers, manual);
	}

	function question(message?: any) {
		// A repost after a chat switch or a reload is the same card, not a second question.
		if (document.querySelector('.question[data-id="' + message.id + '"]')) {
			return;
		}
		const options = Array.isArray(message.options) ? message.options : [];
		const multi = options.length > 0 && message.multi === true;
		const root = document.createElement('div');
		root.className = 'msg question';
		root.dataset.id = message.id;
		root.dataset.session = message.sessionId || '';
		const card = document.createElement('div');
		card.className = 'question-card';
		const title = document.createElement('div');
		title.className = 'q-title';
		title.textContent = 'Question';
		const text = document.createElement('div');
		text.className = 'q-text';
		text.textContent = message.question || '';
		card.append(title, text);
		const actions = document.createElement('div');
		actions.className = 'actions';
		if (options.length) {
			const list = document.createElement('div');
			list.className = 'q-options';
			if (multi) {
				for (const option of options) {
					const label = document.createElement('label');
					label.className = 'q-option';
					const box = document.createElement('input');
					box.type = 'checkbox';
					box.value = option;
					const span = document.createElement('span');
					span.textContent = option;
					label.append(box, span);
					list.appendChild(label);
				}
			} else {
				for (const option of options) {
					const button = document.createElement('button');
					button.className = 'q-option';
					button.dataset.q = 'option';
					button.dataset.value = option;
					button.textContent = option;
					list.appendChild(button);
				}
			}
			card.appendChild(list);
		}
		// The user may always type an answer, whether or not the model offered options.
		card.appendChild(questionInput(options.length ? 'Or type your own answer…' : 'Type your answer…'));
		const send = document.createElement('button');
		send.className = 'primary';
		send.dataset.q = 'send';
		send.textContent = 'Send';
		send.disabled = multi;
		actions.appendChild(send);
		const skip = document.createElement('button');
		skip.className = 'ghost';
		skip.dataset.q = 'skip';
		skip.textContent = 'Skip';
		actions.appendChild(skip);
		card.appendChild(actions);
		root.appendChild(card);
		// The question belongs to the turn that asked it, so it sits with that turn's steps.
		if (live) {
			live.turn._steps.appendChild(root);
		} else {
			messagesEl.appendChild(root);
		}
		// A question belongs at the end of the turn, but it may not drag a reader there.
		scroll();
	}

	function settleQuestion(card?: any, answers?: any, manual?: any) {
		if (card.classList.contains('answered') || card.classList.contains('withdrawn')) {
			return;
		}
		card.classList.add('answered');
		for (const control of card.querySelectorAll('button, input, textarea')) {
			control.disabled = true;
		}
		const shown = manual ? [...new Set([...answers, manual])] : answers;
		const actions = card.querySelector('.actions');
		if (actions) {
			const done = document.createElement('span');
			done.className = 'q-done';
			done.textContent = shown.length ? shown.join(', ').slice(0, 200) : 'Skipped';
			actions.replaceChildren(done);
		}
		post({ type: 'answer', id: card.dataset.id, answers, ...(manual ? { manual } : {}) });
	}

	/** A stopped turn withdraws its question: the card stays as a record, but nothing can be chosen. */
	function withdrawQuestions(ids?: any) {
		for (const id of ids || []) {
			const card = document.querySelector('.question[data-id="' + id + '"]');
			if (!card || card.classList.contains('answered') || card.classList.contains('withdrawn')) {
				continue;
			}
			card.classList.add('withdrawn');
			for (const control of card.querySelectorAll('button, input, textarea')) {
				control.disabled = true;
			}
			const actions = card.querySelector('.actions');
			if (actions) {
				const cancelled = document.createElement('span');
				cancelled.className = 'a-cancelled';
				cancelled.textContent = 'Cancelled';
				actions.replaceChildren(cancelled);
			}
		}
	}

	/* ------------------------------------------------------------------ event delegation */

	/** Clipboard first, the host second: the webview API can be denied where the host's cannot. */
	function copyText(text?: any) {
		if (!text) {
			return;
		}
		Promise.resolve()
			.then(() => navigator.clipboard.writeText(text))
			.catch(() => post({ type: 'copy', text }));
	}

	function closeToolMenus() {
		let closed = false;
		for (const menu of document.querySelectorAll('#messages .tool-menu, #subagent-messages .tool-menu')) {
			if (menu.hidden) {
				continue;
			}
			menu.hidden = true;
			closed = true;
			const more = menu.parentElement.querySelector('.tool-more');
			if (more) {
				more.setAttribute('aria-expanded', 'false');
			}
		}
		return closed;
	}

	function toggleToolMenu(button?: any) {
		const menu = button.parentElement.querySelector('.tool-menu');
		if (!menu) {
			return;
		}
		const open = menu.hidden;
		closeToolMenus();
		menu.hidden = !open;
		button.setAttribute('aria-expanded', String(open));
	}

	function copyToolPart(item?: any) {
		const card = item.closest('.tool-card');
		if (!card) {
			return;
		}
		const text =
			item.dataset.copy === 'input'
				? (card.querySelector('.tool-command code')?.textContent ?? card.querySelector('.tool-args')?.textContent ?? '')
				: (card.querySelector('.tool-out')?.textContent ?? '');
		if (!text) {
			return;
		}
		copyText(text);
		const label = item.textContent;
		item.textContent = 'Copied';
		setTimeout(() => {
			item.textContent = label;
			closeToolMenus();
		}, 700);
	}

	/** Ask the host to open a reference chip. The `@` text in a body is prose and has no target. */
	function openReference(element?: any) {
		if (element.dataset.pasteTurn !== undefined) {
			post({
				type: 'openPastedText',
				sessionId: element.dataset.pasteSession || (state && state.sessionId) || undefined,
				turn: Number(element.dataset.pasteTurn),
				index: Number(element.dataset.pasteIndex),
			});
			return;
		}
		post({
			type: 'openReference',
			path: element.dataset.refPath,
			kind: element.dataset.refKind,
			start: element.dataset.refStart ? Number(element.dataset.refStart) : undefined,
			end: element.dataset.refEnd ? Number(element.dataset.refEnd) : undefined,
			sessionId: (state && state.sessionId) || undefined,
		});
	}

	/**
	 * A pill in a composer is clickable like one in the bubble: the widget's mousedown keeps the
	 * caret work and lets the click bubble here, which opens the pick the pill stands for.
	 */
	function composerPillClick(event?: any) {
		const pill = event.target.closest('.cm-ref-pill[data-ref-path]');
		if (!pill) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		openReference(pill);
	}

	/** Enter or Space on a focused reference is a click. */
	function referenceActivateKey(event?: any) {
		if (event.key !== 'Enter' && event.key !== ' ') {
			return;
		}
		const ref = event.target.closest('.ref[data-ref-path], .ref[data-paste-turn], .ref-inline[data-ref-path]');
		if (!ref) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		openReference(ref);
	}

	/** The interactive bits a transcript and the subagent overlay share: links, copies, tool menus. */
	function handleRichClick(event?: any) {
		const ref = event.target.closest('.ref[data-ref-path], .ref[data-paste-turn], .ref-inline[data-ref-path]');
		if (ref) {
			event.preventDefault();
			event.stopPropagation();
			closeToolMenus();
			openReference(ref);
			return true;
		}
		const openSub = event.target.closest('button.tool-open-subagent');
		if (openSub) {
			event.preventDefault();
			event.stopPropagation();
			const id = openSub.dataset.subagent;
			if (id) {
				subagentWanted = id;
				post({ type: 'openSubagent', id });
			}
			return true;
		}
		const stopTask = event.target.closest('button[data-stop-task]');
		if (stopTask) {
			event.preventDefault();
			event.stopPropagation();
			stopTask.disabled = true;
			// The compact badge keeps its glyph: growing it to a word would shift the whole card.
			if (!stopTask.classList.contains('delegation-stop')) {
				stopTask.textContent = 'Stopping…';
			}
			post({
				type: 'stopTasks',
				tasks: [stopTask.dataset.stopTask],
				sessionId: state && state.sessionId,
			});
			return true;
		}
		const resumeTask = event.target.closest('button[data-resume-task]');
		if (resumeTask) {
			event.preventDefault();
			event.stopPropagation();
			resumeTask.disabled = true;
			resumeTask.textContent = 'Resuming…';
			post({
				type: 'resumeTask',
				id: resumeTask.dataset.resumeTask,
				sessionId: state && state.sessionId,
			});
			return true;
		}
		const pick = event.target.closest('button[data-plan-pick]');
		if (pick) {
			event.preventDefault();
			event.stopPropagation();
			if (planMenuState && planMenuState.trigger === pick) {
				closePlanMenu(true);
			} else {
				openPlanMenu(pick);
			}
			return true;
		}
		const plan = event.target.closest('button[data-plan]');
		if (plan) {
			event.preventDefault();
			event.stopPropagation();
			if (!plan.disabled) {
				const card = plan.closest('.plan-card');
				const step = card && card._planStep;
				const choice = step ? planChoice(step) : undefined;
				const build = plan.dataset.planAction === 'build';
				post({
					// The button names the action; its own field decides the payload.
					type: build ? 'buildPlan' : 'previewPlan',
					name: plan.dataset.plan,
					relative: (card && card.dataset.relative) || undefined,
					sessionId: plan.dataset.session || undefined,
					// Only a build carries the picks; a preview has no use for them.
					...(build ? { model: planBuildModel(choice), mode: planBuildMode(choice) } : {}),
				});
			}
			return true;
		}
		const more = event.target.closest('button.tool-more');
		if (more) {
			event.stopPropagation();
			toggleToolMenu(more);
			return true;
		}
		const copied = event.target.closest('.tool-menu button[data-copy]');
		if (copied) {
			event.stopPropagation();
			copyToolPart(copied);
			return true;
		}
		closeToolMenus();
		const copy = event.target.closest('button.copy');
		if (copy) {
			const code = copy.closest('.codeblock').querySelector('code');
			copyText(code ? code.textContent : '');
			copy.textContent = 'Copied';
			setTimeout(() => {
				copy.textContent = 'Copy';
			}, 1200);
			return true;
		}
		const link = event.target.closest('a[data-url]');
		if (link) {
			event.preventDefault();
			post({ type: 'openUrl', url: link.dataset.url });
			return true;
		}
		return false;
	}

	// Delete mode owns every click inside a turn: the range is the target, not the link or button it
	// lands on. Summary cards, quiet cards and "load older" stay outside a turn and keep working.
	messagesEl.addEventListener(
		'click',
		(event?: any) => {
			if (!deleteMode || deleteMode.busy) {
				return;
			}
			const root = event.target.closest?.('.turn');
			const turn = root && root._turn;
			if (!turn) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			selectDeleteTurn(turn);
		},
		true,
	);

	messagesEl.addEventListener('click', (event?: any) => {
		if (event.target.closest?.('[data-setup="provider"]')) {
			post({ type: 'configureModel' });
			return;
		}
		if (handleRichClick(event)) {
			return;
		}
		const decision = event.target.closest('.approval button[data-d]');
		if (decision && !decision.disabled) {
			const card = decision.closest('.approval');
			for (const button of card.querySelectorAll('button')) {
				button.disabled = true;
			}
			card.classList.add('answered');
			decision.classList.add('chosen');
			post({ type: 'approve', id: card.dataset.id, decision: decision.dataset.d });
			return;
		}
		const control = event.target.closest('.question button[data-q]');
		if (!control || control.disabled) {
			return;
		}
		const card = control.closest('.question');
		const action = control.dataset.q;
		if (action === 'option') {
			control.classList.add('chosen');
			settleQuestion(card, [control.dataset.value]);
		} else if (action === 'send') {
			submitQuestion(card);
		} else {
			settleQuestion(card, []);
		}
	});

	messagesEl.addEventListener('keydown', referenceActivateKey);

	// Enter and Escape belong to the open question, not to the global Stop shortcut.
	messagesEl.addEventListener('keydown', (event?: any) => {
		const card = event.target.closest('.question');
		if (!card || card.classList.contains('answered') || card.classList.contains('withdrawn')) {
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			settleQuestion(card, []);
			return;
		}
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.target.classList.contains('q-input')) {
			event.preventDefault();
			submitQuestion(card);
		}
	});

	// The multi-select Send waits for a checked option or typed text.
	messagesEl.addEventListener('change', (event?: any) => {
		const box = event.target.closest('.question input[type="checkbox"]');
		if (box) {
			syncSend(box.closest('.question'));
		}
	});

	// Typed text grows the box and, on a multi-select card, satisfies Send.
	messagesEl.addEventListener('input', (event?: any) => {
		const area = event.target.closest('.question textarea.q-input');
		if (!area) {
			return;
		}
		area.style.height = 'auto';
		area.style.height = Math.min(area.scrollHeight, 200) + 'px';
		syncSend(area.closest('.question'));
	});

	// The composer pill opens the Task Graph; its child chips use the rich-click handler.
	const taskGraphPill = $('task-graph-pill');
	if (taskGraphPill) {
		taskGraphPill.addEventListener('click', openTaskGraphView);
	}
	const taskGraphViewEl = $('task-graph-view');
	if (taskGraphViewEl) {
		taskGraphViewEl.addEventListener('click', handleRichClick);
		taskGraphViewEl.addEventListener('click', (event?: any) => {
			if (event.target === taskGraphViewEl) {
				closeTaskGraphView();
			}
		});
	}
	const taskGraphClose = $('task-graph-close');
	if (taskGraphClose) {
		taskGraphClose.addEventListener('click', () => closeTaskGraphView());
	}
	const taskGraphStop = $('task-graph-stop');
	if (taskGraphStop) {
		taskGraphStop.addEventListener('click', () => {
			if (taskGraphStop.hidden || taskGraphStop.disabled) {
				return;
			}
			taskGraphStop.disabled = true;
			taskGraphStop.textContent = 'Stopping…';
			post({
				type: 'stopTasks',
				all: true,
				sessionId: (taskGraphView && taskGraphView.sessionId) || (state && state.sessionId),
			});
		});
	}
	const subagentStop = $('subagent-stop');
	if (subagentStop) {
		subagentStop.addEventListener('click', () => {
			const id = subagentStop.dataset.task;
			if (!id || subagentStop.disabled) {
				return;
			}
			subagentStop.disabled = true;
			subagentStop.textContent = 'Stopping…';
			post({ type: 'stopTasks', tasks: [id], sessionId: state && state.sessionId });
		});
	}

	const subagentChildrenEl = $('subagent-children');
	if (subagentChildrenEl) {
		subagentChildrenEl.addEventListener('click', handleRichClick);
	}

	const subagentMessagesEl = $('subagent-messages');
	if (subagentMessagesEl) {
		subagentMessagesEl.addEventListener('click', handleRichClick);
		subagentMessagesEl.addEventListener('keydown', referenceActivateKey);
		subagentMessagesEl.addEventListener(
			'scroll',
			() => {
				if (planMenuState) {
					closePlanMenu(false);
				}
			},
			{ passive: true },
		);
		subagentMessagesEl.addEventListener(
			'toggle',
			(event?: any) => {
				const details = event.target.closest('.tool-details');
				const card = details && details.closest('.tool-card');
				if (details && card && card.dataset.callId) {
					subagentOpen.set(card.dataset.callId, details.open);
				}
			},
			true,
		);
	}
	const subagentClose = $('subagent-close');
	if (subagentClose) {
		subagentClose.addEventListener('click', () => closeSubagentView());
	}

	/* ------------------------------------------------------------------ state & history */

	function setRunning(value?: any) {
		if (value && !running) {
			if (deleteMode) {
				exitDeleteMode();
			}
			closeEdit();
			closeMention();
			closeMenus();
			closePlanMenu(false);
			stopping = false;
			$('stop').disabled = false;
			$('stop').textContent = 'Stop';
		}
		if (!value) {
			stopping = false;
			$('stop').disabled = false;
			$('stop').textContent = 'Stop';
		}
		running = value;
		$('send').hidden = value;
		$('stop').hidden = !value;
		// Every generation type is refused while a turn runs; a disabled menu says so up front.
		generationPill.trigger.disabled = value;
		// A plan cannot be built on top of the turn that is still writing it. The sync also keeps a
		// keyless selected model's Build disabled once the turn is over.
		syncPlanCards();
		refreshActions();
		// The Task Graph's root card follows the turn without waiting for a host payload.
		if (taskGraphShown) {
			paintTaskGraphRoot();
		}
	}

	/** Stop is acknowledged by the host, but it behaves like a command: one click, then waiting. */
	function requestStop() {
		if (!running || stopping) {
			return;
		}
		stopping = true;
		$('stop').disabled = true;
		$('stop').textContent = 'Stopping…';
		post({ type: 'stop', sessionId: runningSession });
	}

	function choiceTitle(items?: any, current?: any) {
		const item = (items || []).find((entry?: any) => entry.id === current);
		if (!item) {
			return current || '';
		}
		return item.description ? item.label + ' — ' + item.description : item.label;
	}

	function choiceLabel(items?: any, current?: any) {
		const item = (items || []).find((entry?: any) => entry.id === current);
		return item ? item.label : current || '';
	}

	// Codex-style chat list: folded away until the `comonad.toggleHistory` title-bar icon opens it.
	let chatsOpen = false;
	// The display form the transcript was drawn with; changing it redraws every turn.
	let shownView = '';
	// The tool card mode the transcript was drawn with; changing it also redraws every turn.
	let shownToolCard = '';
	// The process default the transcript was drawn with; a new value re-folds settled turns.
	let shownAutoCollapse: any = null;
	// The prompt fold height the transcript was drawn with; a new setting re-decides what folds.
	let shownFoldLines = 0;
	let chatsAll = false;
	let searchQuery = '';
	let searchTimer = 0;
	let searchHits = { query: '', items: [] };

	function ago(at?: any) {
		const minutes = Math.round(Math.max(0, Date.now() - (at || 0)) / 60_000);
		if (minutes < 1) {
			return 'now';
		}
		if (minutes < 60) {
			return minutes + 'm';
		}
		const hours = Math.round(minutes / 60);
		if (hours < 24) {
			return hours + 'h';
		}
		const days = Math.round(hours / 24);
		if (days < 7) {
			return days + 'd';
		}
		const weeks = Math.round(days / 7);
		if (weeks < 5) {
			return weeks + 'w';
		}
		const months = Math.round(days / 30);
		return months < 12 ? months + 'mo' : Math.round(days / 365) + 'y';
	}

	function chatRow(item?: any) {
		const active = item.id === (state && state.sessionId);
		const row = document.createElement('div');
		row.className = 'chat' + (active ? ' is-active' : '');
		row.dataset.tip =
			item.title + '\nUpdated ' + new Date(item.updatedAt).toLocaleString() + ' — click to continue this chat';
		const open = document.createElement('button');
		open.type = 'button';
		open.className = 'chat-open';
		open.innerHTML =
			'<span class="text"><span class="name">' +
			esc(item.title) +
			'</span>' +
			(item.snippet ? '<span class="snippet">' + esc(item.snippet) + '</span>' : '') +
			'</span><span class="ago">' +
			ago(item.updatedAt) +
			'</span>';
		open.addEventListener('click', () => post({ type: 'switchSession', id: item.id }));
		const actions = document.createElement('span');
		actions.className = 'chat-actions';
		const action = (label?: any, type?: any) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'ghost';
			button.textContent = label;
			button.addEventListener('click', (event?: any) => {
				event.stopPropagation();
				post({ type, id: item.id });
			});
			actions.append(button);
		};
		action('Rename', 'renameSession');
		action('Fork', 'forkSession');
		action('Delete', 'deleteSession');
		row.append(open, actions);
		return row;
	}

	/** Folds the chat list away — clicking outside it, Escape, or losing the panel's focus. */
	function closeChats() {
		if (!chatsOpen) {
			return;
		}
		chatsOpen = false;
		renderChats();
	}

	/** The list's scope: this workspace, or every workspace the extension host has seen. */
	function renderScope() {
		const all = Boolean(state && state.historyScope === 'all');
		scopeButton.textContent = all ? 'All workspaces' : 'This workspace';
		scopeButton.dataset.tip = all
			? 'Showing chats from every workspace — click to show only this one'
			: 'Showing chats from this workspace — click to show every workspace';
		scopeButton.classList.toggle('is-on', all);
		scopeButton.setAttribute('aria-pressed', all ? 'true' : 'false');
	}

	function renderChats() {
		chatsEl.hidden = !chatsOpen;
		// The list is the whole header: with it closed the panel starts straight at the transcript.
		barEl.hidden = !chatsOpen;
		if (!chatsOpen) {
			return;
		}
		renderScope();
		const items = (state && state.sessions) || [];
		chatsList.innerHTML = '';
		if (searchQuery) {
			for (const hit of searchHits.items) {
				chatsList.append(chatRow(hit));
			}
			if (!searchHits.items.length) {
				const empty = document.createElement('p');
				empty.className = 'muted';
				empty.textContent = 'No chats match “' + searchQuery + '”';
				chatsList.append(empty);
			}
			return;
		}
		for (const item of chatsAll ? items : items.slice(0, 3)) {
			chatsList.append(chatRow(item));
		}
		if (!items.length) {
			const empty = document.createElement('p');
			empty.className = 'muted';
			empty.textContent = state && state.historyScope === 'all' ? 'No chats yet' : 'No chats in this workspace yet';
			chatsList.append(empty);
		}
		if (items.length > 3 || chatsAll) {
			const more = document.createElement('button');
			more.type = 'button';
			more.id = 'more';
			more.textContent = chatsAll ? 'Show less' : 'View all (' + (state.sessionTotal ?? items.length) + ')';
			more.dataset.tip = chatsAll ? 'Collapse the chat list' : 'Show every chat in this workspace';
			more.addEventListener('click', () => {
				chatsAll = !chatsAll;
				renderChats();
			});
			chatsList.append(more);
			if (chatsAll) {
				const hidden = (state.sessionTotal ?? items.length) - items.length;
				if (hidden > 0) {
					const note = document.createElement('p');
					note.className = 'muted';
					note.textContent = hidden + ' older chat(s) — search to reach them';
					chatsList.append(note);
				}
			}
		}
	}

	/**
	 * Only the notices that need an action: an approval wait and a disconnected local pick. The session
	 * totals live in the Context usage card, not here.
	 */
	function renderChatNotice() {
		if (!state) {
			return;
		}
		// A local pick whose bridge is down cannot run; this notice is the one place above the
		// composer that carries the why and the way out without bringing back the old status line.
		const local = state.localHost;
		const current = String(state.sessionModel || state.model || '');
		const localNote =
			local && current.indexOf('local/') === 0 && local.state !== 'ready'
				? '⚠ Comonad Local ' +
					(local.state === 'missing'
						? 'is not installed'
						: local.state === 'connecting'
							? 'is connecting'
							: 'is disconnected') +
					(local.error ? ' (' + local.error + ')' : '')
				: '';
		const node = $('chat-notice');
		if (!node) {
			return;
		}
		node.innerHTML = '';
		const addAction = (text?: any, label?: any, type?: any) => {
			const line = document.createElement('span');
			line.textContent = text + ' ';
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'ghost';
			button.textContent = label;
			button.addEventListener('click', () => post({ type }));
			node.append(line, button);
		};
		if (state.suspended) {
			addAction('Waiting for approval.', 'Resume', 'resume');
		}
		if (localNote) {
			addAction(localNote.replace(' — run "Comonad: Reconnect Local Model Host"', ''), 'Reconnect', 'reconnectLocal');
		}
		if (state.modelReady === false) {
			addAction(state.setupHint || 'No runnable model.', 'Add provider', 'configureModel');
		}
		node.hidden = !node.childElementCount;
	}

	/* ------------------------------------------------------------------ context usage */

	let contextCardOpen = false;
	let contextCardSession: any = null;

	/** The ring beside Generate: a charging circle whose share is the context the last request used. */
	function renderContextRing() {
		const ring = $('context-ring');
		if (!ring) {
			return;
		}
		const card = state && state.card;
		if (!card) {
			ring.hidden = true;
			closeContextCard();
			return;
		}
		if (contextCardOpen && contextCardSession !== state.sessionId) {
			closeContextCard();
		}
		ring.hidden = false;
		const percent = Number.isFinite(card.percent) ? Math.max(0, Math.min(100, card.percent)) : 0;
		const value = ring.querySelector('.context-ring-value');
		if (value) {
			value.setAttribute('stroke-dasharray', percent + ' 100');
		}
		ring.classList.toggle('is-estimated', Boolean(card.estimated));
		ring.classList.toggle('is-warning', card.percent >= 80 && card.percent < 100);
		ring.classList.toggle('is-error', card.percent >= 100);
		ring.dataset.tip = card.tip;
		ring.setAttribute('aria-label', card.label);
		ring.setAttribute('aria-expanded', contextCardOpen ? 'true' : 'false');
		if (contextCardOpen) {
			renderContextCard();
		}
	}

	/** The card's contents, rebuilt from the snapshot: numbers and labels only, never HTML. */
	function renderContextCard() {
		const box = $('context-card');
		const card = state && state.card;
		if (!box || !card) {
			return;
		}
		const header = document.createElement('div');
		header.className = 'context-card-head';
		const title = document.createElement('span');
		title.id = 'context-card-title';
		title.className = 'context-card-title';
		title.tabIndex = -1;
		title.textContent = 'Context usage';
		const close = document.createElement('button');
		close.type = 'button';
		close.className = 'context-card-close';
		close.setAttribute('aria-label', 'Close context usage');
		close.textContent = '×';
		close.addEventListener('click', () => closeContextCard(true));
		header.append(title, close);

		const summary = document.createElement('div');
		summary.className = 'context-card-summary';
		const percent = document.createElement('span');
		percent.className = 'context-card-percent';
		percent.textContent = card.empty ? 'No request yet' : card.percentText + ' full';
		const numbers = document.createElement('span');
		numbers.className = 'context-card-numbers';
		numbers.textContent = card.empty ? '' : card.usedText + ' / ' + card.windowText + ' tokens';
		summary.append(percent, numbers);

		const bar = document.createElement('div');
		bar.className = 'context-bar';
		bar.setAttribute('aria-hidden', 'true');
		if (!card.empty && card.window > 0) {
			for (const row of card.rows) {
				const segment = document.createElement('span');
				segment.className = 'context-bar-segment row-' + row.id;
				segment.style.width = Math.min(100, (row.tokens / card.window) * 100) + '%';
				bar.append(segment);
			}
		}

		const rows = document.createElement('div');
		rows.className = 'context-rows';
		if (card.empty) {
			const empty = document.createElement('p');
			empty.className = 'context-empty';
			empty.textContent = card.note;
			rows.append(empty);
		} else {
			for (const row of card.rows) {
				const line = document.createElement('div');
				line.className = 'context-row';
				const swatch = document.createElement('span');
				swatch.className = 'context-swatch row-' + row.id;
				swatch.setAttribute('aria-hidden', 'true');
				const label = document.createElement('span');
				label.className = 'context-row-label';
				label.textContent = row.label;
				const value = document.createElement('span');
				value.className = 'context-row-value';
				value.textContent = row.text;
				line.append(swatch, label, value);
				rows.append(line);
			}
		}

		const foot = document.createElement('div');
		foot.className = 'context-card-foot';
		const session = document.createElement('p');
		session.className = 'context-card-session';
		session.textContent = card.sessionDetail || 'No usage yet';
		const windowLine = document.createElement('p');
		windowLine.className = 'context-card-window';
		windowLine.textContent = card.windowNote;
		const note = document.createElement('p');
		note.className = 'context-card-note';
		note.textContent = card.note;
		foot.append(session, windowLine, note);

		box.replaceChildren(header, summary, bar, rows, foot);
	}

	function openContextCard() {
		if (!state || !state.card) {
			return;
		}
		closeMenus();
		dismissMention();
		contextCardOpen = true;
		contextCardSession = state.sessionId;
		const box = $('context-card');
		if (box) {
			box.hidden = false;
		}
		renderContextCard();
		$('context-ring')?.setAttribute('aria-expanded', 'true');
		$('context-card-title')?.focus();
	}

	function closeContextCard(focusRing: any = false) {
		const box = $('context-card');
		const wasOpen = contextCardOpen;
		contextCardOpen = false;
		contextCardSession = null;
		if (box) {
			box.hidden = true;
		}
		const ring = $('context-ring');
		if (ring) {
			ring.setAttribute('aria-expanded', 'false');
			if (wasOpen && focusRing) {
				ring.focus();
			}
		}
	}

	$('context-ring')?.addEventListener('click', () => {
		if (contextCardOpen) {
			closeContextCard();
		} else {
			openContextCard();
		}
	});

	function renderState() {
		if (!state) {
			return;
		}
		// The folded height is a reader setting: the stylesheet reads this variable, so bubbles already
		// on screen follow a new value without being rebuilt.
		document.documentElement.style.setProperty('--prompt-fold-lines', String(promptFoldLines()));
		if (state.sessionId !== shownSession) {
			if (deleteMode) {
				exitDeleteMode();
			}
			// A query belongs to the session that was active when it was typed.
			shownSession = state.sessionId;
			closeMention();
			closePlanMenu(false);
			// The overlay, the task graph and the context card belong to the chat they were opened from.
			closeSubagentView();
			closeTaskGraphView();
			closeContextCard();
		}
		if (deleteMode && (state.suspended || taskWorkInFlight())) {
			exitDeleteMode();
		}
		renderChats();
		fillPill(modePill, state.modes, state.mode, 'Work mode — what the agent may do');
		fillPill(approvalPill, state.approvals, state.approval, 'Tool approval policy — what happens to a call no rule matched');
		const sandboxLocked = state.sandbox === 'none';
		const sandboxItems = (state.sandboxes || []).map((item?: any) =>
			sandboxLocked && item.id !== 'danger-full-access'
				? {
						...item,
						disabled: true,
						disabledReason: 'This host has no OS sandbox, so only No sandbox can be used.',
					}
				: item,
		);
		fillPill(
			sandboxPill,
			sandboxItems,
			state.sandboxMode,
			sandboxLocked
				? 'Sandbox mode — this host has no OS sandbox, so only No sandbox can be used'
				: 'Sandbox mode — how far reads and writes may reach',
		);
		fillGenerations();
		// Switching the display form, the tool card mode or the process default redraws what is on
		// screen — never during a turn, where the transcript is being written to. A mode change also
		// drops per-card toggles so every card follows the new default.
		const cardMode = toolCardMode();
		const foldLines = promptFoldLines();
		const autoCollapse = autoCollapseProcess();
		const viewChanged = shownView && shownView !== currentView();
		const cardsChanged = shownToolCard && shownToolCard !== cardMode;
		const autoChanged = shownAutoCollapse !== null && shownAutoCollapse !== autoCollapse;
		const foldChanged = shownFoldLines > 0 && shownFoldLines !== foldLines;
		if ((viewChanged || cardsChanged || autoChanged || foldChanged) && !running && !live) {
			if (cardsChanged) {
				for (const turn of turns) {
					for (const step of turn.steps || []) {
						delete step._open;
					}
				}
			}
			if (autoChanged) {
				processChoice.clear();
			}
			renderTurns(turns, state && state.sessionId, summaryInfo, pageInfo, false);
		}
		shownView = currentView();
		if (!running && !live) {
			shownToolCard = cardMode;
			shownAutoCollapse = autoCollapse;
			shownFoldLines = foldLines;
		}
		// The model list arrives on its own `models` message; the state only names the current pick.
		modelState.model = state.model;
		modelState.modelLabel =
			state.modelReady === false ? 'Add a provider' : state.modelLabel || state.model || 'auto';
		refreshWelcome();
		modelState.reasoningEffort = state.reasoningEffort || 'auto';
		modelState.reasoningEffortResolved = state.reasoningEffortResolved || '';
		modelState.contextWindow = Number(state.contextWindow) || 0;
		modelState.windowTokens = Number(state.windowTokens) || 0;
		// The model's own facts, so the two menus can speak in the provider's numbers.
		modelState.modelWindow = Number(state.modelWindow) || 0;
		modelState.thinking = state.thinking || null;
		updateModelPill();
		// The cards keep their own picks; a new model list or mode only relabels them.
		syncPlanCards();
		const noSandbox = state.sandbox === 'none';
		environmentChip.hidden = !noSandbox;
		environmentChip.textContent = noSandbox ? (state.remote ? 'remote · no OS sandbox' : 'no OS sandbox') : '';
		environmentChip.dataset.tip = noSandbox
			? state.network
				? 'No OS sandbox on this host, so only No sandbox can be used.\nWritable shell commands run unconfined.'
				: 'No OS sandbox on this host, so only No sandbox can be used.\nThe network access policy cannot be enforced; shell commands are refused until network is on.'
			: '';
		refreshTip();
		renderChatNotice();
		renderContextRing();
		renderTaskGraphPill();
		syncDelegations();
		renderTodos();
		// The snapshot is authoritative about what runs: an idle one drops a session id left over from
		// a turn whose end this guest never saw.
		runningSession = state.running ? state.runningSessionId || runningSession : null;
		setRunning(Boolean(state.running));
	}

	/** The pending or reviewed changes above the composer: a collapsible file list, Cursor-style. */
	let changesOpen = true;
	let pendingChanges = [];
	let reviewedChanges = [];

	function renderChanges(files?: any, reviewed?: any) {
		pendingChanges = Array.isArray(files) ? files : [];
		reviewedChanges = Array.isArray(reviewed) ? reviewed : [];
		// Nothing waiting on a decision: keep the files that were reviewed on screen, in a list that
		// carries no Keep/Undo. As soon as something is pending again, that list is the whole story.
		const showingReviewed = pendingChanges.length === 0 && reviewedChanges.length > 0;
		const items = showingReviewed ? reviewedChanges.map((path?: any) => ({ path, reviewed: true })) : pendingChanges;
		if (!items.length) {
			changesPanel.hidden = true;
			editor.classList.remove('has-changes');
			changesTitle.textContent = '';
			changesList.innerHTML = '';
			return;
		}
		changesPanel.hidden = false;
		editor.classList.add('has-changes');
		changesTitle.textContent =
			items.length + (items.length === 1 ? ' File' : ' Files') + (showingReviewed ? ' reviewed' : '');
		changesActions.hidden = showingReviewed;
		changesToggle.textContent = changesOpen ? '▾' : '▸';
		changesToggle.setAttribute('aria-expanded', String(changesOpen));
		changesToggle.dataset.tip = changesOpen ? 'Collapse the changed files' : 'Expand the changed files';
		changesList.hidden = !changesOpen;
		changesList.innerHTML = '';
		for (const file of items) {
			const row = document.createElement('button');
			row.type = 'button';
			row.className = 'change-file';
			row.dataset.path = file.path;
			if (file.reviewed) {
				row.dataset.tip = file.path + ' — reviewed; click to open it';
				row.innerHTML =
					'<span class="change-kind reviewed">✓</span><span class="change-path">' +
					esc(file.path) +
					'</span><span class="change-stats muted">Reviewed</span>';
			} else {
				const flags = [file.changedOutside ? 'changed outside the agent' : '', file.dirty ? 'unsaved in editor' : ''].filter(Boolean);
				row.dataset.tip = flags.length ? file.path + ' — ' + flags.join(' · ') : file.path;
				const kind = file.deleted ? 'D' : file.created ? 'A' : 'M';
				const stats = [];
				if (file.additions) {
					stats.push('<span class="stat-add">+' + file.additions + '</span>');
				}
				if (file.deletions) {
					stats.push('<span class="stat-del">−' + file.deletions + '</span>');
				}
				row.innerHTML =
					'<span class="change-kind ' +
					(file.deleted ? 'deleted' : file.created ? 'created' : 'changed') +
					'">' +
					kind +
					'</span><span class="change-path">' +
					esc(file.path) +
					'</span><span class="change-stats">' +
					(stats.join('') || '<span class="muted">no line changes</span>') +
					'</span>';
			}
			row.addEventListener('click', () => post({ type: 'openFile', path: file.path }));
			changesList.appendChild(row);
		}
	}

	/** The most active state across the graph, for the pill's dot. */
	function taskGraphStatus(nodes?: any) {
		if (nodes.some((task?: any) => task.status === 'rejected')) {
			return 'rejected';
		}
		if (nodes.some((task?: any) => task.status === 'running')) {
			return 'running';
		}
		if (nodes.some((task?: any) => task.status === 'verifying')) {
			return 'verifying';
		}
		if (nodes.some((task?: any) => task.status === 'paused' || task.status === 'interrupted')) {
			return 'paused';
		}
		return nodes.length && nodes.every((task?: any) => task.status === 'accepted') ? 'accepted' : 'pending';
	}

	/** The composer pill that opens the Task Graph; hidden until the chat has a graph. */
	function renderTaskGraphPill() {
		const wrap = $('task-graph-wrap');
		if (!wrap) {
			return;
		}
		const board = state && state.taskBoard;
		const list = board && Array.isArray(board.nodes) ? board.nodes : [];
		wrap.hidden = !list.length;
		if (!list.length) {
			return;
		}
		const accepted = (board.counts && board.counts.accepted) || 0;
		const count = $('task-graph-count');
		if (count) {
			count.textContent = accepted + '/' + list.length;
		}
		const dot = $('task-graph-dot');
		if (dot) {
			dot.dataset.status = taskGraphStatus(list);
		}
		const live = list.filter(taskLive).length;
		const button = $('task-graph-pill');
		if (button) {
			button.dataset.tip =
				'Open the Task Graph — ' +
				(live ? live + ' running · ' : '') +
				accepted +
				'/' +
				list.length +
				' accepted';
			button.setAttribute(
				'aria-label',
				'Open the Task Graph (' + (live ? live + ' running, ' : '') + accepted + ' of ' + list.length + ' tasks accepted)',
			);
		}
	}

	// The footer list folds like the changes panel. The preference is best effort: a webview whose
	// storage refuses to answer must never hide a non-empty list, so the fallback is open.
	const TODOS_FOLDED_KEY = 'comonad.todos.folded';
	let todosOpen = true;
	try {
		todosOpen = localStorage.getItem(TODOS_FOLDED_KEY) !== '1';
	} catch {
		// No storage in this webview: leave the list open.
	}

	function renderTodos() {
		const list = (state && state.todos) || [];
		if (!list.length) {
			todosEl.hidden = true;
			todosNew.hidden = true;
			todosList.innerHTML = '';
			return;
		}
		const done = list.filter((todo?: any) => todo.status === 'completed').length;
		const glyph = (status?: any) => (status === 'completed' ? '✔' : status === 'in_progress' ? '◐' : '○');
		todosEl.hidden = false;
		todosNew.hidden = false;
		todosNew.disabled = Boolean(state && state.running);
		todosTitle.textContent = 'Todos ' + done + '/' + list.length;
		todosChevron.textContent = todosOpen ? '▾' : '▸';
		todosToggle.setAttribute('aria-expanded', String(todosOpen));
		todosToggle.dataset.tip = todosOpen ? 'Collapse the todo list' : 'Expand the todo list';
		todosList.hidden = !todosOpen;
		// Only the chips are rebuilt: the toggle stays the same node, so a state push cannot take
		// the focus away from the reader's keyboard.
		todosList.innerHTML = list
			.map(
				(todo?: any) =>
					'<span class="todo ' +
					esc(todo.status) +
					'" data-tip="' +
					esc(todo.text) +
					'">' +
					glyph(todo.status) +
					' ' +
					esc(oneLine(todo.text, 120)) +
					'</span>',
			)
			.join('');
	}

	/* ------------------------------------------------------------------ inbound messages */

	/**
	 * A stream message belongs to one chat. A turn keeps running after the reader switches chats,
	 * so its late text, tools and notices must not be applied to the chat now on screen.
	 */
	function foreignSession(message?: any) {
		return Boolean(
			message.sessionId &&
			state &&
			state.sessionId &&
			message.sessionId !== state.sessionId
		);
	}

	window.addEventListener('message', (event?: any) => {
		const message = event.data as ChatHostMessage;
		switch (message.type) {
			case 'state':
				state = message;
				renderState();
				// A plugin mounting or a command file changing repaints the open `/` or `$` menu in place.
				if (mention && (mention.mode === 'command' || mention.mode === 'skill')) {
					mention.items = mention.mode === 'command' ? commandRows(mention.query) : skillRows(mention.query);
					renderMention();
				}
				break;
			case 'status':
				// One model round trip finished: the host sends the line alone, so the transcript
				// and the rest of the snapshot are not rebuilt mid-turn.
				if (state && message.sessionId === state.sessionId) {
					state.card = message.card || null;
					renderContextRing();
				}
				break;
			case 'models':
				// The list travels on its own message so a slow endpoint never delays the state above.
				modelState.models = Array.isArray(message.models) ? message.models : [];
				modelState.setup = Array.isArray(message.setup) ? message.setup : [];
				// The state above only names the pick; the list carries the display name it now has.
				{
					const current = modelState.models.find((item?: any) => item && item.id === modelState.model);
					if (current) {
						modelState.modelLabel = current.label || current.modelId || modelState.model;
						updateModelPill();
						if (!modelPill.menu.hidden) {
							renderModelMenu();
						}
					}
				}
				// Open pickers read the list live: relabel the plan cards and refill a flyout on screen.
				syncPlanCards();
				if (flyoutPage === 'model' && !modelFlyout.hidden) {
					if (modelSearch && modelSearch.contains(document.activeElement)) {
						renderModelList();
					} else {
						fillFlyout('model');
					}
				}
				break;
			case 'toggleHistory':
				// The title-bar icon (comonad.toggleHistory) flips the chat list.
				chatsOpen = !chatsOpen;
				renderChats();
				break;
			case 'changes':
				renderChanges(message.files || [], message.reviewed || []);
				break;
			case 'task-board':
				if (state) {
					state.taskBoard = message.board || null;
					renderTaskGraphPill();
					syncDelegations();
					if (deleteMode && taskWorkInFlight()) {
						exitDeleteMode();
					}
				}
				break;
			case 'delete-mode':
				startDeleteMode(null);
				break;
			case 'delete-cancelled':
				if (deleteMode) {
					deleteMode.busy = false;
					updateDeleteBar();
				}
				break;
			case 'delete-done':
				exitDeleteMode();
				break;
			case 'turns':
				if (foreignSession(message)) {
					break;
				}
				if (message.prepend) {
					prependTurns(message);
				} else {
					const id = String(message.sessionId || '');
					if (id) {
						// The host persists the quiet history on the session; a reload, a chat switch or a
						// hidden view gets it back with the transcript, not from this webview's memory alone.
						// An empty array is authoritative too: dismissing every card must survive a reload.
						quietReplies.set(id, Array.isArray(message.quietReplies) ? message.quietReplies : []);
					}
					renderTurns(
						message.turns || [],
						message.sessionId,
						message.summary,
						{
							firstTurnIndex: message.firstTurnIndex,
							totalTurns: message.totalTurns,
							hasMore: message.hasMore === true,
						},
						message.running === true,
					);
				}
				break;
			case 'summary':
				if (foreignSession(message)) {
					break;
				}
				updateSummary(message.summary);
				break;
			case 'search':
				// Only the surface that asked renders these hits.
				if (message.query === searchQuery) {
					searchHits = { query: message.query, items: message.items || [] };
					renderChats();
				}
				break;
			case 'mentionResults': {
				if (!mention || mention.mode === 'categories') {
					break;
				}
				if (Number(message.id) !== mention.id || message.kind !== mention.mode || String(message.query ?? '') !== mention.query) {
					break;
				}
				mention.items = Array.isArray(message.items) ? message.items : [];
				mention.hint = typeof message.hint === 'string' ? message.hint : '';
				mention.active = mention.items.length ? 0 : -1;
				renderMention();
				if (mention && mention.autoAccept && mention.items.length === 1) {
					acceptMention(mention.items[0]);
				}
				if (mention) {
					mention.autoAccept = false;
				}
				break;
			}
			case 'command':
				if (foreignSession(message)) {
					break;
				}
				addCommand(message.text);
				break;
			case 'notice':
				if (foreignSession(message)) {
					break;
				}
				addNotice(message.text);
				break;
			case 'quiet-reply': {
				// The reply belongs to the chat that asked, which may no longer be the one on screen.
				const id = typeof message.sessionId === 'string' && message.sessionId
					? message.sessionId
					: (state && state.sessionId) || '';
				const replyId = typeof message.id === 'string' ? message.id : '';
				if (id && replyId) {
					// The host accumulated the turn's thoughts and calls, so a reload or a hidden view
					// still gets the process; the bubble harvest is only the fallback.
					const steps = Array.isArray(message.steps) && message.steps.length
						? message.steps
						: pendingQuiet.get(id);
					pendingQuiet.delete(id);
					// A `turns` payload may already carry this card (the host persisted it first): replace
					// by id instead of drawing a duplicate.
					const list = quietReplies.get(id) || [];
					quietReplies.set(id, [
						...list.filter((entry?: any) => entry.id !== replyId),
						// The anchor rides with the reply: the card keeps its place even before the next
						// `turns` payload replaces this map with the host's copy.
						{ id: replyId, anchor: Number(message.anchor), text: String(message.text || '(no reply)'), steps },
					]);
					if (!state || id === state.sessionId) {
						renderQuietReplies(id);
					}
				}
				break;
			}
			case 'quiet-dismissed': {
				// Another panel (or this one's host round trip) deleted one persisted card.
				const id = typeof message.sessionId === 'string' ? message.sessionId : '';
				const replyId = typeof message.id === 'string' ? message.id : '';
				if (id && replyId) {
					const list = quietReplies.get(id) || [];
					quietReplies.set(id, list.filter((entry?: any) => entry.id !== replyId));
					if (!state || id === state.sessionId) {
						renderQuietReplies(id);
					}
				}
				break;
			}
			case 'compaction':
				// The card belongs to the turn that folded; another chat's late fold is ignored.
				if (foreignSession(message)) {
					break;
				}
				appendCompaction(message);
				break;
			case 'turn-start':
				if (foreignSession(message)) {
					break;
				}
				acceptPendingSend();
				runningSession = message.sessionId || runningSession;
				setRunning(true);
				beginTurn(message);
				break;
			case 'send-refused':
				refusePendingSend(message);
				break;
			case 'turn-resume': {
				if (foreignSession(message)) {
					break;
				}
				runningSession = message.sessionId || runningSession;
				setRunning(true);
				// A resumed turn is the same turn: keep appending its steps to the last one.
				const turn = turns.length ? turns[turns.length - 1] : null;
				if (turn) {
					turn.sessionId = turn.sessionId || message.sessionId;
					resumeLive(turn);
				}
				break;
			}
			case 'text':
				if (foreignSession(message)) {
					break;
				}
				// A draft turn is being written into the composer, not into the transcript: the text
				// grows at the end, and its end stays in view.
				if (draft) {
					composer.appendText(message.text || '');
					// A streamed chunk ending in `@` is not a picker gesture: the user is watching an
					// impersonation, not typing. The old direct value write never opened the menu.
					closeMention();
				} else {
					appendText(message.text);
				}
				break;
			case 'draft':
				if (foreignSession(message)) {
					break;
				}
				// The finished impersonation (or a refused prompt) as one document, so nothing depends on
				// how it streamed, with the caret where you edit it before sending. Its picks arrive as
				// the spans that place them; a host without spans still gets pills located from the text.
				// A refusal can arrive after the user has already typed a new prompt: that text is newer
				// than the draft and is left alone.
				if (!composer.isEmpty() && composer.getText() !== String(message.text || '')) {
					composer.focus();
					break;
				}
				composer.setDocument(
					message.text || '',
					Array.isArray(message.referenceSpans) && message.referenceSpans.length
						? message.referenceSpans
						: spansFromReferences(message.text, message.references),
				);
				// Writing a document is not typing: an `@` it happens to end with opens nothing.
				closeMention();
				composer.scrollToEnd();
				composer.focus();
				break;
			case 'reasoning':
				if (foreignSession(message)) {
					break;
				}
				appendReasoning(message.text);
				break;
			case 'tool-start':
				if (foreignSession(message)) {
					break;
				}
				toolStart(message);
				break;
			case 'attachments':
				if (foreignSession(message)) {
					break;
				}
				if (live) {
					live.turn.promptAttachments = Array.isArray(message.attachments) ? message.attachments : [];
					// Images arrive with the resolved set, after the bubble exists: the thumbnail strip has
					// to be rebuilt here or an image pick would only appear after a reload.
					const bubble = live.turn._bubble;
					if (bubble) {
						const oldThumbs = bubble.querySelector('.thumbs');
						if (oldThumbs) {
							oldThumbs.remove();
						}
						const thumbs = imageThumbs(live.turn.promptAttachments);
						if (thumbs) {
							bubble.insertBefore(thumbs, bubble.querySelector('.refs'));
						}
					}
					renderPromptAttachments(live.turn);
				}
				break;
			case 'tool-result':
				if (foreignSession(message)) {
					break;
				}
				toolResult(message);
				break;
			case 'subagent-start': {
				if (foreignSession(message)) {
					break;
				}
				// The child exists while its call is still running: the live card gains its link now.
				const step = toolCards.get(message.callId);
				if (step) {
					step.subagentId = message.id;
					step.subagentName = message.name;
					const card = step._card;
					if (card) {
						step._open = (step._details && step._details.open) || step._open === true;
						card.replaceWith(toolCard(step));
						syncDelegations();
					}
				} else {
					attachSubagentLink(message.callId, message.id);
				}
				break;
			}
			case 'subagent-open':
				// A webview reload reopens the overlay it had; this is the one unsolicited open.
				subagentWanted = message.id;
				renderSubagentTurns(message);
				break;
			case 'subagent':
				renderSubagentTurns(message);
				break;
			case 'subagent-children':
				// A sibling started or finished: only the chip row moves, never the transcript.
				if (subagentView && message.id === subagentView.id) {
					subagentView.task = message.task;
					subagentView.children = Array.isArray(message.children) ? message.children : [];
					renderSubagentChildren(subagentView);
				}
				break;
			case 'task-graph':
				renderTaskGraph(message);
				break;
			case 'attachment':
				attachmentReply(message);
				break;
			case 'approval':
				approval(message);
				break;
			case 'approval-withdraw':
				withdrawApprovals(message.ids);
				break;
			case 'question':
				question(message);
				break;
			case 'question-withdraw':
				withdrawQuestions(message.ids);
				break;
			case 'stop-ack':
				if (message.ok === false) {
					if (message.running === true) {
						// The host still owns a turn that is already aborting: its turn-end settles this.
						break;
					}
					// Nothing was running where Stop was sent: this guest lost the turn-end (a hidden
					// panel receives no messages). Clear the stale flag and repaint from the host's
					// transcript, which has what the live stream missed.
					runningSession = null;
					draft = false;
					setRunning(false);
					addNotice('Nothing to stop — the turn already ended.');
					requestResync(true);
				}
				break;
			case 'turn-end': {
				// The panel may have switched chats mid-turn; only settle the turn it belongs to.
				if (foreignSession(message)) {
					return;
				}
				// A live turn drawn from a transcript older than this field has no chat id: it can only
				// be the one this turn-end settles, so it must not be skipped.
				const mine = !live || !message.sessionId || !live.turn.sessionId || message.sessionId === live.turn.sessionId;
				setRunning(false);
				runningSession = null;
				// Anything still unanswered in the DOM belongs to the turn that just ended.
				for (const card of document.querySelectorAll('.approval:not(.answered):not(.withdrawn)')) {
					card.classList.add('withdrawn');
					for (const button of card.querySelectorAll('button')) {
						button.disabled = true;
					}
				}
				withdrawQuestions(
					[...document.querySelectorAll('.question:not(.answered):not(.withdrawn)')].map((card?: any) => card.dataset.id),
				);
				if (mine) {
					draft = false;
					// A quiet turn never existed in the transcript: take its bubble out and leave the
					// transcript alone — `endTurn` would ask for a resync that erased the reply card.
					if (message.quiet === true) {
						dropQuietTurn();
					} else {
						endTurn(message);
					}
				}
				break;
			}
			case 'addReference':
				// Cmd+L (or a pick made before the panel loaded): the pill goes in at the caret.
				insertComposerReference(message);
				break;
			case 'focus':
				composer.focus();
				break;
		}
		scroll();
	});

	/* ------------------------------------------------------------------ composer picker */

	// One floating list serves both the `@` reference picker and the `/` command menu: only one can
	// be open, and the arrow, Tab, Enter and Escape keys mean the same thing in both.

	const MENTION_CATEGORIES = [
		{ kind: 'mode', mode: 'file', label: 'Files', description: 'Search workspace files' },
		{ kind: 'mode', mode: 'folder', label: 'Folders', description: 'Search workspace folders' },
		{ kind: 'mode', mode: 'symbol', label: 'Symbols', description: 'Search code symbols' },
		{ kind: 'mode', mode: 'selection', label: 'Current selection', description: 'Use the code selected in the editor' },
	];

	const PICKER_LABELS = { command: 'Commands', skill: 'Skills', file: 'Files', folder: 'Folders', symbol: 'Symbols', selection: 'Selection' };
	const PICKER_ICONS = { mode: '›', selection: '↔', skill: '$', file: 'F', folder: 'D', symbol: 'S' };
	const PICKER_EMPTY = { command: 'No matching commands', skill: 'No matching skills', symbol: 'Type to search symbols' };

	/**
	 * The `/` menu's rows. Commands arrive with `state`, so filtering is local: the list is small and
	 * the menu must answer at typing speed. Prefix matches rank above substring matches.
	 */
	function commandRows(query?: any) {
		const commands = state && Array.isArray(state.commands) ? state.commands : [];
		const needle = query.toLowerCase();
		const matches = needle ? commands.filter((command?: any) => command.name.toLowerCase().includes(needle)) : commands;
		const prefix = needle ? matches.filter((command?: any) => command.name.toLowerCase().startsWith(needle)) : [];
		const rest = needle ? matches.filter((command?: any) => !command.name.toLowerCase().startsWith(needle)) : matches;
		return [...prefix, ...rest].slice(0, 50).map((command?: any) => ({
			kind: 'command',
			name: command.name,
			label: '/' + command.name,
			description: [command.hint, command.description || (command.custom ? 'Custom command' : '')].filter(Boolean).join(' · '),
			// The completion the picker writes into the composer: a command is text, not a reference.
			notation: '/' + command.name,
		}));
	}

	/**
	 * The `$` menu's rows. Skills arrive with `state`, so filtering is local like the command menu's:
	 * prefix matches rank above substring matches. The row completes to the name that names exactly
	 * one skill — a bare name several sources share is written `source:name`, or the mention would
	 * expand to an ambiguity notice instead of a load.
	 */
	function skillRows(query?: any) {
		const skills = state && Array.isArray(state.skills) ? state.skills : [];
		const needle = query.toLowerCase();
		const matches = needle ? skills.filter((skill?: any) => skill.name.toLowerCase().includes(needle)) : skills;
		const prefix = needle ? matches.filter((skill?: any) => skill.name.toLowerCase().startsWith(needle)) : [];
		const rest = needle ? matches.filter((skill?: any) => !skill.name.toLowerCase().startsWith(needle)) : matches;
		return [...prefix, ...rest].slice(0, 50).map((skill?: any) => {
			const insert = skills.filter((other?: any) => other.name === skill.name).length === 1 ? skill.name : skill.source + ':' + skill.name;
			return {
				kind: 'skill',
				name: skill.name,
				label: '$' + insert,
				description: [skill.source + ' · ' + skill.scope, skill.description].filter(Boolean).join(' · '),
				// The pick the composer turns into a pill: the same insert the notation names — a
				// bare name that names one skill, `source:name` when several share the name.
				reference: { kind: 'skill', path: insert },
				notation: '$' + insert,
			};
		});
	}

	/** The full-width ASCII a Chinese IME can produce, folded to what the host matches. */
	function halfWidth(text?: any) {
		return String(text ?? '')
			.replace(/[！-～]/g, (char?: any) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
			.replace(/　/g, ' ');
	}

	/** A prose mark ends the query; brackets stay, since a path can contain them. */
	const MENTION_QUERY_END = /[，。；：！？、,;!?…]/;
	/** A mark that follows a completed command needs no space before it. */
	const COMMAND_SUFFIX_PUNCT = /^[.,;:!?，。；：！？、…)\]}）】》」』]/;

	function closeMention() {
		if (!mention) {
			return;
		}
		clearTimeout(mention.timer);
		mention.id += 1;
		mention = null;
		mentionEl.hidden = true;
		mentionHead.hidden = true;
		mentionList.innerHTML = '';
	}

	/** Closes the picker because the reader asked, remembering the run so typing does not reopen it. */
	function dismissMention() {
		if (mention) {
			mentionDismissed = {
				start: mention.start,
				kind: mention.mode === 'command' || mention.mode === 'skill' ? mention.mode : 'mention',
			};
		}
		closeMention();
	}

	function mentionRows() {
		return mention ? (mention.mode === 'categories' ? MENTION_CATEGORIES : mention.items) : [];
	}

	function renderMention() {
		if (!mention) {
			mentionEl.hidden = true;
			return;
		}
		mentionEl.hidden = false;
		mentionHead.hidden = mention.mode === 'categories';
		if (mention.mode !== 'categories') {
			mentionHead.textContent = PICKER_LABELS[mention.mode] + (mention.query ? ' · ' + mention.query : '');
		}
		mentionList.innerHTML = '';
		const rows = mentionRows();
		if (!rows.length) {
			const empty = document.createElement('div');
			empty.className = 'mention-hint';
			const waiting = mention.mode === 'command' && !state ? 'Commands are still loading…' : PICKER_EMPTY[mention.mode];
			empty.textContent = mention.hint || waiting || 'No matches';
			mentionList.appendChild(empty);
			return;
		}
		mention.active = Math.max(0, Math.min(mention.active, rows.length - 1));
		rows.forEach((item?: any, index?: any) => {
			const row = document.createElement('button');
			row.type = 'button';
			row.className = 'mention-row' + (index === mention.active ? ' active' : '');
			row.setAttribute('role', 'option');
			row.setAttribute('aria-selected', String(index === mention.active));
			// A command's label already starts with `/`; it needs no icon column.
			if (item.kind !== 'command') {
				const icon = document.createElement('span');
				icon.className = 'mention-icon';
				icon.textContent = PICKER_ICONS[item.kind] || 'S';
				row.append(icon);
			}
			const label = document.createElement('span');
			label.className = 'mention-label';
			label.textContent = item.label;
			const detail = document.createElement('span');
			detail.className = 'mention-detail';
			detail.textContent = item.description || '';
			row.append(label, detail);
			// The full row hovers: a label the width clamped is still readable in full.
			row.title = item.label + '\n' + (item.description || '');
			row.addEventListener('mousedown', (event?: any) => event.preventDefault());
			row.addEventListener('mouseenter', () => {
				if (!mention) {
					return;
				}
				mention.active = index;
				for (const other of mentionList.querySelectorAll('.mention-row')) {
					other.classList.toggle('active', other === row);
					other.setAttribute('aria-selected', String(other === row));
				}
			});
			row.addEventListener('click', () => acceptMention(item));
			mentionList.appendChild(row);
		});
		const active = mentionList.querySelector('.mention-row.active');
		if (active) {
			active.scrollIntoView({ block: 'nearest' });
		}
	}

	function requestMention(immediate?: any) {
		if (!mention || mention.mode === 'categories' || mention.mode === 'command' || mention.mode === 'skill' || mention.composing) {
			return;
		}
		clearTimeout(mention.timer);
		const send = () => {
			if (!mention || mention.mode === 'categories' || mention.mode === 'command' || mention.mode === 'skill') {
				return;
			}
			mention.id += 1;
			post({ type: 'mentionQuery', id: mention.id, kind: mention.mode, query: mention.query });
		};
		if (immediate) {
			send();
		} else {
			mention.timer = setTimeout(send, 120);
		}
	}

	/**
	 * The picker's state from the composer's query. A `null` query closes it; `/…` fills the command
	 * menu and `$…` the skill menu from `state`; `@…` derives the mode from what was typed after the
	 * trigger. The query's offsets are the range a pick replaces, so the editor is the only authority
	 * on where it is.
	 */
	function applyQuery(query?: any) {
		if (!query) {
			// The run ended (a space, a new line, a pick): a later trigger is a new one.
			mentionDismissed = null;
			closeMention();
			return;
		}
		const local = query.kind === 'command' || query.kind === 'skill';
		if (mentionDismissed) {
			// The same run the reader closed: stay closed until they type a new trigger or move out.
			if (mentionDismissed.start === query.start && mentionDismissed.kind === query.kind) {
				return;
			}
			mentionDismissed = null;
		}
		if (!mention) {
			openMention(local ? query.kind : 'categories', query.start, query.end);
		}
		if (!mention) {
			return;
		}
		mention.start = query.start;
		mention.end = query.end;
		// Cut at the first prose mark before folding: folding would turn `：` into `:` and lose the
		// difference between a Chinese comma after a note name and a real range/symbol colon.
		const original = String(query.text ?? '');
		const cut = original.search(MENTION_QUERY_END);
		const raw = halfWidth(cut < 0 ? original : original.slice(0, cut));
		if (local) {
			// Commands and skills are in `state`: filter here, and never ask the host for a row it
			// already sent.
			const changed = raw !== mention.query || mention.mode !== query.kind;
			mention.mode = query.kind;
			mention.query = raw;
			mention.items = query.kind === 'command' ? commandRows(raw) : skillRows(raw);
			if (changed) {
				mention.active = 0;
				mention.hint = '';
			}
			renderMention();
			return;
		}
		if (mention.mode === 'command' || mention.mode === 'skill') {
			mention.mode = 'categories';
		}
		if (!raw) {
			mention.mode = 'categories';
			mention.query = '';
			mention.items = [];
			mention.hint = '';
			mention.active = 0;
			renderMention();
			return;
		}
		if (raw.startsWith('"') || raw.startsWith('symbol:"')) {
			// A path being typed by hand in Cursor's quoted form: the picker has nothing to add.
			closeMention();
			return;
		}
		let mode = mention.mode;
		let text = raw;
		if (raw.startsWith('symbol:')) {
			mode = 'symbol';
			text = raw.slice('symbol:'.length);
		} else if (mode === 'categories') {
			if (raw.endsWith('/')) {
				mode = 'folder';
				text = raw.slice(0, -1);
			} else {
				mode = 'file';
			}
		} else if (mode === 'symbol') {
			text = raw.startsWith('symbol:') ? raw.slice('symbol:'.length) : raw;
		}
		if (mode === 'selection') {
			text = '';
		}
		if (mode === 'folder' && text.endsWith('/')) {
			text = text.slice(0, -1);
		}
		const changed = mode !== mention.mode || text !== mention.query;
		mention.mode = mode;
		mention.query = text;
		if (changed) {
			mention.active = 0;
			mention.hint = '';
		}
		renderMention();
		if (changed) {
			requestMention(false);
		}
	}

	function openMention(mode?: any, start?: any, end?: any) {
		closeMention();
		mention = {
			mode,
			query: '',
			start,
			caret: end,
			end,
			items: mode === 'command' ? commandRows('') : mode === 'skill' ? skillRows('') : [],
			hint: '',
			active: 0,
			id: 0,
			timer: 0,
			composing: false,
			autoAccept: false,
		};
		renderMention();
	}

	function acceptMention(item?: any) {
		if (!mention) {
			return;
		}
		if (item.kind === 'mode') {
			mention.mode = item.mode;
			mention.query = '';
			mention.items = [];
			mention.hint = '';
			mention.active = 0;
			mention.autoAccept = item.mode === 'selection';
			renderMention();
			requestMention(true);
			return;
		}
		if (item.kind === 'command') {
			// A command is text, not a reference: completing it writes its notation into the text. A
			// mark that follows needs no space before it, so the completion stays inside the sentence.
			const after = composer.getText().slice(mention.end);
			const suffix = /^\s/.test(after) || COMMAND_SUFFIX_PUNCT.test(after) ? '' : ' ';
			composer.replaceQuery(item.notation + suffix);
			closeMention();
			composer.focus();
			return;
		}
		// A pick becomes a pill inside the text, where the query was typed: the structured request is
		// its identity, the notation is what the prompt says, and the span is where it sits.
		if (!referenceIsValid(item.reference)) {
			// The row could not become a pick: the query stays exactly as the user typed it.
			closeMention();
			composer.focus();
			return;
		}
		const key = referenceKey(item.reference);
		const kept = composer.getReferences();
		if (!kept.some((reference?: any) => referenceKey(reference) === key) && kept.length >= MAX_COMPOSER_REFS) {
			addNotice('Only ' + MAX_COMPOSER_REFS + ' references can be added to one message.');
			closeMention();
			composer.focus();
			return;
		}
		composer.insertReference(item.reference, item.notation || referenceNotation(item.reference));
		closeMention();
		composer.focus();
	}

	function mentionKey(event?: any) {
		if (!mention || event.isComposing || event.keyCode === 229) {
			return false;
		}
		const rows = mentionRows();
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			dismissMention();
			return true;
		}
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			// The menu owns the arrows even while it has no rows: moving the caret would close it.
			event.preventDefault();
			if (rows.length) {
				const delta = event.key === 'ArrowDown' ? 1 : -1;
				mention.active = (mention.active + delta + rows.length) % rows.length;
				renderMention();
			}
			return true;
		}
		if (event.key === 'Enter' || event.key === 'Tab') {
			if (!rows.length) {
				closeMention();
				return false;
			}
			const row = rows[Math.max(0, Math.min(mention.active, rows.length - 1))];
			// Enter on the exact command name runs it: completing `/help` again would make the user
			// press Enter twice for the command they already typed. A skill is different — it only
			// loads as a pill, so Enter always accepts the row instead of sending raw text.
			const exact =
				mention.mode === 'command' &&
				(row.name.toLowerCase() === mention.query.toLowerCase() ||
					(row.notation ? row.notation.slice(1) : row.name).toLowerCase() === mention.query.toLowerCase());
			if (event.key === 'Enter' && exact) {
				closeMention();
				return false;
			}
			event.preventDefault();
			acceptMention(row);
			return true;
		}
		return false;
	}

	/**
	 * The keys the composer asks this page about first: the picker consumes its own arrows, Tab,
	 * Enter and Escape, and Shift+Enter closes it and inserts the newline the editor owns.
	 */
	function composerKey(event?: any) {
		if (mention && event.key === 'Enter' && event.shiftKey) {
			closeMention();
			return false;
		}
		mentionKey(event);
		return event.defaultPrevented;
	}

	/**
	 * A prompt body is the text with its picks painted where the composer wrote them: every slice is
	 * escaped on its own, so a notation is never read as markup, and a line break only ever exists
	 * between pills.
	 */
	function renderPromptHtml(text?: any, spans?: any) {
		const body = String(text ?? '');
		const pills = validPromptSpans(body, spans);
		let html = '';
		let at = 0;
		for (const span of pills) {
			html += esc(body.slice(at, span.start)).replace(/\n/g, '<br/>');
			html += promptPillHtml(span.request, body.slice(span.start, span.end));
			at = span.end;
		}
		return html + esc(body.slice(at)).replace(/\n/g, '<br/>');
	}

	/** One pill in a prompt body: the notation, plus whatever the pick can open. */
	function promptPillHtml(reference?: any, notation?: any) {
		const range = reference.kind === 'file' && reference.range ? reference.range : undefined;
		const target =
			reference.kind === 'skill'
				? ' data-ref-path="' + esc(reference.path) + '" data-ref-kind="skill"'
				: reference.kind === 'file' || reference.kind === 'symbol'
					? ' data-ref-path="' +
						esc(reference.path) +
						'"' +
						(range ? ' data-ref-start="' + range.start + '" data-ref-end="' + range.end + '"' : '')
					: '';
		// A folder pill has no target: it names what the pick was, and the picker already opened it.
		const link = target ? ' role="link" tabindex="0"' : '';
		return (
			'<span class="ref-inline"' +
			target +
			link +
			' data-ref-key="' +
			esc(referenceKey(reference)) +
			'" title="' +
			esc(notation) +
			'">' +
			esc(notation) +
			'</span>'
		);
	}

	/* ------------------------------------------------------------------ composer pastes */

	// A long paste stays out of the prompt: a pasted block makes every later key slower, and the model
	// reads it as material, not as instructions. The block becomes a chip above the input and travels
	// as a user note attachment; the transcript draws its name, not the whole text.
	const PASTE_CHIP_CHARS = 20_000;
	/** What one paste may carry. The kernel bounds a stored text attachment at the same size. */
	const MAX_PASTE_CHARS = 200_000;
	const MAX_COMPOSER_PASTES = 6;
	const composerPastes = [];
	let pasteSeq = 0;

	function renderComposerPastes() {
		composerPastesEl.innerHTML = '';
		composerPastesEl.hidden = composerPastes.length === 0;
		composerPastes.forEach((paste?: any, index?: any) => {
			const chip = document.createElement('div');
			chip.className = 'composer-paste';
			const label = document.createElement('span');
			label.className = 'composer-paste-label';
			const kept = paste.text.length.toLocaleString();
			const size = paste.original ? kept + ' of ' + paste.original.toLocaleString() : kept;
			label.textContent = '📋 ' + paste.name + ' · ' + size + ' chars';
			label.title = paste.text.slice(0, 2_000);
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'composer-paste-remove';
			remove.textContent = '×';
			remove.title = 'Remove this pasted text';
			remove.addEventListener('click', () => {
				composerPastes.splice(index, 1);
				renderComposerPastes();
				composer.focus();
			});
			chip.append(label, remove);
			composerPastesEl.appendChild(chip);
		});
	}

	/** The bound leaves no half surrogate pair at the cut: a paste can end anywhere. */
	function clipPaste(text?: any) {
		const kept = text.slice(0, MAX_PASTE_CHARS);
		return /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
	}

	/** Keeps one long paste beside the prompt instead of inside it. */
	function addPastedText(text?: any) {
		const clipped = text.length > MAX_PASTE_CHARS;
		composerPastes.push({
			name: 'Pasted text ' + (++pasteSeq),
			text: clipped ? clipPaste(text) : text,
			original: clipped ? text.length : 0,
		});
		renderComposerPastes();
		if (clipped) {
			addNotice(
				'Pasted text is ' +
					text.length.toLocaleString() +
					' characters; only the first ' +
					MAX_PASTE_CHARS.toLocaleString() +
					' were attached.',
			);
		}
	}

	/** A paste this long leaves the text; a shorter one stays inline. Returns whether it was taken. */
	function interceptPastedText(text?: any) {
		if (text.length < PASTE_CHIP_CHARS) {
			return false;
		}
		if (composerPastes.length >= MAX_COMPOSER_PASTES) {
			// Let the paste keep the text rather than dropping what the reader brought.
			addNotice('Only ' + MAX_COMPOSER_PASTES + ' pasted texts can be added to one message.');
			return false;
		}
		addPastedText(text);
		composer.focus();
		return true;
	}

	/* ------------------------------------------------------------------ composer images */

	// The composer holds attachments locally as data URLs, shows them as chips, and sends them once.
	// The host stores the bytes and returns ids; the transcript then loads images back on demand.
	const MAX_COMPOSER_IMAGES = 6;
	const MAX_COMPOSER_BYTES = 4 * 1024 * 1024;
	const MAX_COMPOSER_DOCUMENT_BYTES = 20 * 1024 * 1024;
	const composerImages = [];
	const pendingReads = new Set();

	function renderComposerImages() {
		composerImagesEl.innerHTML = '';
		composerImagesEl.hidden = composerImages.length === 0;
		composerImages.forEach((attachment?: any, index?: any) => {
			const chip = document.createElement('div');
			chip.className = 'composer-image';
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'composer-image-remove';
			remove.textContent = '×';
			remove.title = 'Remove this attachment';
			remove.addEventListener('click', () => {
				composerImages.splice(index, 1);
				renderComposerImages();
				composer.focus();
			});
			if (attachment.kind === 'document') {
				const label = document.createElement('span');
				label.className = 'composer-doc';
				label.textContent = '📄 ' + (attachment.name || 'PDF');
				label.title = attachment.name || 'PDF';
				chip.append(label, remove);
			} else {
				const img = document.createElement('img');
				img.src = attachment.dataUrl;
				img.alt = attachment.name || 'image';
				img.title = attachment.name || 'image';
				chip.append(img, remove);
			}
			composerImagesEl.appendChild(chip);
		});
	}

	/* ------------------------------------------------------------------ composer references */

	// A pick is inline: the composer writes its notation into the text and remembers the span that
	// places it. `@` only opens the picker; only a pick is a reference. The host resolves the
	// structured request, and the transcript paints the same notation as a pill.

	const MAX_COMPOSER_REFS = 20;

	/** The identity the host builds for one pick: kind, path, line range and symbol. */
	function referenceKey(reference?: any) {
		const range = reference.range ? reference.range.start + '-' + reference.range.end : '';
		return [reference.kind, reference.path, range, reference.symbol ?? ''].join('|');
	}

	/** The notation the host's formatter writes: the same string a pill and a chip show. */
	function referenceNotation(reference?: any) {
		// A skill ref forbids spaces and quotes, so its notation is the sigil plus the bare ref.
		if (reference.kind === 'skill') {
			return '$' + reference.path;
		}
		const path = quoteReferencePath(String(reference.path || ''));
		if (reference.kind === 'symbol') {
			return '@symbol:' + path + ':' + (reference.symbol || '');
		}
		const range = reference.range
			? ':' + reference.range.start + (reference.range.end === reference.range.start ? '' : '-' + reference.range.end)
			: '';
		return '@' + path + (reference.kind === 'folder' ? '/' : '') + range;
	}

	/** A path a notation can read back: spaced, quoted or colon-bearing paths are quoted. */
	function quoteReferencePath(path?: any) {
		if (!/[\s":]/.test(path) && !path.startsWith('symbol:')) {
			return path;
		}
		return '"' + path.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
	}

	/** The glyph a chip leads with, so a folder and a symbol read apart at a glance. */
	function referenceGlyph(reference?: any) {
		// A skill needs no glyph: its notation already leads with the sigil.
		return reference.kind === 'skill' ? '' : reference.kind === 'folder' ? '📁 ' : reference.kind === 'symbol' ? 'ƒ ' : '';
	}

	function referenceIsValid(reference?: any) {
		if (!reference || typeof reference !== 'object') {
			return false;
		}
		if (typeof reference.path !== 'string' || !reference.path) {
			return false;
		}
		if (reference.kind !== 'file' && reference.kind !== 'folder' && reference.kind !== 'symbol' && reference.kind !== 'skill') {
			return false;
		}
		return reference.kind !== 'symbol' || Boolean(reference.symbol);
	}

	/** A composer chip from `{key, reference, notation}`, or from a bare request (a refusal, a draft). */
	function composerRefEntry(item?: any) {
		if (!item || typeof item !== 'object') {
			return null;
		}
		const reference = item.reference && typeof item.reference === 'object' ? item.reference : item;
		if (!referenceIsValid(reference)) {
			return null;
		}
		const clean: any = { kind: reference.kind, path: reference.path };
		if (reference.range && Number.isFinite(reference.range.start) && Number.isFinite(reference.range.end)) {
			clean.range = { start: reference.range.start, end: reference.range.end };
		}
		if (typeof reference.symbol === 'string' && reference.symbol) {
			clean.symbol = reference.symbol;
		}
		return {
			key: typeof item.key === 'string' && item.key ? item.key : referenceKey(clean),
			reference: clean,
			notation: typeof item.notation === 'string' && item.notation ? item.notation : referenceNotation(clean),
		};
	}

	/** One pick from the host (Cmd+L, a reference picked before the panel loaded): a pill at the caret. */
	function insertComposerReference(item?: any) {
		const entry = composerRefEntry(item);
		if (!entry) {
			return false;
		}
		if (composer.getReferences().some((reference?: any) => referenceKey(reference) === entry.key)) {
			composer.focus();
			return true;
		}
		if (composer.getReferences().length >= MAX_COMPOSER_REFS) {
			addNotice('Only ' + MAX_COMPOSER_REFS + ' references can be added to one message.');
			return false;
		}
		composer.insertReference(entry.reference, entry.notation);
		composer.focus();
		return true;
	}

	/**
	 * The spans a bare reference list implies: each notation is looked up in the text, left to right.
	 * A host that could not measure the spans (an older panel, a refused edit) still gets pills.
	 */
	function spansFromReferences(text?: any, references?: any) {
		const body = String(text ?? '');
		const spans = [];
		let at = 0;
		for (const item of Array.isArray(references) ? references : []) {
			const entry = composerRefEntry(item);
			if (!entry) {
				continue;
			}
			const start = body.indexOf(entry.notation, at);
			if (start < 0) {
				continue;
			}
			spans.push({ start, end: start + entry.notation.length, request: entry.reference });
			at = start + entry.notation.length;
		}
		return spans;
	}

	/** The picks a stored turn carried: one per request, and a request-less part by its form and path. */
	function referencesOfAttachments(parts?: any) {
		const references = [];
		const seen = new Set();
		let locked = false;
		for (const part of Array.isArray(parts) ? parts : []) {
			if (!part) {
				continue;
			}
			const reference = referenceOfPart(part, part.source || {});
			if (!reference) {
				// Only a reference can miss from the list; a paste or an image is not one.
				if (part.origin === 'reference') {
					locked = true;
				}
				continue;
			}
			const key = referenceKey(reference);
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			references.push(reference);
		}
		return { references, locked };
	}

	/** The pick one stored attachment came from: its request, or an older part's form and path. */
	function referenceOfPart(part?: any, source?: any) {
		const request = source.request;
		if (referenceIsValid(request)) {
			const reference: any = { kind: request.kind, path: request.path };
			if (request.range && Number.isFinite(request.range.start) && Number.isFinite(request.range.end)) {
				reference.range = { start: request.range.start, end: request.range.end };
			}
			if (request.symbol) {
				reference.symbol = request.symbol;
			}
			return reference;
		}
		if (typeof source.path !== 'string' || !source.path) {
			return null;
		}
		const form = part.form === 'folder' || part.form === 'symbol' ? part.form : part.form === 'file' ? 'file' : undefined;
		if (!form) {
			return null;
		}
		// A folder part's path keeps the slash its notation shows; the request does not carry it.
		const path = form === 'folder' ? source.path.replace(/\/+$/, '') : source.path;
		if (!path) {
			return null;
		}
		const reference: any = { kind: form, path };
		if (form !== 'folder' && source.range && source.range.unit === 'line') {
			reference.range = { start: source.range.start, end: source.range.end };
		}
		if (form === 'symbol' && typeof source.symbol === 'string' && source.symbol) {
			reference.symbol = source.symbol;
		}
		return referenceIsValid(reference) ? reference : null;
	}

	function isImageFile(file?: any) {
		if (!file) {
			return false;
		}
		const type = String(file.type || '').toLowerCase();
		const name = String(file.name || '');
		return /^image\/(png|jpeg|jpg|gif|webp)$/.test(type) || (!type && /\.(png|jpe?g|gif|webp)$/i.test(name));
	}

	function isPdfFile(file?: any) {
		if (!file) {
			return false;
		}
		const type = String(file.type || '').toLowerCase();
		const name = String(file.name || '');
		return type === 'application/pdf' || (!type && /\.pdf$/i.test(name));
	}

	const MAX_COMPOSER_SIDE = 1568;
	const MAX_COMPOSER_EDIT_BYTES = 1.5 * 1024 * 1024;

	function readDataUrl(file?: any) {
		return new Promise((resolve?: any, reject?: any) => {
			const reader = new FileReader();
			reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('empty read')));
			reader.onerror = () => reject(reader.error ?? new Error('read failed'));
			reader.readAsDataURL(file);
		});
	}

	/** A screenshot larger than the useful side is re-encoded once here, before it reaches the model. */
	function downscaled(dataUrl?: any) {
		return new Promise((resolve?: any) => {
			const image = new Image();
			image.onload = () => {
				const longest = Math.max(image.width, image.height);
				if ((longest <= MAX_COMPOSER_SIDE && dataUrl.length <= MAX_COMPOSER_EDIT_BYTES) || !longest) {
					resolve(dataUrl);
					return;
				}
				const scale = Math.min(1, MAX_COMPOSER_SIDE / longest);
				const width = Math.max(1, Math.round(image.width * scale));
				const height = Math.max(1, Math.round(image.height * scale));
				const canvas = document.createElement('canvas');
				canvas.width = width;
				canvas.height = height;
				const context = canvas.getContext('2d');
				if (!context) {
					resolve(dataUrl);
					return;
				}
				context.imageSmoothingQuality = 'high';
				context.drawImage(image, 0, 0, width, height);
				// WebP keeps screenshot text crisp at a fraction of PNG's size; Chromium always has it.
				const webp = canvas.toDataURL('image/webp', 0.92);
				resolve(webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.9));
			};
			image.onerror = () => resolve(dataUrl);
			image.src = dataUrl;
		});
	}

	function addAttachmentFile(file?: any) {
		const image = isImageFile(file);
		const pdf = isPdfFile(file);
		if (!image && !pdf) {
			return;
		}
		if (composerImages.length >= MAX_COMPOSER_IMAGES) {
			addNotice('Only ' + MAX_COMPOSER_IMAGES + ' attachments can be added to one message.');
			return;
		}
		if (image && file.size > MAX_COMPOSER_BYTES) {
			addNotice('An image is over the 4 MiB limit and was not attached.');
			return;
		}
		if (pdf && file.size > MAX_COMPOSER_DOCUMENT_BYTES) {
			addNotice('A PDF is over the 20 MiB limit and was not attached.');
			return;
		}
		const read = (async () => {
			try {
				const dataUrl = await readDataUrl(file);
				if (pdf) {
					composerImages.push({ kind: 'document', name: file.name || 'document.pdf', dataUrl });
				} else {
					const prepared: any = await downscaled(dataUrl);
					const name =
						prepared === dataUrl
							? file.name || 'image'
							: 'image.' + (prepared.startsWith('data:image/webp') ? 'webp' : 'jpg');
					composerImages.push({ kind: 'image', name, dataUrl: prepared });
				}
				renderComposerImages();
			} catch {
				addNotice(pdf ? 'A PDF could not be read.' : 'An image could not be read.');
			}
		})();
		pendingReads.add(read);
		read.finally(() => pendingReads.delete(read));
	}

	/* ------------------------------------------------------------------ inline composer */

	// The composer is CodeMirror behind `window.__comonadComposer`: its document is the prompt, and a
	// pick is a pill inside that text rather than a chip beside it. This page keeps the picker, the
	// menus and the protocol; the editor owns the caret, selection, paste, drop and undo.
	composerMount.classList.add('composer-input');
	// A click on a pill inside the composer opens its pick; the widget itself only moves the caret.
	composerMount.addEventListener('click', composerPillClick);
	const composer = window.__comonadComposer.create(
		composerMount,
		{
			onChange() {},
			onQuery(query?: any) {
				applyQuery(query);
			},
			onSend() {
				submit();
			},
			onKeyDown(event?: any) {
				return composerKey(event);
			},
			onPasteText(text?: any) {
				return interceptPastedText(text);
			},
			onPasteFiles(files?: any) {
				for (const file of files) {
					addAttachmentFile(file);
				}
			},
		},
		{ text: '', spans: [] },
	);

	let submitting = false;
	/** What the host has not accepted yet. The composer keeps it until `turn-start` settles it. */
	let pendingSend: any = null;
	/**
	 * The host accepted the send: clear exactly what was sent. A prompt the user edited while the
	 * host was accepting it, or attachments added after Send, are left alone.
	 */
	function acceptPendingSend() {
		if (!pendingSend) {
			submitting = false;
			return;
		}
		// The text is the user's: a prompt edited while the host accepted it is not the one sent.
		if (composer.getText() === pendingSend.text) {
			composer.clear();
		}
		for (const paste of pendingSend.sentPastes) {
			const at = composerPastes.indexOf(paste);
			if (at >= 0) {
				composerPastes.splice(at, 1);
			}
		}
		for (const image of pendingSend.sentImages) {
			const at = composerImages.indexOf(image);
			if (at >= 0) {
				composerImages.splice(at, 1);
			}
		}
		renderComposerPastes();
		renderComposerImages();
		pendingSend = null;
		submitting = false;
	}
	/** The host refused before accepting: keep the text and the pills so the user can send them again. */
	function refusePendingSend(message?: any) {
		const refused = pendingSend;
		pendingSend = null;
		submitting = false;
		const text = message && typeof message.text === 'string' ? message.text : refused ? refused.text : '';
		const spans = refused ? refused.spans : [];
		// Only an empty box is refilled: anything typed while the host was deciding is newer.
		if ((text || spans.length) && composer.isEmpty()) {
			composer.setDocument(text, spans);
			closeMention();
		}
		if (text || spans.length) {
			composer.focus();
		}
	}
	async function submit() {
		if (deleteMode) {
			addNotice('Finish the delete selection or press Escape first.');
			return;
		}
		if (running) {
			addNotice('A turn is still running in this chat — press Stop or wait for it to finish.');
			return;
		}
		if (submitting) {
			return;
		}
		submitting = true;
		try {
			// A read still in flight is part of what is being sent.
			if (pendingReads.size) {
				await Promise.all([...pendingReads]);
			}
			const text = composer.getText();
			const spans = composer.getSpans();
			const references = composer.getReferences();
			// A message may be pills only: the picks are the message.
			if (!text && !composerImages.length && !composerPastes.length && !references.length) {
				submitting = false;
				return;
			}
			closeMention();
			const sentImages = [...composerImages];
			const sentPastes = [...composerPastes];
			const attachments = [
				...sentPastes.map((paste?: any) => ({ kind: 'text', name: paste.name, text: paste.text })),
				...sentImages.map((attachment?: any) => ({ kind: attachment.kind, name: attachment.name, data: attachment.dataUrl })),
			];
			// The spans were measured on this exact text: a refusal puts text and pills back together.
			pendingSend = { text, spans, sentImages, sentPastes };
			post({ type: 'send', text, references, referenceSpans: spans, attachments });
			composer.focus();
		} catch (error) {
			submitting = false;
			throw error;
		}
	}

	/** Runs one of the generation types. `Normal` is Send; `Quiet` uses what is in the box. */
	function runGeneration(trigger?: any) {
		if (deleteMode) {
			addNotice('Finish the delete selection or press Escape first.');
			return;
		}
		if (running) {
			addNotice('A turn is still running in this chat — press Stop or wait for it to finish.');
			return;
		}
		closeMention();
		if (trigger === 'normal') {
			submit();
			return;
		}
		// Quiet is the one type with a prompt of its own, and it is the one the host refuses when the
		// box is empty — so the box is emptied here and the answer comes back as a notice. A quiet
		// turn has no attachment channel, so its pasted blocks join the prompt text, material first.
		const text =
			trigger === 'quiet'
				? [...composerPastes.map((paste?: any) => paste.text), composer.getText()].filter(Boolean).join('\n\n')
				: '';
		if (trigger === 'quiet') {
			if (composer.getReferences().length) {
				addNotice('References are not sent with a quiet turn.');
			}
			if (text.trim()) {
				pendingSend = { text: text.trim(), spans: [], sentImages: [], sentPastes: [...composerPastes] };
			}
			composer.clear();
			composerPastes.length = 0;
			renderComposerPastes();
		}
		post({ type: 'generate', trigger, text });
		composer.focus();
	}

	function fillGenerations() {
		const items = state?.generations || [];
		if (!items.length || generationPill.menu.dataset.filled === 'yes') {
			return;
		}
		generationPill.menu.dataset.filled = 'yes';
		for (const item of items) {
			if (item.value === 'normal') {
				continue;
			}
			generationPill.menu.append(
				choiceRow({ id: item.value, label: item.label, description: GENERATION_TIPS[item.value] }, '', () => runGeneration(item.value), generationPill),
			);
		}
	}

	$('send').addEventListener('click', submit);
	$('stop').addEventListener('click', requestStop);
	deleteCancel.addEventListener('click', () => exitDeleteMode());
	deleteConfirm.addEventListener('click', requestDelete);
	// Every key, paste and drop in the composer arrives through the host callbacks above: the editor
	// consumes Enter, Shift+Enter, paste and drop itself, and `composerKey` gives the picker its keys
	// first. Nothing here listens to the mount: its content is the composer's DOM.
	document.addEventListener('keydown', (event?: any) => {
		if (event.key !== 'Escape') {
			return;
		}
		// Escape belongs to the IME while a candidate is being composed; it must not close the picker.
		if (event.isComposing || event.keyCode === 229) {
			return;
		}
		if (mention) {
			dismissMention();
			return;
		}
		if (planMenuState) {
			closePlanMenu(true);
			return;
		}
		if (!modelFlyout.hidden) {
			hideFlyout();
			return;
		}
		if (contextCardOpen) {
			event.preventDefault();
			closeContextCard(true);
			return;
		}
		if (closeToolMenus() || closeMenus()) {
			return;
		}
		if (chatsOpen) {
			closeChats();
			return;
		}
		// A dialog owns Escape while it is open; it comes before Stop so closing the map or a
		// child's transcript never also interrupts the turn behind it.
		if (subagentView) {
			event.preventDefault();
			closeSubagentView();
			return;
		}
		if (taskGraphShown) {
			event.preventDefault();
			closeTaskGraphView();
			return;
		}
		if (deleteMode) {
			event.preventDefault();
			exitDeleteMode();
			return;
		}
		// Escape closes overlays. Stopping a turn stays on the Stop button.
	});
	// The header controls (recent chats, settings, new session) are title-bar commands now.
	// Searching goes through the extension, which also matches message text.
	searchBox.addEventListener('input', () => {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			searchQuery = searchBox.value.trim();
			post({ type: 'search', query: searchQuery });
		}, 140);
	});
	searchBox.addEventListener('keydown', (event?: any) => {
		if (event.key !== 'Escape') {
			return;
		}
		event.stopPropagation();
		if (!searchBox.value) {
			closeChats();
			return;
		}
		searchBox.value = '';
		searchQuery = '';
		searchHits = { query: '', items: [] };
		renderChats();
	});
	// The scope pill flips between this workspace and every workspace the host has seen.
	scopeButton.addEventListener('click', () => {
		const next = state && state.historyScope === 'all' ? 'workspace' : 'all';
		post({ type: 'setHistoryScope', scope: next });
		// The hits on screen were counted in the old scope; ask again for the same query.
		if (searchQuery) {
			post({ type: 'search', query: searchQuery });
		}
	});
	jumpButton.addEventListener('click', () => {
		pinned = true;
		scroll(true);
	});
	// The chevron sits inside the row, so its click bubbles here. The action group is the only
	// part of the row that must not toggle.
	changesHead.addEventListener('click', (event?: any) => {
		if (event.target.closest?.('#changes-actions')) {
			return;
		}
		changesOpen = !changesOpen;
		renderChanges(pendingChanges, reviewedChanges);
	});
	todosToggle.addEventListener('click', () => {
		todosOpen = !todosOpen;
		try {
			localStorage.setItem(TODOS_FOLDED_KEY, todosOpen ? '0' : '1');
		} catch {
			// The fold still works for this session; only the remembered preference is lost.
		}
		renderTodos();
	});
	todosNew.addEventListener('click', () => {
		if (!state || !state.sessionId) {
			return;
		}
		post({ type: 'resetTodos', sessionId: state.sessionId });
	});
	$('changes-undo').addEventListener('click', () => post({ type: 'undoAll' }));
	$('changes-keep').addEventListener('click', () => post({ type: 'keepAll' }));
	$('changes-review').addEventListener('click', () => post({ type: 'review' }));

	/* ------------------------------------------------------------------ focus */

	// The host turns this into the `comonad.chatFocused` context key. A chord pressed inside a
	// webview is resolved against the workbench's root context, where the part-scoped keys
	// (`auxiliaryBarFocus`, `focusedView`) are out of scope — so the guest is the only reliable
	// witness that the keyboard is in the chat, which is what scopes Cmd+N to the chat.
	const reportFocus = (focused?: any) => post({ type: 'focusState', focused });
	window.addEventListener('focus', () => reportFocus(true));
	window.addEventListener('blur', () => reportFocus(false));
	document.addEventListener('focusin', () => reportFocus(true));
	document.addEventListener('mousedown', () => reportFocus(true));
	document.addEventListener('visibilitychange', () => reportFocus(document.hasFocus() && document.visibilityState === 'visible'));

	post({ type: 'ready' });
	composer.focus();
	reportFocus(document.hasFocus());
})();
