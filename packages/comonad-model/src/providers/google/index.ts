// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Google, on its native `gemini` wire: the `models/` prefix its listings carry, the
 * non-chat models its listing also contains, and thought signatures — which on this
 * wire ride natively on `functionCall` parts. The `googleSignatures` hook stays for
 * instances that re-point at the OpenAI-compatible layer via `protocol: "openai-chat"`;
 * it is a no-op on native gemini bodies.
 */
import type { ProviderDefinition } from '../../config/schema';
import { googleSignatures } from './signatures';

export { SKIP_SIGNATURE, demandsSignature, googleSignatures } from './signatures';

export const googleProvider: ProviderDefinition = {
	apiVersion: 1,
	id: 'google',
	keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
	baseURL: 'https://generativelanguage.googleapis.com/v1beta',
	wires: {
		'generate-content': {
			protocol: 'gemini',
			// Gemini's ladder stops at high; the protocol declares what the encoding can express.
			// Wire-specific knobs (`thinkingOff`, `includeUsage`) belong to the compatible wire,
			// where the openai-chat schema validates them.
		},
		'chat-completions': {
			protocol: 'openai-chat',
			// The OpenAI-compatible layer lives under the same origin as the native API.
			chatPath: '/openai/chat/completions',
			modelsPath: '/openai/models',
		},
	},
	defaultWire: 'generate-content',
	familyOrder: ['generate-content', 'chat-completions'],
	// Gemini reports its native `models/<id>` form, and lists image, computer-use, research and
	// embedding models that cannot run a chat turn — both are data, so edit them freely.
	modelRules: {
		prefix: 'models/',
		skip: 'computer-use|deep-research|antigravity|aqa|-image|imagen|veo|embedding|-tts|live',
	},
	modelCatalog: [
		{
			id: 'gemini-3.8-flash',
			contextWindow: 1_048_576,
			thinking: { supported: true, toggle: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], display: true },
		},
	],
	requestHooks: [googleSignatures],
};
