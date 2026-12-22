// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Local model settings webview.
 */
import type { ModelSettingsGuestMessage, ModelSettingsHostMessage } from '../model-settings-protocol';

declare function acquireVsCodeApi(): {
	postMessage(message: ModelSettingsGuestMessage): void;
	getState(): unknown;
	setState(state: unknown): void;
};

(function () {
	const vscode = acquireVsCodeApi();
	const $ = (id: string): any => document.getElementById(id);
	const post = (message: ModelSettingsGuestMessage): void => vscode.postMessage(message);
	const state = {
		providers: [],
		selectedId: undefined,
		draft: null,
		definitions: [],
		wires: [],
		key: undefined,
		dirty: false,
		isNew: true,
		probedModels: [],
		activeModelIndex: 0,
	};

	const json = (value?: any) => (value === undefined ? '' : JSON.stringify(value, null, 2));
	const parseJson = (id?: any, fallback?: any) => {
		const text = $(id).value.trim();
		if (!text) {
			return fallback;
		}
		return JSON.parse(text);
	};
	const setChip = (key?: any) => {
		const node = $('key-status');
		node.className = 'chip ' + (key?.source === 'stored' || key?.source === 'env' ? 'ok' : 'warn');
		node.textContent = key?.source === 'stored'
			? 'keychain'
			: key?.source === 'env'
				? 'env ' + (key.envName || '')
				: 'missing';
	};

	function setDirty(value?: any) {
		state.dirty = value;
		$('dirty').hidden = !value;
		$('save').disabled = !value;
	}

	let toastTimer;
	function showToast(text?: any) {
		const node = $('toast');
		node.textContent = text;
		node.hidden = false;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			node.hidden = true;
		}, 4000);
	}

	function selectRow(id?: any) {
		if (state.dirty && !window.confirm('Discard unsaved provider changes?')) {
			return;
		}
		post({ type: 'select', id });
	}

	function renderList() {
		const node = $('provider-list');
		node.innerHTML = '';
		$('count').textContent = String(state.providers.length);
		$('empty').hidden = state.providers.length > 0;
		const groups = new Map();
		for (const row of state.providers) {
			const key = row.providerLabel || row.definitionId || row.id;
			const group = groups.get(key) || [];
			group.push(row);
			groups.set(key, group);
		}
		for (const [label, rows] of groups) {
			const header = document.createElement('div');
			header.className = 'provider-group';
			header.textContent = label;
			node.append(header);
			for (const row of rows) {
				const item = document.createElement('div');
				item.className = 'provider-row' + (row.id === state.selectedId ? ' selected' : '');
				item.tabIndex = 0;
				item.setAttribute('role', 'option');
				item.setAttribute('aria-selected', row.id === state.selectedId ? 'true' : 'false');
				const dot = document.createElement('span');
				dot.className = 'dot ' + (row.keySource === 'none' && row.error ? 'warn' : 'ok');
				const text = document.createElement('span');
				text.className = 'text';
				const name = document.createElement('div');
				name.className = 'name';
				name.textContent = row.id;
				const meta = document.createElement('div');
				meta.className = 'meta';
				meta.textContent = [row.base, row.model].filter(Boolean).join(' · ');
				const key = document.createElement('div');
				key.className = 'meta';
				key.textContent = row.key;
				text.append(name, meta, key);
				item.append(dot, text);
				item.addEventListener('click', () => selectRow(row.id));
				item.addEventListener('keydown', (event?: any) => {
					if (event.key === 'Enter' || event.key === ' ') {
						event.preventDefault();
						selectRow(row.id);
					}
				});
				node.append(item);
			}
		}
	}

	function option(value?: any, label?: any, selected?: any) {
		const node = document.createElement('option');
		node.value = value;
		node.textContent = label;
		node.selected = selected;
		return node;
	}

	function fillSelect(id?: any, rows?: any, selected?: any) {
		const node = $(id);
		node.innerHTML = '';
		for (const row of rows) {
			node.append(option(row.id, row.label, row.id === selected));
		}
	}

	function updateDraftFromForm() {
		if (!state.draft) {
			return;
		}
		state.draft = {
			id: $('id').value.trim(),
			provider: $('preset').value || undefined,
			base: $('base').value.trim(),
			wire: $('wire').value || undefined,
			model: $('model').value.trim() || undefined,
			keySource: $('key-source').value,
			keyEnv: $('key-env').value.trim() || null,
			chatPath: $('chat-path').value.trim() || undefined,
			modelsPath: $('models-path').value.trim() || undefined,
			headers: parseJson('headers', undefined),
			options: parseJson('options', undefined),
			retry: parseJson('retry', undefined),
			fallback: parseJson('fallback', undefined),
			models: parseJson('models', undefined),
			modelRules: parseJson('model-rules', undefined),
			auth: parseJson('auth', undefined),
		};
		setDirty(true);
	}

	function renderForm(message?: any) {
		if (state.draft?.id !== message.entry?.id) {
			state.probedModels = [];
		}
		state.draft = message.entry;
		state.definitions = message.definitions || state.definitions;
		state.wires = message.wires || state.wires;
		state.key = message.key;
		state.isNew = Boolean(message.isNew);
		const entry = message.entry;
		$('editor').hidden = !entry;
		if (!entry) {
			setDirty(false);
			return;
		}
		$('editor-title').textContent = state.isNew ? 'New provider' : `Edit ${entry.id}`;
		$('delete').disabled = state.isNew || !entry.id;
		$('id').value = entry.id || '';
		$('base').value = entry.base || '';
		$('model').value = entry.model || '';
		updateModelCount();
		closeModelMenu();
		$('key-env').value = Array.isArray(entry.keyEnv) ? entry.keyEnv.join(', ') : (entry.keyEnv || '');
		$('key-source').value = entry.keySource === 'env' ? 'env' : 'keychain';
		$('chat-path').value = entry.chatPath || '';
		$('models-path').value = entry.modelsPath || '';
		$('headers').value = json(entry.headers);
		$('options').value = json(entry.options);
		$('retry').value = json(entry.retry);
		$('fallback').value = json(entry.fallback);
		$('models').value = json(entry.models);
		$('model-rules').value = json(entry.modelRules);
		$('auth').value = json(entry.auth);
		fillSelect('preset', state.definitions, entry.provider || entry.id);
		const wires = state.wires.map((id?: any) => ({ id, label: id }));
		fillSelect('wire', [{ id: '', label: 'Default (catalog family)' }, ...wires], entry.wire || '');
		setChip(message.key);
		const errors = message.errors || [];
		$('form-errors').hidden = errors.length === 0;
		$('form-errors').innerHTML = errors.length
			? '<strong>Fix these fields</strong><ul>' + errors.map((error?: any) => `<li>${escapeHtml(String(error))}</li>`).join('') + '</ul>'
			: '';
		setDirty(state.isNew);
	}

	function escapeHtml(text?: any) {
		return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
	}

	function probe() {
		if (!state.draft) {
			return;
		}
		try {
			updateDraftFromForm();
			post({ type: 'probe', draft: state.draft });
		} catch (error) {
			showToast(String(error.message || error));
		}
	}

	$('model').addEventListener('focus', openModelMenu);
	$('model').addEventListener('input', openModelMenu);
	$('model').addEventListener('keydown', (event?: any) => {
		const models = filteredModels();
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (!models.length) {
				return;
			}
			const delta = event.key === 'ArrowDown' ? 1 : -1;
			state.activeModelIndex = (state.activeModelIndex + delta + models.length) % models.length;
			renderModelMenu();
		} else if (event.key === 'Enter' && !$('model-menu').hidden && models.length) {
			event.preventDefault();
			chooseModel(models[state.activeModelIndex] ?? models[0]);
		} else if (event.key === 'Escape') {
			closeModelMenu();
		}
	});
	document.addEventListener('mousedown', (event?: any) => {
		if (!document.getElementById('model-combo')?.contains(event.target)) {
			closeModelMenu();
		}
	});

	$('add').addEventListener('click', () => post({ type: 'add' }));
	$('empty-add').addEventListener('click', () => post({ type: 'add' }));
	$('reload').addEventListener('click', () => {
		if (state.dirty && !window.confirm('Discard unsaved provider changes?')) {
			return;
		}
		post({ type: 'reload' });
	});
	$('probe').addEventListener('click', probe);
	$('set-key').addEventListener('click', () => {
		if (!state.draft) {
			return;
		}
		try {
			updateDraftFromForm();
			post({ type: 'setKey', draft: state.draft });
		} catch (error) {
			showToast(String(error.message || error));
		}
	});
	$('forget-key').addEventListener('click', () => {
		if (!state.draft) {
			return;
		}
		try {
			updateDraftFromForm();
			post({ type: 'forgetKey', draft: state.draft });
		} catch (error) {
			showToast(String(error.message || error));
		}
	});
	$('delete').addEventListener('click', () => {
		if (state.draft?.id && window.confirm(`Delete local provider "${state.draft.id}"?`)) {
			post({ type: 'delete', id: state.draft.id });
		}
	});
	$('form').addEventListener('submit', (event?: any) => {
		event.preventDefault();
		if (!state.draft) {
			return;
		}
		try {
			updateDraftFromForm();
			post({ type: 'save', draft: state.draft });
		} catch (error) {
			showToast(String(error.message || error));
		}
	});
	for (const node of $('form').querySelectorAll('input, select, textarea')) {
		node.addEventListener('input', () => {
			try {
				updateDraftFromForm();
			} catch {
				// Invalid JSON is reported on save/probe; typing should not throw.
			}
		});
	}
	$('preset').addEventListener('change', () => {
		const definition = state.definitions.find((row?: any) => row.id === $('preset').value);
		if (!definition) {
			return;
		}
		$('id').value = definition.id;
		if (!$('base').value.trim()) {
			$('base').value = definition.base;
		}
		$('wire').value = definition.wire;
		if (!$('model').value.trim() && definition.models.length) {
			$('model').value = definition.models[0];
		}
		updateDraftFromForm();
	});
	function updateModelCount() {
		$('model-count').textContent = state.probedModels.length ? `${state.probedModels.length} models` : 'No probe yet';
	}

	function filteredModels() {
		const query = $('model').value.trim().toLowerCase();
		return query
			? state.probedModels.filter((model?: any) => model.toLowerCase().includes(query))
			: state.probedModels;
	}

	function closeModelMenu() {
		const menu = $('model-menu');
		if (!menu) {
			return;
		}
		menu.hidden = true;
		$('model').setAttribute('aria-expanded', 'false');
	}

	function renderModelMenu() {
		const menu = $('model-menu');
		if (!menu) {
			return;
		}
		const models = filteredModels();
		state.activeModelIndex = Math.max(0, Math.min(state.activeModelIndex || 0, models.length - 1));
		menu.innerHTML = '';
		if (!models.length) {
			const empty = document.createElement('div');
			empty.className = 'combo-empty';
			empty.textContent = state.probedModels.length ? 'No models match' : 'No models — use List models';
			menu.append(empty);
			return;
		}
		models.forEach((model?: any, index?: any) => {
			const row = document.createElement('div');
			row.className = 'combo-option' + (index === state.activeModelIndex ? ' active' : '');
			row.setAttribute('role', 'option');
			row.setAttribute('aria-selected', index === state.activeModelIndex ? 'true' : 'false');
			row.title = model;
			row.textContent = model;
			row.addEventListener('mousedown', (event?: any) => {
				event.preventDefault();
				chooseModel(model);
			});
			menu.append(row);
		});
	}

	function openModelMenu() {
		if (!state.draft) {
			return;
		}
		renderModelMenu();
		$('model-menu').hidden = false;
		$('model').setAttribute('aria-expanded', 'true');
	}

	function chooseModel(model?: any) {
		$('model').value = model;
		closeModelMenu();
		updateDraftFromForm();
	}

	window.addEventListener('message', (event?: any) => {
		const message = event.data as ModelSettingsHostMessage;
		if (message.type === 'state') {
			state.providers = message.providers || [];
			state.selectedId = message.selectedId;
			renderList();
			if (!state.selectedId && state.providers.length && !state.draft) {
				post({ type: 'select', id: state.providers[0].id });
			}
		} else if (message.type === 'draft') {
			state.selectedId = message.entry?.id;
			renderForm(message);
			renderList();
		} else if (message.type === 'probe') {
			state.probedModels = Array.isArray(message.models) ? message.models : [];
			state.activeModelIndex = 0;
			updateModelCount();
			if (!$('model').value.trim() && state.probedModels.length) {
				$('model').value = state.probedModels[0];
				updateDraftFromForm();
			}
			if (!$('model-menu').hidden) {
				renderModelMenu();
			}
			if (message.error) {
				showToast(message.error);
			}
		} else if (message.type === 'error') {
			showToast(message.message || 'Comonad Local error');
		}
	});

	post({ type: 'ready' });
})();
