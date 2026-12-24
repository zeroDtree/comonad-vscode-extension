// SPDX-License-Identifier: AGPL-3.0-only
import type {
	ChatOptions,
	ChatResult,
	Message,
	ModelInfo,
	Pricing,
	RuntimeStreamEvent,
	ToolDeclaration,
} from '@comonad/model';
import type { Capability } from './capabilities';

/** One row in the model picker. Remote choices keep their historical unscoped id. */
export interface ModelChoiceWire {
	id: string;
	label: string;
	modelId?: string;
	description: string;
	needsKey: boolean;
	definitionId: string;
	providerLabel: string;
	scope?: 'local' | 'remote';
	default?: boolean;
	/** The catalog family (and therefore the wire) this model runs on. */
	family?: string;
}

export interface ModelSetupChoiceWire {
	id: string;
	providerId: string;
	providerLabel: string;
	label: string;
	description: string;
	scope?: 'local' | 'remote';
}

export interface ModelProfileWire {
	providerId: string;
	providerLabel: string;
	base: string;
	model: string;
	info?: ModelInfo;
	maxTokens?: number;
	needsKey: boolean;
	pricing?: Pricing;
	/** The wire this model resolves to (`messages`, `chat-completions`, …). */
	family?: string;
	/** The thinking ladder this model offers on this wire, and whether it can be turned off. */
	thinking?: { efforts: string[]; canDisable: boolean; canDisplay: boolean; defaultEffort?: string };
}

export interface ModelCatalogResult {
	choices: ModelChoiceWire[];
	setup: ModelSetupChoiceWire[];
	profiles: Record<string, ModelProfileWire>;
}

export interface ModelContextWire {
	conversationId: string;
	turnId: string;
	requestId: string;
	attributes?: Record<string, string | number | boolean>;
}

export interface ModelStartParams {
	model: string;
	messages: Message[];
	tools: ToolDeclaration[];
	options?: ChatOptions;
	context: ModelContextWire;
	/** Set by the chunked upload path; otherwise the object above is inline. */
	bufferId?: string;
}

export interface ModelStartResult {
	streamId: string;
}

export interface ModelNextParams {
	streamId: string;
	waitMs?: number;
	maxEvents?: number;
	maxBytes?: number;
}

export interface ModelNextResult {
	events: RuntimeStreamEvent[];
	done: boolean;
	result?: ChatResult;
	error?: {
		code: string;
		message: string;
		retryable?: boolean;
	};
}

export interface ModelCancelParams {
	streamId: string;
}

export interface ModelOpenResult {
	bufferId: string;
}

export interface ModelChunkParams {
	bufferId: string;
	index: number;
	/** UTF-8 JSON chunk; the sender splits on character boundaries. */
	data: string;
}

export interface ModelCompleteParams {
	model: string;
	system: string;
	prompt: string;
	requestId: string;
	context: ModelContextWire;
	options?: ChatOptions;
	timeoutMs?: number;
	rejectReasoningOnly?: boolean;
}

export interface ModelCompleteQuietParams extends ModelCompleteParams {
	maxTokens: number;
	thinkingMaxTokens: number;
}

export interface ModelProbeParams {
	providerId: string;
}

export interface ModelProbeResult {
	ids: string[];
	models: ModelInfo[];
	error?: string;
}

export interface BridgePingResult {
	ok: true;
	protocol: 3;
	localVersion?: string;
	capabilities?: Capability[];
}
