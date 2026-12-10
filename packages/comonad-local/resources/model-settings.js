// SPDX-License-Identifier: AGPL-3.0-only
(function () {
	const vscode = acquireVsCodeApi();
	const $ = (id) => document.getElementById(id);
	const post = (message) => vscode.postMessage(message);
	const state = {
		providers: [],
		selectedId: undefined,
		draft: null,
		definitions: [],
		protocols: [],
		key: undefined,
		dirty: false,
	};

	const json = (value) => (value === undefined ? '' : JSON.stringify(value, null, 2));
	const parseJson = (id, fallback) => {
		const text = $(id).value.trim();
		if (!text) {
			return fallback;
		}
		return JSON.parse(text);
	};
	const setChip = (key) => {
		const node = $('key-status');
		node.className = 'chip ' + (key?.source === 'stored' || key?.source === 'env' ? 'ok' : 'warn');
		node.textContent = key?.source === 'stored'
			? 'keychain'
			: key?.source === 'env'
				? 'env ' + (key.envName || '')
				: 'missing';
	};

	function setDirty(value) {
		state.dirty = value;
		$('dirty').hidden = !value;
	}

	let toastTimer;
	function showToast(text) {
		const node = $('toast');
		node.textContent = text;
		node.hidden = false;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			node.hidden = true;
		}, 4000);
	}

	function selectRow(id) {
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
				item.addEventListener('keydown', (event) => {
					if (event.key === 'Enter' || event.key === ' ') {
						event.preventDefault();
						selectRow(row.id);
					}
				});
				node.append(item);
			}
		}
	}

	function option(value, label, selected) {
		const node = document.createElement('option');
		node.value = value;
		node.textContent = label;
		node.selected = selected;
		return node;
	}

	function fillSelect(id, rows, selected) {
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
			protocol: $('protocol').value || undefined,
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

	function renderForm(message) {
		state.draft = message.entry;
		state.definitions = message.definitions || state.definitions;
		state.protocols = message.protocols || state.protocols;
		state.key = message.key;
		const entry = message.entry;
		$('editor').hidden = !entry;
		if (!entry) {
			setDirty(false);
			return;
		}
		$('editor-title').textContent = entry.id ? `Edit ${entry.id}` : 'New provider';
		$('id').value = entry.id || '';
		$('base').value = entry.base || '';
		$('model').value = entry.model || '';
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
		const protocols = state.protocols.map((id) => ({ id, label: id }));
		fillSelect('protocol', [{ id: '', label: 'Default' }, ...protocols], entry.protocol || '');
		$('model-pick').innerHTML = '';
		$('model-pick').append(option('', 'Probed models…'));
		setChip(message.key);
		const errors = message.errors || [];
		$('form-errors').hidden = errors.length === 0;
		$('form-errors').innerHTML = errors.length
			? '<strong>Fix these fields</strong><ul>' + errors.map((error) => `<li>${escapeHtml(String(error))}</li>`).join('') + '</ul>'
			: '';
		setDirty(false);
	}

	function escapeHtml(text) {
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

	$('add').addEventListener('click', () => post({ type: 'add' }));
	$('reload').addEventListener('click', () => post({ type: 'reload' }));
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
	$('form').addEventListener('submit', (event) => {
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
			if (node.id === 'model-pick') {
				$('model').value = node.value;
			}
			try {
				updateDraftFromForm();
			} catch {
				// Invalid JSON is reported on save/probe; typing should not throw.
			}
		});
	}
	$('preset').addEventListener('change', () => {
		const definition = state.definitions.find((row) => row.id === $('preset').value);
		if (!definition) {
			return;
		}
		$('id').value = definition.id;
		if (!$('base').value.trim()) {
			$('base').value = definition.base;
		}
		$('protocol').value = definition.protocol;
		if (!$('model').value.trim() && definition.models.length) {
			$('model').value = definition.models[0];
		}
		updateDraftFromForm();
	});
	$('model-pick').addEventListener('change', () => {
		if ($('model-pick').value) {
			$('model').value = $('model-pick').value;
			updateDraftFromForm();
		}
	});

	window.addEventListener('message', (event) => {
		const message = event.data;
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
			const pick = $('model-pick');
			pick.innerHTML = '';
			pick.append(option('', message.error ? 'Probe failed' : 'Choose a probed model…'));
			for (const model of message.models || []) {
				pick.append(option(model, model, model === $('model').value));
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
