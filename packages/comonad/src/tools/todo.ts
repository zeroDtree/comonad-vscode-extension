// SPDX-License-Identifier: AGPL-3.0-only
import { formatTodos, sanitizeTodos } from '../lib/util';
import { objectSchema, type TodoItem } from '../lib/types';
import { toolset } from '../services/tools';

export const todoTools = toolset([
	{
		name: 'todo_write',
		description: 'Replace the session todo list. A list belongs to the current task; when a new unrelated task starts, send only its items instead of appending completed items from the previous task. Use items: [] to clear. While work is ongoing keep at most one item in_progress; before finishing, call todo_write so every item is completed or pending.',
		capability: 'ro',
		needsNetwork: false,
		needsWorkspace: false,
		parameters: objectSchema(
			{
				items: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							text: { type: 'string' },
							status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
						},
						required: ['text', 'status'],
					},
				},
			},
			['items'],
		),
		async execute(args, ctx) {
			const { items } = args as { items: TodoItem[] };
			const clean = sanitizeTodos(items);
			if (!clean) {
				return formatTodos(ctx.todos());
			}
			if (clean.filter((item) => item.status === 'in_progress').length > 1) {
				return 'Error: todo_write accepts at most one in_progress item. Mark the others pending or completed.';
			}
			return formatTodos(ctx.todos(clean));
		},
	},
]);
