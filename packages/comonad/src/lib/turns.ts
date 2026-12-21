// SPDX-License-Identifier: AGPL-3.0-only
import { imageParts } from './attachments';
import type { AttachmentPart, ImagePart, Message, PromptNotice, ReferenceRequest, ReferenceSpan, TurnNote } from './types';

/**
 * The transcript is a wire format (one message per model step); the UI's unit is a **turn**: one
 * prompt plus everything the agent did for it, as an ordered list of typed steps. Grouping here —
 * once, purely — is what keeps the live stream and a replayed session identical: both render the
 * same turns, so a tool result is part of the step that asked for it and can never be re-attached
 * to the wrong one.
 *
 * A persisted fold marker (`TurnNote`) is interleaved here as a `note` step. It is not a wire
 * message; `anchor` is a transcript index, so the marker sits after the steps the reader had seen
 * when the fold finished, and a replayed turn places it exactly where the live stream did.
 */

export type StepStatus = 'running' | 'ok' | 'error';

export interface Step {
	kind: 'thought' | 'text' | 'tool' | 'note';
	text?: string;
	id?: string;
	name?: string;
	args?: string;
	result?: string;
	/** Images a tool read for this step. */
	images?: ImagePart[];
	status?: StepStatus;
	/** How long this step took, when the transcript can tell: the model round trip, or the call. */
	ms?: number;
	at?: number;
	/** The fold this step marks, for `kind: 'note'`. */
	note?: TurnNote;
}

export interface Turn {
	index: number;
	prompt: string;
	steps: Step[];
	/** Index of the user message that opened this turn. */
	promptAt?: number;
	/** Typed context the prompt carried: references, images, documents. */
	promptAttachments?: AttachmentPart[];
	/** The prompt was written by the runtime (a background-task update), not by the user. */
	synthetic?: true;
	origin?: 'user' | 'runtime';
	/** What a runtime notice draws instead of its text: a folded card of the tasks that settled. */
	notice?: PromptNotice;
	/**
	 * The pills in `prompt`: each inline reference notation with the pick it stands for. This is what
	 * a redrawn prompt paints as chips, and what tells prose from a pick after a reload.
	 */
	promptSpans?: ReferenceSpan[];
	/**
	 * Picks the surface sent with a prompt that has not been resolved into attachments yet (a live
	 * turn being redrawn). Persisted turns derive their chips from `promptAttachments`.
	 */
	references?: ReferenceRequest[];
	/** Transcript length once this turn is complete: the only safe place to fork or truncate. */
	at: number;
	/** When the prompt message was recorded; the chat draws it as the user message's timestamp. */
	startedAt?: number;
	/** When the turn's last message was recorded; the chat draws it as the reply's timestamp. */
	endedAt?: number;
	/**
	 * The reply's variants, when it has been swiped or regenerated: `steps` already holds the active
	 * one, because the transcript's `content` is always the variant that is showing.
	 */
	swipes?: string[];
	swipeId?: number;
	/** This turn's reply was continued rather than answered: it has no prompt of its own. */
	continued?: boolean;
}

function statusOf(output: string | undefined): StepStatus {
	if (output === undefined) {
		// No result: the turn was suspended (waiting for approval) or cut short.
		return 'running';
	}
	return output.startsWith('Error:') ? 'error' : 'ok';
}

/** A positive duration, or `undefined` when the transcript does not carry both ends. */
function duration(from: number | undefined, to: number | undefined): number | undefined {
	if (from === undefined || to === undefined) {
		return undefined;
	}
	const ms = to - from;
	return ms > 0 ? ms : undefined;
}

/** Turns of a transcript, oldest first. `first` numbers the first one (turns already dropped). */
export function turnsOf(transcript: Message[], first = 0, notes: readonly TurnNote[] = []): Turn[] {
	const results = new Map<string, { content: string; at?: number; attachments?: AttachmentPart[] }>();
	for (const message of transcript) {
		if (message.role === 'tool' && message.toolCallId) {
			results.set(message.toolCallId, { content: message.content, at: message.at, attachments: message.attachments });
		}
	}
	// Fold markers are not messages: index them by the transcript length they followed, in fold
	// order, so the grouping below emits each one where the reader saw it happen.
	const anchored = new Map<number, TurnNote[]>();
	for (const note of [...notes].sort((left, right) => left.at - right.at)) {
		if (!Number.isInteger(note.anchor) || note.anchor < 1 || note.anchor > transcript.length) {
			continue;
		}
		const list = anchored.get(note.anchor);
		if (list) {
			list.push(note);
		} else {
			anchored.set(note.anchor, [note]);
		}
	}
	const turns: Turn[] = [];
	let current: Turn | undefined;
	const place = (index: number): void => {
		if (!current) {
			return;
		}
		for (const note of anchored.get(index) ?? []) {
			current.steps.push({ kind: 'note', id: `compaction:${note.version}:${note.anchor}`, note, at: note.at });
		}
	};
	transcript.forEach((message, index) => {
		// Before the role check: a marker anchored where the next prompt begins belongs to the turn
		// that was cut short, not to the turn the new prompt opens.
		place(index);
		if (message.role === 'user') {
			if (current) {
				current.at = index;
			}
			current = {
				index: first + turns.length,
				prompt: message.content,
				promptAt: index,
				promptAttachments: message.attachments,
				...(message.synthetic ? { synthetic: true } : {}),
				...(message.origin ? { origin: message.origin } : {}),
				...(message.notice ? { notice: message.notice } : {}),
				promptSpans: message.referenceSpans,
				steps: [],
				at: index + 1,
				startedAt: message.at,
			};
			turns.push(current);
			return;
		}
		if (!current) {
			// Tool or assistant traffic before any prompt: nothing to attach it to.
			return;
		}
		if (message.role === 'assistant') {
			const round = duration(message.startedAt, message.at);
			if (message.swipes && message.swipes.length > 1) {
				current.swipes = message.swipes;
				current.swipeId = message.swipeId ?? 0;
			}
			if (message.continued) {
				current.continued = true;
			}
			if (message.reasoning?.trim()) {
				current.steps.push({ kind: 'thought', text: message.reasoning, ms: round, at: message.at });
			}
			if (message.content.trim()) {
				// One timer per round trip: a text block carries it only when no thinking block already does.
				current.steps.push({ kind: 'text', text: message.content, ms: message.reasoning?.trim() ? undefined : round, at: message.at });
			}
			for (const call of message.toolCalls ?? []) {
				const output = results.get(call.id);
				current.steps.push({
					kind: 'tool',
					id: call.id,
					name: call.name,
					args: call.arguments,
					result: output?.content,
					images: imageParts(output?.attachments),
					status: statusOf(output?.content),
					ms: duration(message.at, output?.at),
					at: message.at,
				});
			}
		}
		if (message.at !== undefined) {
			current.endedAt = message.at;
		}
	});
	if (current) {
		current.at = transcript.length;
	}
	// A fold that finished after the last committed message (a stopped turn) closes the last turn.
	place(transcript.length);
	return turns;
}

/** Where a fork can end, or why the chosen turn cannot be forked right now. */
export type ForkBoundary = { at: number } | { blocked: 'missing' | 'in-flight' };

/**
 * The transcript boundary for "fork from this turn". A finished turn keeps its stable `at` even
 * while a later turn streams. The tail is only open while it is the last turn and the caller says
 * it is being written (or is suspended): its current end may hold an unanswered tool call.
 */
export function forkBoundary(turns: readonly Turn[], turnIndex: number, tailInFlight: boolean): ForkBoundary {
	const position = turns.findIndex((turn) => turn.index === turnIndex);
	if (position < 0) {
		return { blocked: 'missing' };
	}
	if (tailInFlight && position === turns.length - 1) {
		return { blocked: 'in-flight' };
	}
	return { at: turns[position]!.at };
}
