// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The second line of the trust boundary: a tool call's arguments are checked against the
 * schema the model was shown before the call can run. The model is the only source of these
 * values, and "the model usually gets it right" is not a contract — a missing `pattern` once
 * turned `grep_files` into a match-everything read.
 *
 * Deliberately small: the JSON Schema subset the tool declarations actually use. Unknown
 * keywords are ignored rather than refused, so a plugin's richer schema is not rejected for
 * being richer than this validator.
 */
import type { JsonSchema } from './types';

export type ArgumentCheck = { ok: true } | { ok: false; reason: string };

interface SchemaNode {
	type?: unknown;
	enum?: unknown;
	required?: unknown;
	properties?: unknown;
	additionalProperties?: unknown;
	items?: unknown;
	minimum?: unknown;
	maximum?: unknown;
}

const MAX_ISSUES = 4;

/** Validates one tool call's parsed arguments; the reason names the field and the rule. */
export function validateToolArguments(schema: JsonSchema | unknown, value: unknown): ArgumentCheck {
	const issues: string[] = [];
	visit(schema, value, '', issues);
	return issues.length ? { ok: false, reason: issues.join('; ') } : { ok: true };
}

function visit(schema: unknown, value: unknown, path: string, issues: string[]): void {
	if (issues.length >= MAX_ISSUES || !schema || typeof schema !== 'object' || Array.isArray(schema)) {
		return;
	}
	const node = schema as SchemaNode;
	const where = path || 'arguments';
	if (node.enum !== undefined) {
		if (!Array.isArray(node.enum) || !node.enum.some((item) => Object.is(item, value))) {
			issues.push(`${where} must be one of ${(node.enum as unknown[]).map(String).join(', ')}`);
			return;
		}
	}
	if (node.type !== undefined && !matchesType(node.type, value)) {
		issues.push(`${where} must be ${typeName(node.type)}`);
		return;
	}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const required = Array.isArray(node.required) ? node.required.filter((key): key is string => typeof key === 'string') : [];
		for (const key of required) {
			if (!(key in record)) {
				issues.push(`${path ? `${path}.` : ''}${key} is required`);
			}
		}
		const properties =
			node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)
				? (node.properties as Record<string, unknown>)
				: {};
		for (const [key, child] of Object.entries(properties)) {
			if (key in record) {
				visit(child, record[key], path ? `${path}.${key}` : key, issues);
			}
		}
		if (node.additionalProperties === false) {
			for (const key of Object.keys(record)) {
				if (!(key in properties)) {
					issues.push(`${path ? `${path}.` : ''}${key} is not a declared property`);
				}
			}
		}
	}
	if (Array.isArray(value) && node.items !== undefined) {
		for (const [index, item] of value.entries()) {
			visit(node.items, item, `${path}[${index}]`, issues);
		}
	}
	if (typeof value === 'number') {
		if (typeof node.minimum === 'number' && value < node.minimum) {
			issues.push(`${where} must be >= ${node.minimum}`);
		}
		if (typeof node.maximum === 'number' && value > node.maximum) {
			issues.push(`${where} must be <= ${node.maximum}`);
		}
	}
}

function matchesType(type: unknown, value: unknown): boolean {
	const types = Array.isArray(type) ? type : [type];
	return types.some((name) => matchesOne(name, value));
}

function matchesOne(type: unknown, value: unknown): boolean {
	switch (type) {
		case 'string':
			return typeof value === 'string';
		case 'number':
			return typeof value === 'number' && Number.isFinite(value);
		case 'integer':
			return typeof value === 'number' && Number.isInteger(value);
		case 'boolean':
			return typeof value === 'boolean';
		case 'object':
			return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
		case 'array':
			return Array.isArray(value);
		case 'null':
			return value === null;
		default:
			return true;
	}
}

function typeName(type: unknown): string {
	return Array.isArray(type) ? type.map(String).join(' | ') : String(type);
}
