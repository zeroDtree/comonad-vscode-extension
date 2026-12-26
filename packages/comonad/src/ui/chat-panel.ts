// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as vscode from 'vscode';
import type { Context } from 'cordis';
import {
	MAX_DOCUMENT_BYTES,
	MAX_PASTED_TEXTS,
	MAX_PASTED_TEXT_CHARS,
	asPastedTextAttachment,
	publicImages,
} from '../lib/attachments';
import { asReasoningEffort } from '../lib/effort';
import { isPriced } from '@comonad/model';

/** Whether the model a status line describes has prices; an unpriced zero cost shows `—`. */
function pricedFor(ctx: Context, model: string | undefined): boolean {
	return isPriced(ctx.model.modelInfo(model ?? ctx.settings.get().model)?.pricing);
}
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE, MAX_TOTAL_IMAGE_BYTES } from '../lib/images';
import { APPROVAL_LABELS, MODE_LABELS, SANDBOX_LABELS } from '../lib/policy';
import { reviewedPaths } from '../lib/review-model';
import { forkBoundary, turnsOf, type Step, type Turn } from '../lib/turns';
import { clip, describe, preview } from '../lib/util';
import type { Approval, ApprovalDecision, AttachmentPart, Message, ReferenceRequest, ReferenceSpan, SandboxMode, TextAttachment, WorkMode } from '../lib/types';
import { GENERATION_LABELS, GENERATION_TRIGGERS, generationTrigger, type GenerationTrigger } from '../lib/generations';
import { isChatGuestMessage, type ChatGuestMessage } from '../lib/chat-protocol';
import { DirtyEditorError, type JournalApi } from '../lib/journal';
import {
	asBuildMode,
	buildPlanPrompt,
	isMarkdownPlanName,
	isPlanWriterTool,
	parsePlanResult,
	planFileName,
	planPathForRecorded,
	planTargetFor,
	type PlanTarget,
} from '../lib/plan-files';
import { asReferenceSpans, trimWithSpans } from '../lib/reference-spans';
import { asReferenceRequests, formatReference, referenceKey } from '../lib/references';
import { PathEscapeError, guardPath, isInside, sandboxAllowsWrites } from '../lib/sandbox';
import { expandSkillMentions } from '../lib/skill-mentions';
import { userSkills } from '../lib/skills';
import {
	taskChildrenOf,
	taskGraphViewOf,
	taskNodeOfChild,
	type TaskBoard,
	type TaskBoardNode,
	type TaskGraph,
	type TaskGraphChildMeta,
	type TaskNode,
} from '../lib/task-graph';
import { workspaceFirstScope } from '../lib/settings-file';
import { countRaw, formatTokens } from '../lib/tokens';
import { contextCardOf, type ContextCard, type ContextSnapshot, type ContextWindowSource } from '../lib/context-card';
import { hasActiveWork } from '../lib/runs';
import { ChatWebviewAssets, type ChatAssetSpec } from '../services/chat-assets';
import { slashName } from '../services/commands';
import { inWorkspace, markForRestore, type Deletion, type Session, type SessionUsage } from '../services/sessions';
import { explainDirty, restoreTo, unsavedPaths } from './journal-actions';
import { WorkspaceFileCache, mentionResults } from './mentions';
import { REFERENCE_LIMITS, scopeOf } from '../services/references';
import { registerCommand } from './register';

/** Bounds for a model-authored question and the untrusted answer it can receive. */
export const MAX_ANSWER_CHARS = 8_000;
export const MAX_QUESTION_CHARS = 8_000;
export const MAX_QUESTION_OPTIONS = 100;

/**
 * The webview is not trusted: option picks may only name the displayed choices, while `manual`
 * is typed text the card always offers — it may stand alone or accompany picked options.
 */
export function sanitizeQuestionAnswers(
	value: unknown,
	options: string[] | undefined,
	multi: boolean,
	manual?: unknown,
): string[] {
	const answers = Array.isArray(value)
		? value.filter((answer): answer is string => typeof answer === 'string')
		: [];
	const typed = typeof manual === 'string' ? manual.trim().slice(0, MAX_ANSWER_CHARS) : '';
	if (options?.length) {
		const allowed = new Set(options);
		const picked = [...new Set(answers.filter((answer) => allowed.has(answer)))];
		if (multi) {
			// The typed answer joins the checked options; an exact duplicate adds nothing.
			if (typed && !picked.includes(typed)) {
				picked.push(typed);
			}
			return picked;
		}
		return typed ? [typed] : picked.slice(0, 1);
	}
	// Messages from before the manual field carried the free text in `answers`; `manual` wins.
	const legacy = answers[0]?.trim().slice(0, MAX_ANSWER_CHARS) ?? '';
	const answer = typed || legacy;
	return answer ? [answer] : [];
}

/**
 * How full the window was on the last request, as a share of the window. It reads the prompt size the
 * provider reported rather than counting the transcript, so it is the same number the budget uses and
 * the same one the endpoint charged for. A local estimate is rendered with `~` until a provider count
 * exists, so the two can never be mistaken for each other.
 */
function contextUsage(session: Pick<Session, 'lastInputTokens'> | undefined, window: number, estimated = false): string {
	if (!session?.lastInputTokens || !window) {
		return '';
	}
	// Do not clamp: a provider may accept a request larger than the configured window, and hiding
	// the overage makes a mis-sized profile look healthy.
	const share = Math.round((session.lastInputTokens / window) * 100);
	const mark = estimated ? '~' : '';
	return `context ${mark}${share}% · ${mark}${formatTokens(session.lastInputTokens)}/${formatTokens(window)}`;
}

/** The cumulative cache readout; empty until a provider reports cache statistics. */
function cacheDetail(usage: SessionUsage | undefined): string {
	if (!usage?.requests || usage.cachedTokens === undefined || usage.inputTokens <= 0) {
		return '';
	}
	const share = Math.min(100, Math.round((usage.cachedTokens / usage.inputTokens) * 100));
	const last =
		usage.last && usage.last.input > 0 && usage.last.cached !== undefined
			? ` · last ${Math.min(100, Math.round((usage.last.cached / usage.last.input) * 100))}%`
			: '';
	const written = usage.cacheWriteTokens ? ` · write ${formatTokens(usage.cacheWriteTokens)}` : '';
	return `cache ${formatTokens(usage.cachedTokens)} (${share}%)${last}${written}`;
}

/**
 * The footer's session segments: tokens and cost, the cache readout and the turn. Pure. The context share
 * is not among them; the context card shows it.
 */
export function sessionDetail(
	session: Pick<Session, 'usage' | 'turnIndex'> | undefined,
	/** False when the running model has no price: a zero cost shows `—`, never `$0.000`. */
	priced = true,
): string {
	const usage = session?.usage;
	const total = usage ? usage.inputTokens + usage.outputTokens : 0;
	const cost = usage && usage.cost > 0 ? '\u0024' + usage.cost.toFixed(3) : priced ? '\u0024' + '0.000' : '—';
	return [
		usage && usage.requests ? `${formatTokens(total)} tokens · ${cost}` : '',
		cacheDetail(usage),
		session ? `turn ${session.turnIndex}` : '',
	]
		.filter(Boolean)
		.join('  ·  ');
}

/**
 * The status line's segments with the context share: the session's, then `context`. Pure, so `state()` never
 * gains a suspension point. `estimated` marks the context numbers as a local estimate rather than a provider
 * measurement. The Task Graph's root line still shows this whole string.
 */
export function statusDetail(
	session: Pick<Session, 'usage' | 'turnIndex' | 'lastInputTokens'> | undefined,
	window: number,
	estimated = false,
	priced = true,
): string {
	return [sessionDetail(session, priced), contextUsage(session, window, estimated)].filter(Boolean).join('  ·  ');
}

/** The built-in Markdown preview custom editor; `vscode.openWith` needs its view id. */
const MARKDOWN_PREVIEW_VIEW_TYPE = 'vscode.markdown.preview.editor';

/**
 * The rightmost open editor column. A plan preview joins an existing group instead of splitting one
 * off; with no group to join, the active one is the only safe target.
 */
export function rightmostEditorColumn(columns: readonly vscode.ViewColumn[]): vscode.ViewColumn {
	return columns.length ? (Math.max(...columns) as vscode.ViewColumn) : vscode.ViewColumn.Active;
}

const REFERENCE_PATH_MAX = 4_096;

/** 1-based inclusive lines to 0-based document lines; an invalid or empty range opens at the top. */
export function clampLineRange(start: number, end: number, lineCount: number): { start: number; end: number } | undefined {
	if (lineCount < 1 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
		return undefined;
	}
	const first = Math.min(start - 1, lineCount - 1);
	return { start: first, end: Math.max(first, Math.min(end - 1, lineCount - 1)) };
}

/**
 * Whether a turn that ended must hand the chat back to every guest. A turn this panel streamed is
 * already in the guest, so replaying it would drop what it animated. Any other turn in the chat this
 * panel is showing was never streamed here: a notification wake runs on the `system` surface, and it
 * can end exactly while a user prompt preempts it — by then `send()` has already set `running`, so a
 * `running` check here would silence the only path that can draw its card and steps. `running` is
 * deliberately not an input.
 */
export function repaintsAfterForeignTurn(input: {
	surface?: string;
	sessionId: string;
	ownSurface: string;
	activeSessionId?: string;
}): boolean {
	return input.surface !== input.ownSurface && input.sessionId === input.activeSessionId;
}

/** The thoughts and tool calls a quiet turn is accumulating for its persisted card. */
interface QuietTrace {
	steps: Step[];
	open?: { step: Step; startedAt: number };
	tools: Map<string, { step: Step; startedAt: number }>;
}

/** A prompt accepted by the composer but not yet committed by `runTurn`. */
interface PendingPrompt {
	sessionId: string;
	text: string;
	attachments?: AttachmentPart[];
	references: ReferenceRequest[];
	referenceSpans: ReferenceSpan[];
	at: number;
	fromLength: number;
}

/** One panel-owned turn. Agent owns the turn itself; this is its UI/stream state. */
interface PanelRun {
	sessionId: string;
	trigger: GenerationTrigger;
	controller: AbortController;
	streamed: boolean;
	stopped: boolean;
	quietTrace: QuietTrace | null;
	pendingPrompt?: PendingPrompt;
}

/** The chat: a webview view in the Secondary Side Bar, plus an optional editor window. */

const SURFACE = 'panel';
const VIEW_ID = 'comonad.chat';
const CONTAINER_ID = 'workbench.view.extension.comonadChat';

export function chatPanel(ctx: Context): void {
	// The chat's webview asset registry: plugins add scripts/styles to the document through it. It is
	// mounted here because the chat panel is its only consumer, and its lifetime is the chat's.
	ctx.plugin(ChatWebviewAssets);
	const extensionUri = ctx.host.extensionUri as vscode.Uri;
	/** Composer picks are a chat choice: they belong to the active Session, not a settings file. */
	const sessionTarget = (): Session => ctx.sessions.active() ?? ctx.sessions.ensureActive(ctx.agent.policyFor());
	const saveSessionSettings = (patch: Record<string, unknown>): void => {
		ctx.sessions.updateSettings(sessionTarget(), patch);
	};
	const clients = new Set<vscode.Webview>();
	const readyClients = new Set<vscode.Webview>();
	const listeners = new Map<vscode.Webview, vscode.Disposable>();
	let view: vscode.WebviewView | null = null;
	let panel: vscode.WebviewPanel | null = null;
	/** Last key check for the active chat's model. `known()` is sync; the key read is not. */
	let cachedModelReady: boolean | undefined;
	let cachedSetupHint = '';
	/** One panel-owned turn per session; Agent may run other sessions at the same time. */
	const runs = new Map<string, PanelRun>();
	const runFor = (sessionId: string | undefined): PanelRun | undefined =>
		sessionId ? runs.get(sessionId) : undefined;
	/** `runs` covers preflight; the Agent covers participant/notification turns too. */
	const sessionRunning = (sessionId: string | undefined): boolean =>
		Boolean(sessionId && (runs.has(sessionId) || ctx.agent.isRunning(sessionId)));
	/**
	 * Whether a live generation in this chat can still change its transcript tail. A quiet reply
	 * and an impersonation write elsewhere, so the last completed turn stays forkable during them.
	 */
	const writingTranscript = (sessionId: string | undefined): boolean => {
		if (!sessionId) {
			return false;
		}
		const trigger = runFor(sessionId)?.trigger ?? ctx.agent.runningTrigger(sessionId);
		return trigger !== undefined && trigger !== 'quiet' && trigger !== 'impersonate';
	};
	/** References picked in the editor before the chat webview finished loading, with their display text. */
	let pendingReferences: { reference: ReferenceRequest; notation: string }[] = [];
	/** A title-bar delete-mode request waiting for the chat webview to load, as a session id. */
	let pendingDeleteMode: string | null = null;
	/** The picker's file list, shared by every client and invalidated by a short TTL. */
	const mentionFiles = new WorkspaceFileCache();
	let seq = 0;
	interface PendingApproval {
		sessionId: string;
		payload: Record<string, unknown>;
		resolve(answer: ApprovalDecision): void;
	}
	const approvals = new Map<string, PendingApproval>();
	interface PendingQuestion {
		sessionId: string;
		options?: string[];
		multi: boolean;
		payload: Record<string, unknown>;
		/** One notification per question, however often the panel closes. */
		notified: boolean;
		resolve(answers: string[]): void;
	}
	const questions = new Map<string, PendingQuestion>();
	/** The subagent conversation each guest has open over the chat, if any. */
	const subagentViews = new Map<vscode.Webview, string>();
	/** The Task Graph modal each guest has open, with the chat it belongs to. */
	const taskGraphViews = new Map<vscode.Webview, string>();
	/** The last board a chat emitted, reused by the throttled child update. */
	let lastTaskBoard: { sessionId: string; board: TaskBoard } | undefined;
	/** Child-session metadata for the Task Graph; a finished child is immutable until a resume. */
	const childMetaCache = new Map<string, { meta: TaskGraphChildMeta; terminal: boolean }>();
	let taskGraphTimer: NodeJS.Timeout | undefined;
	/**
	 * The latest provisional breakdown per chat, shown until a provider reports a real count. A snapshot reads
	 * the chat back from disk, where a live first request's measurement has not landed, so the fallback keeps
	 * a resync from erasing the `~` card.
	 */
	const estimates = new Map<string, { window: number; windowSource: ContextWindowSource; context: ContextSnapshot }>();
	/**
	 * The context card a chat draws: its measurement once the provider has one, else the provisional estimate,
	 * else an empty card for a chat that has not sent a request yet.
	 */
	const cardOf = (session: Session | undefined, priced: boolean): ContextCard | null => {
		if (!session) {
			return null;
		}
		const estimate = session.lastInputTokens ? undefined : estimates.get(session.id);
		return contextCardOf({
			measured: session.lastInputTokens,
			snapshot: estimate ? estimate.context : session.lastContext,
			window: estimate ? estimate.window : ctx.agent.windowFor(session),
			windowSource: estimate ? estimate.windowSource : ctx.agent.windowSourceFor(session),
			sessionDetail: sessionDetail(session, priced),
		});
	};

	/**
	 * Which chats the recent-chats list shows: the folder this window has open, or every workspace on
	 * the host. A session remembers the folder it was started in, so the scoped list cannot show a
	 * chat from another project; the scope button widens it on demand.
	 */
	let historyScope: 'workspace' | 'all' = 'workspace';

	const inHistory = (session: Session): boolean =>
		historyScope === 'all' || inWorkspace(session, ctx.host.workspace());

	// A chord pressed inside a webview is resolved against the workbench's *root* context, where the
	// part-scoped keys (`auxiliaryBarFocus`, `focusedView`) are out of scope — that is why `Cmd+N`
	// used to fall through to VS Code's New Text File. The guest reports its own focus instead, and
	// `setContext` writes the key where every target can see it.
	const focusedClients = new Set<vscode.Webview>();
	const syncFocus = (): void => {
		void vscode.commands.executeCommand('setContext', 'comonad.chatFocused', focusedClients.size > 0);
	};

	/**
	 * The chat surfaces this window has met. `comonad.chatPanel` is an editor or floating chat that is
	 * open right now. `comonad.chatUsed` latches once either surface exists: the Cmd+L keybinding
	 * pairs it with `!auxiliaryBarVisible`, so a collapsed side bar keeps the chord, while a side bar
	 * showing another agent's container (`activeAuxiliary` names it) does not.
	 */
	let chatUsed = false;
	const syncActive = (): void => {
		chatUsed = chatUsed || panel !== null || view !== null;
		void vscode.commands.executeCommand('setContext', 'comonad.chatPanel', panel !== null);
		void vscode.commands.executeCommand('setContext', 'comonad.chatUsed', chatUsed);
	};

	/** Reveal a guest and put the caret in it, declaring it focused until it says otherwise. */
	const focusGuest = (webview: vscode.Webview): void => {
		focusedClients.add(webview);
		syncFocus();
		post({ type: 'focus' }, webview);
	};

	const post = (message: unknown, only?: vscode.Webview): void => {
		if (only) {
			void only.postMessage(message);
			return;
		}
		for (const client of clients) {
			void client.postMessage(message);
		}
	};

	/** A stream message belongs to one chat; the guest ignores it if that chat is not on screen. */
	const postForSession = (sessionId: string, message: Record<string, unknown>, only?: vscode.Webview): void => {
		post({ ...message, sessionId }, only);
	};

	const activeSession = (sessionId: string): boolean => ctx.sessions.active()?.id === sessionId;

	/**
	 * Points at a question no attached chat can show. One notification per question: `notified`
	 * survives reopening the panel and another detach. The setting gates only the notification;
	 * the question stays pending either way.
	 */
	const notifyQuestion = (pending: PendingQuestion): void => {
		if (pending.notified || !ctx.settings.get().questionNotification) {
			return;
		}
		pending.notified = true;
		const session = ctx.sessions.get(pending.sessionId);
		const where = session?.title ? ` in "${trimTitle(session.title)}"` : '';
		const excerpt = clip(String(pending.payload.question ?? '').replace(/\s+/g, ' '), 120);
		void vscode.window
			.showInformationMessage(`Comonad: a question is waiting${where}${excerpt ? ` — ${excerpt}` : ''}`, 'Open Chat')
			.then((action) => {
				if (action !== 'Open Chat') {
					return;
				}
				// The session may have been deleted while the question waited; the chat still opens.
				if (ctx.sessions.get(pending.sessionId)) {
					ctx.sessions.setActive(pending.sessionId);
				}
				void vscode.commands.executeCommand('comonad.openChat');
			});
	};

	/**
	 * The folders the chat webview may read: its own assets, the plugin library (where every install
	 * lives, so a contribution that arrives after the webview was created still resolves), and any
	 * folders the current contributions declare.
	 */
	const webviewAssets = (): ChatAssetSpec[] => ctx.get('chatWebview')?.list() ?? [];
	const resourceRoots = (): vscode.Uri[] => {
		const roots = new Set<string>([
			join(extensionUri.fsPath, 'resources'),
			join(ctx.host.home(), '.comonad', 'plugins'),
			...(ctx.get('chatWebview')?.directories() ?? []),
		]);
		return [...roots].map((root) => vscode.Uri.file(root));
	};

	const attach = (webview: vscode.Webview): void => {
		clients.add(webview);
		listeners.set(
			webview,
			webview.onDidReceiveMessage((message: unknown) => {
				if (isChatGuestMessage(message)) {
					void handle(message, webview);
				}
			}),
		);
		webview.html = chatDocument(webview, extensionUri, webviewAssets());
	};

	const detach = (webview: vscode.Webview): void => {
		clients.delete(webview);
		readyClients.delete(webview);
		focusedClients.delete(webview);
		subagentViews.delete(webview);
		taskGraphViews.delete(webview);
		if (!taskGraphViews.size && taskGraphTimer) {
			clearTimeout(taskGraphTimer);
			taskGraphTimer = undefined;
		}
		published.delete(webview);
		syncFocus();
		listeners.get(webview)?.dispose();
		listeners.delete(webview);
		if (!clients.size) {
			for (const approval of approvals.values()) {
				approval.resolve('deny');
			}
			approvals.clear();
			// Questions are not dropped with the last guest: the turn waits and the card is replayed
			// when the panel reopens. Point at it if the user asked for notifications.
			for (const question of questions.values()) {
				notifyQuestion(question);
			}
		}
	};

	/**
	 * The chat's snapshot. It is composed synchronously on purpose: a snapshot that waits can outlive
	 * the turn it describes, landing after `turn-end` and re-arming the guest's running state. Anything
	 * that needs an endpoint belongs on its own message (`refreshModels`).
	 */
	const state = (session = ctx.sessions.active()): Record<string, unknown> => {
		const config = ctx.settings.get(session);
		const activeRunning = sessionRunning(session?.id);
		const all = ctx.sessions.list().filter(inHistory);
		const effort = config.reasoningEffort;
		// One resolver decides what this model can be asked for and what the pick becomes.
		const thinking = ctx.model.thinkingFor(config.model, effort);
		// Until the provider measures this chat, the card carries the last estimate the agent handed us, still
		// marked provisional, so a mid-request refresh or a resync does not drop it.
		const priced = pricedFor(ctx, config.model);
		return {
			type: 'state',
			card: cardOf(session, priced),
			suspended: Boolean(session?.cursor),
			running: activeRunning,
			runningSessionId: activeRunning ? session?.id ?? null : null,
			sessionId: session?.id ?? null,
			workspace: config.workingDirectory,
			mode: config.mode,
			approval: config.approval,
			network: config.network,
			sandbox: ctx.host.sandboxKind(),
			sandboxMode: config.sandboxMode,
			remote: ctx.host.remoteName() ?? null,
			display: config.displayForm,
			toolCard: config.toolCard,
			autoCollapseProcess: config.autoCollapseProcess,
			promptFoldLines: config.promptFoldLines,
			reasoningEffort: effort,
			// What the endpoint will actually run, when its ceiling is below the pick: the menu reads
			// `Max → high` rather than claiming a level the provider does not have.
			reasoningEffortResolved: thinking.mode === 'level' ? thinking.level : effort,
			contextWindow: config.contextWindow,
			// The window this chat's requests are measured against, which is what the model menu's
			// `Auto (…)` reads out.
			windowTokens: session ? ctx.agent.windowFor(session) : 0,
			// The catalog window, before any per-chat override: the context ladder is bounded by it.
			modelWindow: ctx.model.modelInfo(config.model)?.contextWindow ?? 0,
			modes: splitChoices(MODE_LABELS),
			approvals: splitChoices(APPROVAL_LABELS),
			sandboxes: splitChoices(SANDBOX_LABELS),
			generations: GENERATION_TRIGGERS.map((value) => ({ value, label: GENERATION_LABELS[value] })),
			// The composer's `/` menu: what `commands.handle()` would resolve, custom files included.
			commands: ctx.commands.suggestions(),
			// The composer's `$` menu: the skills a `$name` mention may load, one row each.
			skills: userSkills(ctx.catalog.skills).map((skill) => ({
				id: skill.id,
				name: skill.name,
				source: skill.source,
				scope: skill.scope,
				description: skill.description,
			})),
			model: config.model,
			modelLabel: ctx.model.describe(config.model),
			modelReady: cachedModelReady ?? ctx.model.known(config.model),
			setupHint: cachedSetupHint,
			// The active chat may pin its own model; the disconnect hint follows that one, not the
			// global default the composer pill shows.
			sessionModel: config.model,
			// Bridge health travels with the snapshot: a stale local pick must say why it cannot run.
			localHost: ctx.model.localStatus(),
			// The list of models to pick from is not part of this snapshot: `refreshModels()` posts it
			// on its own message, so a slow endpoint can never delay state.
			historyScope,
			sessionTotal: all.length,
			sessions: all
				.slice(0, 60)
				.map((item) => ({ id: item.id, title: item.title, active: item.id === session?.id, updatedAt: item.updatedAt })),
			todos: session ? ctx.agent.todos(session.id).map((todo) => ({ status: todo.status, text: todo.text })) : [],
			taskBoard: session ? ctx.orchestrator.board(session) : undefined,
		};
	};

	/** run_shell_readonly and start_shell carry the same command/description pair. */
	const SHELL_TOOL = /^(?:run_shell|start_shell)/;

	const shellArgument = (
		name: string | undefined,
		args: string | undefined,
		key: 'command' | 'description',
	): string | undefined => {
		if (!name || !SHELL_TOOL.test(name)) {
			return undefined;
		}
		try {
			const value = (JSON.parse(args ?? '{}') as Record<string, unknown>)[key];
			return typeof value === 'string' ? value : undefined;
		} catch {
			return undefined;
		}
	};

	/** A shell tool's command, kept whole so the expanded card can show it instead of the clipped JSON. */
	const shellCommand = (name: string | undefined, args: string | undefined): string | undefined =>
		shellArgument(name, args, 'command');

	/** The model's title for the call, normalized for one line and bounded for the webview. */
	const shellDescription = (name: string | undefined, args: string | undefined): string | undefined => {
		const text = shellArgument(name, args, 'description')?.replace(/\s+/g, ' ').trim();
		return text ? clip(text, 120) : undefined;
	};

	interface PlanInfo {
		name: string;
		relative: string;
		sessionId: string;
		/** The result revised an existing plan, so the card reads "Plan updated". */
		edited: boolean;
	}

	/** Plans whose preview already opened this turn: one per file, however often it was rewritten. */
	const previewedPlans = new Set<string>();

	/**
	 * The plan a card names. A recorded path wins, so a later `planDirectory` change cannot re-point
	 * an old card; without one (an older transcript) the current setting resolves it.
	 */
	const planTargetOf = (session: Session, name: unknown, relative?: unknown): PlanTarget | null => {
		const file = planFileName(name);
		if (!file) {
			return null;
		}
		const workspace = session.policy.workingDirectory || ctx.settings.workspace();
		const rootId = session.parentId ?? session.id;
		const recorded =
			typeof relative === 'string' && relative ? planPathForRecorded(workspace, rootId, { name: file, relative }) : undefined;
		return recorded ?? planTargetFor(workspace, session.policy.planDirectory, rootId, file);
	};

	/** The plan a successful plan write or edit recorded; undefined for a failed, stopped or unnamed call. */
	const planInfoOf = (session: Session | undefined, output: string | undefined): PlanInfo | undefined => {
		if (!session || !output) {
			return undefined;
		}
		const recorded = parsePlanResult(output);
		if (!recorded) {
			return undefined;
		}
		const target = planTargetOf(session, recorded.name, recorded.relative);
		return target
			? { name: target.name, relative: target.relative, sessionId: session.id, edited: recorded.edited === true }
			: undefined;
	};

	// The transcript is sent as turns: one prompt plus the steps the agent took for it. The webview
	// renders live turns and replayed turns with the same code, so the two always look the same.
	const stepPayload = (step: Step, session?: Session): unknown => ({
		kind: step.kind,
		text: step.text === undefined ? undefined : clip(step.text, 40_000),
		id: step.id,
		name: step.name,
		args: step.args === undefined ? undefined : clip(step.args, 2_000),
		command: shellCommand(step.name, step.args),
		description: shellDescription(step.name, step.args),
		result: step.result === undefined ? undefined : clip(step.result, 30_000),
		images: publicImages(step.images),
		// A thought's length in tokens, counted with the model's tokenizer when one is warmed: the
		// fold's summary reads it beside the duration, live and after a reload alike.
		tokens: step.kind === 'thought' ? countRaw(step.text ?? '') : undefined,
		// The conversation a delegation spawned, so its card can open the child view.
		subagentId:
			step.kind === 'tool' && step.id && session?.subagents && Object.hasOwn(session.subagents, step.id)
				? session.subagents[step.id]
				: undefined,
		// A recorded plan carries the file it wrote, so a replayed card keeps its Build/Preview buttons.
		plan: step.kind === 'tool' && isPlanWriterTool(step.name) ? planInfoOf(session, step.result) : undefined,
		// A fold marker carries the card's numbers and the summary it produced. The transcript itself
		// is untouched; the marker is presentation history stored beside it.
		note:
			step.kind === 'note' && step.note
				? {
						anchor: step.note.anchor,
						at: step.note.at,
						version: step.note.version,
						folded: step.note.folded,
						covers: step.note.covers,
						before: step.note.before,
						after: step.note.after,
						window: step.note.window,
						summary: clip(step.note.summary, 20_000),
					}
				: undefined,
		status: step.status,
		ms: step.ms,
		at: step.at,
	});

	/** The chat's quiet history in the webview's step shape; each card is already bounded by `addQuietReply`. */
	const quietRepliesPayload = (session: Session | undefined): unknown[] =>
		(session?.quietReplies ?? []).map((reply) => ({
			id: reply.id,
			// Where the card belongs in the transcript: the length quiet never moved. Drawn at that
			// boundary after every repaint, instead of piling up at the end of the chat.
			anchor: reply.anchor,
			text: reply.text,
			steps: (reply.steps ?? []).map((step) => stepPayload(step, session)),
		}));

	/** Whether editing this turn can offer to restore files: the journal knows a point at or after it. */
	const restorePossible = (session: Session | undefined, turn: Turn | undefined): boolean =>
		Boolean(
			session &&
				turn &&
				turn.promptAt !== undefined &&
				session.policy.workingDirectory &&
				ctx.get('checkpoints') &&
				markForRestore(session.marks, turn.promptAt),
		);

	const summaryMeta = (session: Session | undefined): Record<string, unknown> | undefined => {
		if (!session?.modelContext) {
			return undefined;
		}
		const coveredTurns = turnsOf(session.transcript).filter((turn) => turn.at <= session.modelContext!.covers).length;
		return {
			text: session.modelContext.summary,
			covers: session.modelContext.covers,
			version: session.modelContext.version,
			at: session.modelContext.at,
			model: session.modelContext.model,
			coveredTurns,
		};
	};

	/** Whether the prompt the host is about to draw has already reached the session transcript. */
	const pendingCommitted = (session: Session, pending: PendingPrompt): boolean =>
		session.transcript
			.slice(pending.fromLength)
			.some((message) => message.role === 'user' && message.content === pending.text);

	const history = (session: Session | undefined, before?: number, limit = 60) => {
		if (!session) {
			return { turns: [] as unknown[], summary: undefined, firstTurnIndex: undefined, totalTurns: 0, hasMore: false };
		}
		const run = runFor(session.id);
		const pendingPrompt = run?.pendingPrompt;
		// A resync can land while the host is still resolving references or compacting, before
		// `runTurn` commits the prompt. Publish it as the newest turn anyway, so the guest binds the
		// live stream to it instead of the previous, already settled turn.
		const pending =
			pendingPrompt && before === undefined && !pendingCommitted(session, pendingPrompt)
				? ({
						role: 'user',
						content: pendingPrompt.text,
						attachments: pendingPrompt.attachments,
						referenceSpans: pendingPrompt.referenceSpans,
						at: pendingPrompt.at,
					} as Message)
				: undefined;
		const all = turnsOf(pending ? [...session.transcript, pending] : session.transcript, 0, session.notes ?? []);
		// A prompt made only of picks has no text and no attachments yet; its picks are what the
		// redrawn live bubble has to show, or the turn would look empty until the first attachment.
		if (pending && all.length) {
			all[all.length - 1]!.references = pendingPrompt!.references;
		}
		const found = before === undefined ? all.length : all.findIndex((turn) => turn.index >= before);
		const end = found < 0 ? all.length : found;
		const page = Math.max(1, Math.min(limit, 200));
		const start = Math.max(0, end - page);
		// A quiet turn streams into a bubble of its own and an impersonation into the composer: neither
		// is a turn of the transcript, so a redraw must never re-arm the last persisted turn for them.
		const liveIndex =
			run && run.trigger !== 'quiet' && run.trigger !== 'impersonate'
				? all[all.length - 1]?.index
				: undefined;
		return {
			turns: all.slice(start, end).map((turn) => ({
				index: turn.index,
				// Only the turn the host is actually streaming may receive the live stream after a
				// redraw. A settled turn with a missing prompt must never be re-armed.
				live: turn.index === liveIndex,
				// The chat this turn belongs to, so a live turn re-attached from a redraw can match
				// the `turn-end` that settles it.
				sessionId: session.id,
				prompt: turn.prompt,
				...(turn.synthetic ? { synthetic: true } : {}),
				...(turn.origin ? { origin: turn.origin } : {}),
				...(turn.notice ? { notice: turn.notice } : {}),
				promptAttachments: ctx.attachments.publicAttachments(turn.promptAttachments),
				references: turn.references,
				// The pills of the stored prompt, so a redrawn turn paints what the composer wrote.
				referenceSpans: turn.promptSpans,
				// The reply variants and which one is showing: the webview draws `‹ n/m ›` from these.
				swipes: turn.swipes,
				swipeId: turn.swipeId,
				continued: turn.continued,
				// An edit can offer to restore files written since this prompt.
				files: restorePossible(session, turn),
				at: turn.at,
				startedAt: turn.startedAt,
				endedAt: turn.endedAt,
				steps: turn.steps.map((step) => stepPayload(step, session)),
			})),
			summary: summaryMeta(session),
			firstTurnIndex: all[start]?.index,
			totalTurns: all.length,
			hasMore: start > 0,
		};
	};

	/**
	 * The turn that just finished, so a live turn settles on the same numbers as a replayed one —
	 * including the transcript boundary (`at`) a later summary may cover.
	 */
	const settledTurn = (
		session: Session | undefined = ctx.sessions.active(),
	): { steps: unknown[]; at?: number; startedAt?: number; endedAt?: number; files?: boolean } => {
		const turns = turnsOf(session?.transcript ?? [], 0, session?.notes ?? []);
		const last = turns[turns.length - 1];
		return last
			? { steps: last.steps.map((step) => stepPayload(step, session)), at: last.at, startedAt: last.startedAt, endedAt: last.endedAt, files: restorePossible(session, last) }
			: { steps: [] };
	};

	/**
	 * The transcript each panel was last handed: which chat, and how much of it. Per client, so a
	 * second panel opening or a hidden view resyncing cannot redraw a live turn in another one.
	 */
	const published = new Map<vscode.Webview, { id: string; length: number; modelContextVersion?: number }>();

	/** The one place a panel is handed a transcript page: a reload, a chat switch, and every rewrite. */
	const publishTurns = (session: Session | undefined, only?: vscode.Webview): void => {
		for (const client of only ? [only] : clients) {
			if (session) {
				published.set(client, { id: session.id, length: session.transcript.length, modelContextVersion: session.modelContext?.version });
			} else {
				published.delete(client);
			}
		}
		post(
			{
				type: 'turns',
				sessionId: session?.id,
				// The persisted quiet history rides with the transcript, so a reload, a chat switch or a
				// hidden view gets it back; the live turn still delivers its own `quiet-reply`.
				quietReplies: quietRepliesPayload(session),
				// Decided here, beside the transcript it describes: a redraw after a hidden view is shown
				// may only re-attach a live stream to a turn the host is really running in this chat.
				running: session !== undefined && sessionRunning(session.id),
				...history(session),
			},
			only,
		);
	};

	/**
	 * The task a viewed child belongs to, plus every session that task spawned. The overlay's
	 * chip row reads this, so a finished worker cannot be mistaken for a finished delegation.
	 */
	const taskHeaderOf = (node: TaskNode | TaskBoardNode): { task: Record<string, unknown>; children: ReturnType<typeof taskChildrenOf> } => ({
		task: {
			id: node.id,
			title: node.title,
			status: node.status,
			role: node.role,
			...(node.rejection ? { rejection: { code: node.rejection.code, reason: node.rejection.reason } } : {}),
		},
		children: taskChildrenOf(node, (childId) => ctx.sessions.get(childId)),
	});

	/** A subagent's conversation as the overlay draws it; `undefined` when it is gone. */
	const subagentSnapshot = (id: string): Record<string, unknown> | undefined => {
		const session = ctx.sessions.get(id);
		if (!session?.parentId) {
			return undefined;
		}
		const root = ctx.sessions.get(session.parentId);
		const node = root?.taskGraph ? taskNodeOfChild(root.taskGraph, id) : undefined;
		return {
			type: 'subagent',
			id,
			title: session.title,
			subagent: session.subagent,
			done: session.subagentDone === true,
			...(node ? taskHeaderOf(node) : {}),
			turns: history(session).turns,
		};
	};

	/** One child's Task Graph metadata, cached while finished; a resume drops the entry. */
	const childMetaOf = (id: string): TaskGraphChildMeta | undefined => {
		const cached = childMetaCache.get(id);
		if (cached?.terminal) {
			return cached.meta;
		}
		const session = ctx.sessions.get(id);
		if (!session) {
			childMetaCache.delete(id);
			return undefined;
		}
		const meta: TaskGraphChildMeta = {
			subagent: session.subagent,
			subagentDone: session.subagentDone === true,
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
			usage: session.usage,
		};
		childMetaCache.set(id, { meta, terminal: session.subagentDone === true });
		return meta;
	};

	/** The Task Graph modal's payload for one chat. */
	const taskGraphPayload = (session: Session, board?: TaskBoard): Record<string, unknown> => {
		const current = board ?? ctx.orchestrator.board(session);
		if (!current) {
			return { type: 'task-graph', sessionId: session.id, view: null };
		}
		// The view asks for a child twice (once for the chip, once for its clock/tokens); one read
		// per child per payload is enough.
		const memo = new Map<string, TaskGraphChildMeta | undefined>();
		const lookup = (id: string): TaskGraphChildMeta | undefined => {
			if (!memo.has(id)) {
				memo.set(id, childMetaOf(id));
			}
			return memo.get(id);
		};
		return {
			type: 'task-graph',
			sessionId: session.id,
			view: taskGraphViewOf(current, lookup),
			root: {
				title: session.title,
				detail: statusDetail(session, ctx.agent.windowFor(session), false, pricedFor(ctx, session.policy.model)),
			},
		};
	};

	/** Posts the Task Graph to the guests whose map belongs to this chat. */
	const publishTaskGraph = (session: Session | undefined, board?: TaskBoard): void => {
		if (!session || !taskGraphViews.size) {
			return;
		}
		const payload = taskGraphPayload(session, board);
		for (const [client, sessionId] of taskGraphViews) {
			if (sessionId === session.id) {
				post(payload, client);
			}
		}
	};

	/** Child steps are frequent; coalesce the map's token/timer refresh into one trailing post. */
	const scheduleTaskGraph = (): void => {
		if (!taskGraphViews.size || taskGraphTimer) {
			return;
		}
		taskGraphTimer = setTimeout(() => {
			taskGraphTimer = undefined;
			const session = ctx.sessions.active();
			if (!session) {
				return;
			}
			const board = lastTaskBoard?.sessionId === session.id ? lastTaskBoard.board : ctx.orchestrator.board(session);
			publishTaskGraph(session, board);
		}, 750);
	};

	// A contribution changes the document itself (scripts/styles), and a webview's HTML cannot be
	// amended in place: reload it and let the ready handshake replay state and turns. A live turn is
	// left alone so its stream survives; the next refresh after it ends reloads.
	let assetsDirty = false;
	const rebuildAssets = (): void => {
		if (!clients.size) {
			return;
		}
		if (runs.size) {
			assetsDirty = true;
			return;
		}
		assetsDirty = false;
		const assets = webviewAssets();
		for (const client of clients) {
			client.html = chatDocument(client, extensionUri, assets);
		}
	};
	ctx.on('chatWebview/changed', rebuildAssets);

	/**
	 * The model list the composer offers, fetched off the state path: an endpoint that is slow or down
	 * must never stall a snapshot. `Llm` caches the lists, so a read per refresh is cheap; a request
	 * that lands while one is in flight folds into one more pass, so only the newest list is posted.
	 */
	let lastModels: Awaited<ReturnType<typeof ctx.model.availableModels>> | null = null;
	let lastSetup: ReturnType<typeof ctx.model.setupChoices> = [];
	let modelsInFlight: Promise<void> | null = null;
	let modelsDirty = false;

	const postModels = (only?: vscode.Webview): void => {
		if (lastModels) {
			post({ type: 'models', models: lastModels, setup: lastSetup }, only);
		}
	};

	const refreshModels = (refreshLocal = false): void => {
		// A guest that just (re)attached gets the list known now instead of waiting for a read.
		postModels();
		if (!clients.size) {
			return;
		}
		if (modelsInFlight) {
			modelsDirty = true;
			return;
		}
		modelsInFlight = (async () => {
			try {
				do {
					modelsDirty = false;
					lastModels = await ctx.model.availableModels(
						refreshLocal ? { refreshLocal: true, usableOnly: true } : { usableOnly: true },
					);
					// The chat's one setup entry is the "⚙ Configure a provider…" row at the end of the
					// menu; per-vendor setup rows belong to Settings → Models, not to the model list.
					lastSetup = [];
				} while (modelsDirty);
				postModels();
			} catch (error) {
				ctx.log.message(`model list failed: ${describe(error)}`);
			} finally {
				modelsInFlight = null;
			}
		})();
	};

	const refresh = (): void => {
		if (assetsDirty && !runs.size) {
			rebuildAssets();
		}
		const session = ctx.sessions.active();
		refreshState(session);
		refreshModels();
		void refreshChanges(session);
	};

	/** A chat that may have missed messages while hidden: forget what it was sent and hand it the session again. */
	const resyncClient = (webview: vscode.Webview): void => {
		published.delete(webview);
		refresh();
	};

	/** A hidden chat is not where the keyboard is. */
	const forgetFocus = (webview: vscode.Webview): void => {
		focusedClients.delete(webview);
		syncFocus();
	};

	/**
	 * A generation the transcript holds somewhere other than the turn that streamed it: a continue
	 * grows the reply before it, an impersonation is not written at all, and a swipe keeps the reply as
	 * one variant among several. The panel has to be handed the transcript again, or it keeps drawing a
	 * turn the session does not hold. A quiet turn writes nothing, so it is not one of these.
	 */
	const rewrote = (trigger: GenerationTrigger | undefined): boolean =>
		trigger !== undefined && trigger !== 'normal' && trigger !== 'quiet';

	/**
	 * How a finished generation reaches the panel when it did not land where it streamed: an
	 * impersonation is yours to send (the composer), a quiet turn is a card of its own — it is
	 * nowhere else — and an error or an unstreamed reply is said outright. `null` means the streamed
	 * turn said it.
	 */
	const deliver = (
		trigger: GenerationTrigger,
		text: string,
		streamed: boolean,
	): { type: 'notice' | 'command' | 'draft' | 'quiet-reply'; text: string } | null => {
		if (text.startsWith('Error:') || text.startsWith('Blocked by hook')) {
			return { type: 'notice', text };
		}
		if (trigger === 'impersonate') {
			return { type: 'draft', text };
		}
		if (trigger === 'quiet') {
			return { type: 'quiet-reply', text: text || '(no reply)' };
		}
		return streamed ? null : { type: 'command', text: text || '(no reply)' };
	};

	const setupStatus = async (session = ctx.sessions.active()): Promise<{ ready: boolean; hint: string }> => {
		const config = ctx.settings.get(session);
		const model = config.model;
		const known = ctx.model.known(model);
		const keyed = known ? await ctx.model.keyReady(model) : false;
		if (known && keyed) {
			return { ready: true, hint: '' };
		}
		if (!known) {
			return {
				ready: false,
				hint:
					model === 'auto'
						? 'No provider is configured — add one to start chatting.'
						: `Model "${model}" is unavailable — add a provider or pick another model.`,
			};
		}
		return { ready: false, hint: `${ctx.model.describe(model)} has no API key.` };
	};

	const refreshModelReady = (session = ctx.sessions.active()): void => {
		void setupStatus(session).then((status) => {
			if (status.ready === cachedModelReady && status.hint === cachedSetupHint) {
				return;
			}
			cachedModelReady = status.ready;
			cachedSetupHint = status.hint;
			refreshState(session);
		});
	};

	const refuseIfModelMissing = async (source?: vscode.Webview, text?: string): Promise<boolean> => {
		const status = await setupStatus();
		cachedModelReady = status.ready;
		cachedSetupHint = status.hint;
		if (status.ready) {
			return false;
		}
		post({ type: 'notice', text: status.hint }, source);
		post({ type: 'send-refused', ...(text ? { text } : {}) }, source);
		return true;
	};

	const refreshState = (session = ctx.sessions.active()): void => {
		if (!clients.size) {
			return;
		}
		// Composed and posted in one turn, so it is enqueued in call order with turn-start/turn-end: a
		// snapshot can never arrive behind the turn it describes.
		post(state(session));
		refreshModelReady(session);
		const activeRunning = sessionRunning(session?.id);
		if (panel) {
			panel.title = session ? `Comonad · ${trimTitle(session.title)}` : 'Comonad';
		}
		if (view) {
			view.description = session ? trimTitle(session.title) : '';
		}
		if (!session) {
			if ([...clients].some((client) => published.has(client))) {
				publishTurns(undefined);
			}
			return;
		}
		// A different chat, or one that was cut shorter behind the panel's back — a fork above, or an
		// edit: the panel has to be handed the transcript again, not left drawing what is gone. A chat
		// that merely grew is a turn the panel watched happen, with its own streaming to keep; while a
		// turn is running its own mid-flight compaction must not wipe the live stream. The guest
		// re-attaches to the running turn from this transcript (`resumeLive`), so a resync after a
		// reload or a hidden view still ends with the stream on the same turn.
		for (const client of clients) {
			const seen = published.get(client);
			const moved = seen?.id !== session.id;
			const cut = !activeRunning && seen?.id === session.id && session.transcript.length < seen.length;
			const summaryChanged = seen?.id === session.id && seen.modelContextVersion !== session.modelContext?.version;
			if (moved || cut || (!activeRunning && summaryChanged)) {
				publishTurns(session, client);
			} else if (activeRunning && summaryChanged) {
				// Never wipe a live stream for a summary card. The guest moves covered turns and updates the
				// card in place; the regular repaint after the turn settles the rest.
				post({ type: 'summary', sessionId: session.id, summary: summaryMeta(session) }, client);
				published.set(client, { ...seen!, modelContextVersion: session.modelContext?.version });
			}
		}
		// After a repaint, not before it: a card the guest already holds is deduped by id.
		postPendingApprovals();
		postPendingQuestions();
	};

	// Pending checkpoint changes: the list above the composer, with the per-file counts the review
	// would show. The journal is a feature plugin of its own, so without it the list is simply empty.
	let changesRun = 0;
	const refreshChanges = async (session = ctx.sessions.active()): Promise<void> => {
		if (!clients.size) {
			return;
		}
		// The journal announces every write: two reads can overlap, and the older answer must not
		// overwrite the newer list.
		const run = ++changesRun;
		const workspace = session?.policy.workingDirectory;
		const journal = ctx.get('checkpoints') as JournalApi | undefined;
		let files: unknown[] = [];
		if (session && workspace && journal) {
			try {
				const pending = await journal.pending(workspace, session.id, unsavedPaths(workspace));
				files = pending.files.map((file) => ({
					path: file.path,
					additions: file.additions,
					deletions: file.deletions,
					created: file.created,
					deleted: file.deleted,
					changedOutside: file.changedOutside,
					dirty: file.dirty,
				}));
			} catch {
				files = [];
			}
		}
		// Nothing pending: the list keeps the files that were reviewed instead of disappearing. Once
		// a new write is pending, that list is what matters and the reviewed one is left out.
		let reviewed: string[] = [];
		if (!files.length && session && workspace && journal) {
			try {
				reviewed = reviewedPaths(await journal.entries(workspace, session.id), {
					excludeComonad: ctx.settings.get().excludeComonadFromReview,
				});
			} catch {
				reviewed = [];
			}
		}
		if (run === changesRun) {
			post({ type: 'changes', files, reviewed });
		}
	};
	let changesTimer: NodeJS.Timeout | undefined;
	const changesSoon = (): void => {
		clearTimeout(changesTimer);
		changesTimer = setTimeout(() => {
			changesTimer = undefined;
			void refreshChanges();
		}, 60);
	};

	/** A chat switch or a metadata save needs the chat snapshot and changes — not the model list. */
	const refreshSession = (session = ctx.sessions.active()): void => {
		refreshState(session);
		void refreshChanges(session);
	};
	let sessionRefreshTimer: NodeJS.Timeout | undefined;
	const scheduleSessionRefresh = (): void => {
		clearTimeout(sessionRefreshTimer);
		sessionRefreshTimer = setTimeout(() => {
			sessionRefreshTimer = undefined;
			refreshSession();
		}, 25);
	};

	/** Only this panel's quiet turn accumulates; another trigger or chat is ignored. */
	const quietTraceFor = (ref: { sessionId: string }): QuietTrace | undefined => {
		const run = runFor(ref.sessionId);
		if (!run || run.trigger !== 'quiet') {
			return undefined;
		}
		run.quietTrace ??= { steps: [], tools: new Map() };
		return run.quietTrace;
	};

	const closeQuietThought = (trace: QuietTrace): void => {
		if (trace.open) {
			trace.open.step.ms = Math.max(0, Date.now() - trace.open.startedAt);
			trace.open = undefined;
		}
	};

	/** Freeze the open thought, clip every field, and hand back what the card should store. */
	const finishQuietTrace = (run: PanelRun): Step[] | undefined => {
		const trace = run.quietTrace;
		if (!trace) {
			return undefined;
		}
		closeQuietThought(trace);
		const steps = trace.steps
			.filter((step) => step.kind !== 'thought' || (step.text ?? '').trim())
			.map((step) => ({
				...step,
				text: step.text === undefined ? undefined : clip(step.text, 40_000),
				args: step.args === undefined ? undefined : clip(step.args, 2_000),
				result: step.result === undefined ? undefined : clip(step.result, 30_000),
			}));
		return steps.length ? steps : undefined;
	};

	// Stream the agent's events for this surface into the webview. Tokens arrive faster than a
	// webview can paint, so a short window folds them into one message per kind.
	const pendingStream = new Map<string, { text: string; reasoning: string }>();
	let streamTimer: NodeJS.Timeout | undefined;
	const flushStream = (): void => {
		clearTimeout(streamTimer);
		streamTimer = undefined;
		for (const [sessionId, pending] of pendingStream) {
			if (pending.reasoning) {
				postForSession(sessionId, { type: 'reasoning', text: pending.reasoning });
			}
			if (pending.text) {
				postForSession(sessionId, { type: 'text', text: pending.text });
			}
		}
		pendingStream.clear();
	};
	const queueStream = (sessionId: string, kind: 'text' | 'reasoning', text: string): void => {
		const pending = pendingStream.get(sessionId) ?? { text: '', reasoning: '' };
		pending[kind] += text;
		pendingStream.set(sessionId, pending);
		if (!streamTimer) {
			streamTimer = setTimeout(flushStream, 24);
		}
	};
	ctx.effect(() => () => flushStream());
	ctx.on('agent/token', (ref, text) => {
		if (ref.surface === SURFACE) {
			const trace = quietTraceFor(ref);
			if (trace) {
				// The answer has started: the thought that preceded it is over.
				closeQuietThought(trace);
			}
			const run = runFor(ref.sessionId);
			if (run) {
				run.streamed = true;
			}
			if (activeSession(ref.sessionId)) {
				queueStream(ref.sessionId, 'text', text);
			}
		}
	});
	ctx.on('agent/reasoning', (ref, text) => {
		if (ref.surface === SURFACE) {
			const trace = quietTraceFor(ref);
			if (trace) {
				if (!trace.open) {
					const step: Step = { kind: 'thought', text: '', at: Date.now() };
					trace.steps.push(step);
					trace.open = { step, startedAt: Date.now() };
				}
				trace.open.step.text = `${trace.open.step.text ?? ''}${text}`;
			}
			if (activeSession(ref.sessionId)) {
				queueStream(ref.sessionId, 'reasoning', text);
			}
		}
	});
	// A new turn may rewrite or revise the same plan: its preview is opened again, once per file.
	ctx.on('agent/turn-start', (ref) => {
		if (ref.surface === SURFACE) {
			previewedPlans.clear();
		}
	});
	ctx.on('agent/tool-start', (ref, call) => {
		if (ref.surface === SURFACE) {
			flushStream();
			const trace = quietTraceFor(ref);
			if (trace) {
				closeQuietThought(trace);
				const step: Step = {
					kind: 'tool',
					id: call.id,
					name: call.name,
					args: clip(call.arguments, 2_000),
					status: 'running',
					at: Date.now(),
				};
				trace.steps.push(step);
				trace.tools.set(call.id, { step, startedAt: Date.now() });
			}
			const run = runFor(ref.sessionId);
			if (run) {
				run.streamed = true;
			}
			if (activeSession(ref.sessionId)) {
				postForSession(ref.sessionId, {
					type: 'tool-start',
					id: call.id,
					name: call.name,
					args: clip(call.arguments, 2_000),
					command: shellCommand(call.name, call.arguments),
					description: shellDescription(call.name, call.arguments),
				});
			}
		}
	});
	ctx.on('agent/tool-result', (ref, call, output, images) => {
		if (ref.surface !== SURFACE) {
			return;
		}
		const entry = quietTraceFor(ref)?.tools.get(call.id);
		if (entry) {
			entry.step.result = clip(output, 30_000);
			entry.step.status = output.startsWith('Error:') ? 'error' : 'ok';
			entry.step.images = images;
			entry.step.ms = Math.max(0, Date.now() - entry.startedAt);
		}
		// Route by the turn's own session: a switch mid-turn must not target the chat now on screen.
		const session = ctx.sessions.get(ref.sessionId);
		const plan = isPlanWriterTool(call.name) ? planInfoOf(session, output) : undefined;
		if (activeSession(ref.sessionId)) {
			postForSession(ref.sessionId, {
				type: 'tool-result',
				id: call.id,
				output: clip(output, 30_000),
				images: publicImages(images),
				plan,
			});
		}
		// The plan is written or edited; open its preview once per file and turn. The preview joins the
		// rightmost editor column and refreshes itself when the plan is rewritten again.
		if (plan && session) {
			const key = `${plan.sessionId}:${plan.relative || plan.name}`;
			if (!previewedPlans.has(key)) {
				previewedPlans.add(key);
				void openPlanPreview(session, plan.name, plan.relative, undefined, true);
			}
		}
	});
	ctx.on('agent/attachments', (ref, attachments) => {
		if (ref.surface === SURFACE && activeSession(ref.sessionId)) {
			postForSession(ref.sessionId, {
				type: 'attachments',
				attachments: ctx.attachments.publicAttachments(attachments),
			});
		}
	});
	ctx.on('agent/notice', (ref, text, detail) => {
		if (ref.surface !== SURFACE || !activeSession(ref.sessionId)) {
			return;
		}
		// A fold is not a loose line: the card belongs to the turn that folded, at the point it
		// happened, and the guest applies it only to the chat it is showing.
		if (detail?.kind === 'compaction') {
			postForSession(ref.sessionId, { type: 'compaction', note: detail.note });
			return;
		}
		postForSession(ref.sessionId, { type: 'notice', text });
	});
	// A request is about to be sent and the chat has never been measured: paint its local estimate,
	// marked `~`, so the context share is visible during the first reply. Status-only, like the
	// listener below; the first measurement replaces this line.
	ctx.on('agent/estimate', (ref, estimated) => {
		estimates.set(ref.sessionId, {
			window: estimated.window,
			windowSource: estimated.windowSource,
			context: estimated.context,
		});
		const detail = sessionDetail(
			{ usage: estimated.usage, turnIndex: estimated.turnIndex },
			pricedFor(ctx, ctx.sessions.get(ref.sessionId)?.policy.model),
		);
		post({
			type: 'status',
			sessionId: ref.sessionId,
			card: contextCardOf({
				snapshot: estimated.context,
				window: estimated.window,
				windowSource: estimated.windowSource,
				sessionDetail: detail,
			}),
		});
	});
	// A model step finished: update the context card alone. Deliberately not a state() snapshot —
	// that reads the chat back from disk, where a live turn's usage has not landed, and re-runs
	// transcript/summary reconciliation. The guest applies it only to the chat it is showing.
	ctx.on('agent/usage', (ref, measured) => {
		// The provider's count is authoritative from now on; the provisional card is obsolete.
		estimates.delete(ref.sessionId);
		const detail = sessionDetail(measured, pricedFor(ctx, ctx.sessions.get(ref.sessionId)?.policy.model));
		post({
			type: 'status',
			sessionId: ref.sessionId,
			card: contextCardOf({
				measured: measured.lastInputTokens,
				snapshot: measured.context,
				window: measured.window,
				windowSource: measured.windowSource,
				sessionDetail: detail,
			}),
		});
	});
	// The card gains its "Open session" link as soon as the child exists, while the call still runs.
	ctx.on('agent/subagent-start', (ref, info) => {
		if (ref.surface === SURFACE && activeSession(ref.sessionId)) {
			postForSession(ref.sessionId, { type: 'subagent-start', ...info });
		}
	});
	// A turn this surface did not stream still wrote the chat. A wake turn (a task update) runs with
	// `surface: 'system'`, so not one of its events reaches the guest, and the transcript it grew looks
	// like a turn this guest watched: the repaint heuristic skips it and the chat keeps drawing the
	// transcript from before it until a reload rebuilds the webview. Hand every guest the chat again.
	const resyncEveryone = (): void => {
		published.clear();
		refresh();
		// One line per wake turn: the Output channel shows the repaint that used to need a reload.
		ctx.log.message('chat: repainted after a turn this surface did not stream');
	};
	ctx.on('agent/turn-end', (ref) => {
		if (ref.surface === SURFACE) {
			flushStream();
		}
		// Neither this panel's own turn (the guest streamed it, and a replay would drop what it
		// animated) nor a child run or a chat this panel is not showing.
		if (
			!repaintsAfterForeignTurn({
				surface: ref.surface,
				sessionId: ref.sessionId,
				ownSurface: SURFACE,
				activeSessionId: ctx.sessions.active()?.id,
			})
		) {
			return;
		}
		// A turn this panel did not stream ended. A notification wake runs on the `system` surface and
		// can end exactly while a user prompt preempts it, after `send()` has already set `running`; the
		// transcript is the only place this guest can get its card and steps. Replay it: the pending
		// user prompt rides along as the live turn, so the replay re-attaches this panel's own stream
		// instead of cutting it.
		resyncEveryone();
	});
	// The task board belongs to the root chat; a child's events never repaint the parent's overview.
	ctx.on('orchestrator/changed', (id, board) => {
		if (ctx.sessions.active()?.id !== id) {
			return;
		}
		post({ type: 'task-board', board: board ?? null });
		lastTaskBoard = board ? { sessionId: id, board } : undefined;
		// An open overlay follows the task's chip row: a verifier attaching, a status flipping, or
		// the graph going away all arrive here without redrawing the child's transcript.
		for (const [client, viewed] of subagentViews) {
			const node = board?.nodes.find(
				(candidate) => candidate.subagentSessionId === viewed || (candidate.verificationSessionIds ?? []).includes(viewed),
			);
			post({ type: 'subagent-children', id: viewed, ...(node ? taskHeaderOf(node) : { task: undefined, children: [] }) }, client);
		}
		// The Task Graph follows the same event; a missing board closes the map.
		publishTaskGraph(ctx.sessions.active(), board);
	});
	// A watched subagent gained a step, finished or failed: repaint the open overlay only.
	ctx.on('subagent/changed', (id) => {
		// A resumed child reuses its session, so the finished metadata cached for it is stale.
		childMetaCache.delete(id);
		if (!subagentViews.size) {
			scheduleTaskGraph();
			return;
		}
		// One root lookup per event even when several overlays are open.
		const graphs = new Map<string, TaskGraph | undefined>();
		const graphOf = (rootId: string): TaskGraph | undefined => {
			if (!graphs.has(rootId)) {
				graphs.set(rootId, ctx.sessions.get(rootId)?.taskGraph);
			}
			return graphs.get(rootId);
		};
		for (const [client, viewed] of subagentViews) {
			if (viewed === id) {
				const snapshot = subagentSnapshot(id);
				if (snapshot) {
					post(snapshot, client);
				}
				continue;
			}
			// A sibling changed: only the chip row moves. Its own transcript stays where it is.
			const session = ctx.sessions.get(viewed);
			const graph = session?.parentId ? graphOf(session.parentId) : undefined;
			const node = graph ? taskNodeOfChild(graph, viewed) : undefined;
			if (!node) {
				continue;
			}
			if (node.subagentSessionId !== id && !(node.verificationSessionIds ?? []).includes(id)) {
				continue;
			}
			post({ type: 'subagent-children', id: viewed, ...taskHeaderOf(node) }, client);
		}
		scheduleTaskGraph();
	});
	// One refresh answers a burst of events: a settings save moves `settings/changed` and the tools it
	// writes through move `tools/changed` a moment later — the panel needs one repaint, not two.
	let refreshTimer: NodeJS.Timeout | undefined;
	const refreshSoon = (): void => {
		clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			refresh();
		}, 50);
	};
	ctx.on('sessions/changed', scheduleSessionRefresh);
	ctx.on('settings/changed', () => {
		mentionFiles.clear();
		refreshSoon();
	});
	// Storing or clearing a key changes which rows the model menu can actually run.
	ctx.on('llm/keys-changed', refreshSoon);
	// The local catalog is loaded asynchronously (and changes when local providers
	// are edited), so the merged model menu must re-read it without reopening the panel.
	ctx.on('model/catalog-changed', () => refreshModels());
	// A local edit forces the local read only; remote provider lists stay on their cache.
	ctx.on('model/local-catalog-changed', () => refreshModels(true));
	// A lease that expired does not change the list, but the status line above the composer must
	// stop claiming a local model runs while the bridge is down.
	ctx.on('model/local-status-changed', refreshState);
	ctx.on('checkpoints/changed', changesSoon);
	// The `/` menu is state, not a query: a new command (a plugin mounting, a file written) repaints it.
	ctx.on('commands/changed', refreshSoon);
	ctx.on('catalog/changed', refreshSoon);

	// Approvals for panel turns are answered by the webview buttons.
	ctx.on('approval/request', (request, next): Promise<ApprovalDecision> | ApprovalDecision => {
		if (request.surface !== SURFACE || !clients.size) {
			return next();
		}
		if (request.signal.aborted) {
			return 'deny';
		}
		return new Promise<ApprovalDecision>((resolvePromise) => {
			const id = `ap-${++seq}`;
			const payload = {
				type: 'approval',
				id,
				sessionId: request.sessionId,
				reason: request.reason,
				// The approval is a decision about the whole call, so the prompt keeps the argument
				// that matters (a shell command, a path) in full; 8k is a display bound, not a summary.
				calls: request.calls.map((call) => ({ name: call.name, args: preview(call.arguments, 8_000) })),
			};
			const pending: PendingApproval = {
				sessionId: request.sessionId,
				payload,
				resolve: (answer) => {
					request.signal.removeEventListener('abort', withdraw);
					approvals.delete(id);
					resolvePromise(answer);
				},
			};
			const withdraw = (): void => {
				if (!approvals.has(id)) {
					return;
				}
				approvals.delete(id);
				request.signal.removeEventListener('abort', withdraw);
				resolvePromise('deny');
				post({ type: 'approval-withdraw', ids: [id] });
			};
			approvals.set(id, pending);
			request.signal.addEventListener('abort', withdraw, { once: true });
			// A card belongs to the chat that asked; a switch away keeps it pending for the way back.
			if (request.sessionId === ctx.sessions.active()?.id) {
				post(payload);
			}
		});
	});

	// Questions from `ask_user` (and plugin tools) for panel turns are answered by the webview card.
	ctx.on('question/request', (request, next): Promise<string[]> | string[] => {
		if (request.surface !== SURFACE) {
			return next();
		}
		// A stopped turn answers itself. Otherwise the panel owns the question even with no guest:
		// it waits in `questions` (the turn blocks) and the next ready/refresh replays its card.
		if (request.signal.aborted) {
			return [];
		}
		return new Promise<string[]>((resolvePromise) => {
			const id = `q-${++seq}`;
			const offered = Array.isArray(request.options)
				? request.options
						.filter((option): option is string => typeof option === 'string')
						.slice(0, MAX_QUESTION_OPTIONS)
				: [];
			const options = offered.length ? offered : undefined;
			const multi = options !== undefined && request.multi === true;
			const payload = {
				type: 'question',
				id,
				sessionId: request.sessionId,
				question: clip(String(request.question ?? ''), MAX_QUESTION_CHARS),
				...(options ? { options, multi } : {}),
			};
			const pending: PendingQuestion = {
				sessionId: request.sessionId,
				options,
				multi,
				payload,
				notified: false,
				resolve: (answers) => {
					request.signal.removeEventListener('abort', withdraw);
					questions.delete(id);
					resolvePromise(answers);
				},
			};
			const withdraw = (): void => {
				if (!questions.has(id)) {
					return;
				}
				questions.delete(id);
				request.signal.removeEventListener('abort', withdraw);
				resolvePromise([]);
				post({ type: 'question-withdraw', ids: [id] });
			};
			questions.set(id, pending);
			request.signal.addEventListener('abort', withdraw, { once: true });
			// A card belongs to the chat that asked; a switch away keeps it pending for the way back.
			if (request.sessionId === ctx.sessions.active()?.id) {
				post(payload);
			}
			if (!clients.size) {
				notifyQuestion(pending);
			}
		});
	});

	/** Hand the guest the cards of the chat now on screen, e.g. after a switch or a reload. */
	const postPendingApprovals = (): void => {
		const active = ctx.sessions.active()?.id;
		for (const approval of approvals.values()) {
			if (approval.sessionId === active) {
				post(approval.payload);
			}
		}
	};

	/** The same replay for questions: only the chat on screen gets its card back. */
	const postPendingQuestions = (): void => {
		const active = ctx.sessions.active()?.id;
		for (const question of questions.values()) {
			if (question.sessionId === active) {
				post(question.payload);
			}
		}
	};

	/**
	 * Turns the composer's pastes and data URLs into stored references. The webview is not trusted:
	 * the bytes are sniffed again by the store, and the types, counts and sizes are checked here.
	 * Pasted text is already in memory and has no bytes to sniff; it is a user note on the message.
	 */
	const ingestAttachments = async (value: unknown): Promise<{ attachments: AttachmentPart[]; problem?: string }> => {
		if (!Array.isArray(value) || value.length === 0) {
			return { attachments: [] };
		}
		const attachments: AttachmentPart[] = [];
		const problems: string[] = [];
		let imageBytes = 0;
		let documentBytes = 0;
		let pdfHint = false;
		let texts = 0;
		let media = 0;
		let textLimit = false;
		let mediaLimit = false;
		const entries = value.slice(0, MAX_IMAGES_PER_MESSAGE + MAX_PASTED_TEXTS);
		for (const entry of entries) {
			const item = entry as { kind?: unknown; data?: unknown; name?: unknown; text?: unknown };
			if (item.kind === 'text') {
				if (texts >= MAX_PASTED_TEXTS) {
					if (!textLimit) {
						textLimit = true;
						problems.push(`only ${MAX_PASTED_TEXTS} pasted texts are sent at a time`);
					}
					continue;
				}
				const pasted = asPastedTextAttachment(item);
				if (!pasted.part) {
					problems.push('a pasted text was empty');
					continue;
				}
				texts += 1;
				attachments.push(pasted.part);
				if (pasted.clipped !== undefined) {
					problems.push(
						`a pasted text was ${pasted.clipped.toLocaleString()} characters; only the first ${MAX_PASTED_TEXT_CHARS.toLocaleString()} were kept`,
					);
				}
				continue;
			}
			if (media >= MAX_IMAGES_PER_MESSAGE) {
				if (!mediaLimit) {
					mediaLimit = true;
					problems.push(`only ${MAX_IMAGES_PER_MESSAGE} images or PDFs are sent at a time`);
				}
				continue;
			}
			media += 1;
			const dataUrl = typeof item.data === 'string' ? item.data : '';
			const name = typeof item.name === 'string' ? item.name : undefined;
			const pdf = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
			const image = pdf ? null : /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
			if (!pdf && !image) {
				problems.push('an attachment was not a supported image or PDF');
				continue;
			}
			const base64 = (pdf ? pdf[1] : image![2])!.replace(/\s+/g, '');
			const limit = pdf ? MAX_DOCUMENT_BYTES : MAX_IMAGE_BYTES;
			if (base64.length > Math.ceil((limit * 4) / 3) + 64) {
				problems.push(pdf ? 'a PDF is over the 20 MiB limit' : 'an image is over the 4 MiB limit');
				continue;
			}
			const data = Buffer.from(base64, 'base64');
			if (pdf) {
				if (documentBytes + data.byteLength > MAX_DOCUMENT_BYTES * 2) {
					problems.push('the PDFs together are over the 40 MiB limit');
					break;
				}
				try {
					const stored = await ctx.attachments.putDocument(data, name);
					attachments.push({ ...stored, origin: 'user' });
					documentBytes += data.byteLength;
					if (!pdfHint && !ctx.references.supports('pdf')) {
						pdfHint = true;
						problems.push('PDF text extraction needs the PDF documents plugin');
					}
				} catch (error) {
					problems.push(describe(error));
				}
				continue;
			}
			if (imageBytes + data.byteLength > MAX_TOTAL_IMAGE_BYTES) {
				problems.push('the images together are over the 12 MiB limit');
				break;
			}
			try {
				const stored = await ctx.attachments.putImage(data, name);
				attachments.push({ ...stored, origin: 'user' });
				imageBytes += data.byteLength;
			} catch (error) {
				problems.push(describe(error));
			}
		}
		if (value.length > entries.length) {
			problems.push('only the first attachments were sent');
		}
		return { attachments, problem: problems.length ? `Attachment(s) skipped: ${problems.join('; ')}.` : undefined };
	};

	/**
	 * Runs one composer prompt. `references` is what the resolver reads and `spans` is where those
	 * picks sit in `text`: both are the composer's, so a command that takes the turn over drops them
	 * together rather than resolving a pick into a turn that will not present it.
	 */
	const send = async (
		text: string,
		incoming: unknown,
		references: ReferenceRequest[],
		spans: ReferenceSpan[],
		source?: vscode.Webview,
	): Promise<void> => {
		const active = ctx.sessions.active();
		if (active && sessionRunning(active.id)) {
			post({ type: 'notice', text: 'A turn is already running in this chat — Stop it or wait for it to finish.' }, source);
			post({ type: 'send-refused' }, source);
			return;
		}
		// Slash commands such as `/help` still run with no provider. A model turn does not.
		if (!slashName(text.trim()) && (await refuseIfModelMissing(source))) {
			return;
		}
		const run: PanelRun = {
			sessionId: active?.id ?? '',
			trigger: 'normal',
			controller: new AbortController(),
			streamed: false,
			stopped: false,
			quietTrace: null,
		};
		if (active) {
			runs.set(active.id, run);
		}
		let turnSession = active?.id ?? null;
		let started = false;
		let handledByCommand = false;
		let rewrite = false;
		let refused = false;
		let quietTurn = false;
		const restoreText = text.trim();
		let settled: ReturnType<typeof deliver> = null;
		try {
			const input = text.trim();
			const { attachments, problem } = await ingestAttachments(incoming);
			if (run.controller.signal.aborted) {
				return;
			}
			if (problem) {
				post({ type: 'notice', text: problem }, source);
			}
			if (!input && !attachments.length && !references.length) {
				return;
			}
			// The turn needs a real chat before the panel draws it. A first prompt in a workspace with
			// no chat creates the session inside runTurn — too late: turn-start would carry no id, and a
			// transcript redraw during the turn could not re-attach the live stream, leaving every later
			// tool result as a loose notice. Resolving it here also marks the chat published, so the
			// sessions/changed this creation emits cannot hand the panels a second transcript mid-turn.
			const opened = ctx.sessions.active();
			const session = opened ?? ctx.sessions.ensureActive(ctx.agent.policyFor());
			if (!opened) {
				for (const client of clients) {
					published.set(client, {
						id: session.id,
						length: session.transcript.length,
						modelContextVersion: session.modelContext?.version,
					});
				}
			}
			if (run.sessionId && run.sessionId !== session.id && runs.get(run.sessionId) === run) {
				runs.delete(run.sessionId);
			}
			run.sessionId = session.id;
			runs.set(session.id, run);
			turnSession = session.id;
			started = true;
			post({
				type: 'turn-start',
				text: input,
				sessionId: turnSession,
				attachments: ctx.attachments.publicAttachments(attachments),
				references,
				referenceSpans: spans,
			});
			// A command answers through the surface, and a redraw — `/compact` replaces the transcript —
			// would wipe an answer that was already on screen. The answers are held back until the
			// command is through; its progress is shown as it goes.
			const answers: string[] = [];
			const flush = (): void => {
				for (const answer of answers.splice(0)) {
					postForSession(turnSession ?? '', { type: 'command', text: answer });
				}
			};
			const surface = {
				markdown: (markdown: string) => answers.push(markdown),
				progress: (markdown: string) => postForSession(turnSession ?? '', { type: 'notice', text: markdown }),
			};
			const before = ctx.sessions.active()?.transcript.length ?? 0;
			const beforeSummary = ctx.sessions.active()?.modelContext?.version;
			// Skill picks load their skills into the turn text before the command layer or the
			// model reads the prompt. `input` stays the text the composer measured its pills against —
			// `turn-start` already displayed it — while `prompt` is what runs. A slash input is never
			// expanded: its arguments are the command's, and `$ARGUMENTS` in a command file is a
			// template placeholder, not a mention.
			let prompt = input;
			if (!slashName(input)) {
				const expansion = expandSkillMentions(ctx.catalog.skills, input, spans);
				for (const notice of expansion.notices) {
					post({ type: 'notice', text: notice }, source);
				}
				for (const { skill } of expansion.loads) {
					ctx.audit.write(session.id, {
						kind: 'skill',
						skill: skill.id,
						source: skill.source,
						scope: skill.scope,
						path: skill.path,
						hash: skill.hash,
						via: 'mention',
					});
				}
				if (expansion.loads.length) {
					prompt = expansion.text;
				}
			}
			const handled = await ctx.commands.handle(undefined, prompt, surface);
			// `/quiet` reaches the panel as a slash command first: the type is only known now, and the
			// transcript it leaves untouched must not be replayed to the panel as if a turn had landed.
			run.trigger = handled.trigger ?? 'normal';
			quietTurn = run.trigger === 'quiet';
			// A Stop during command handling ends the turn here; the slash command itself is not
			// cancellable, so the turn waits for it but never starts the model afterwards.
			if (run.controller.signal.aborted) {
				return;
			}
			if (handled.done) {
				handledByCommand = true;
				// A command can rewrite the chat itself, or move only the model context (`/compact`).
				// Either way the panel is handed the new page before the command's own answer.
				const active = ctx.sessions.active();
				turnSession = active?.id ?? turnSession;
				if (active && (active.transcript.length !== before || active.modelContext?.version !== beforeSummary)) {
					publishTurns(active);
				}
				flush();
				if (handled.result && !run.streamed) {
					postForSession(turnSession ?? '', { type: 'command', text: handled.result });
				}
				if (attachments.length) {
					post({ type: 'notice', text: 'Commands do not use attachments; the attachment(s) were not sent.' }, source);
				}
				// A command answers the prompt itself: the picks it cannot read are dropped here — with
				// the pills that place them — not resolved against a turn the command already took over.
				if (references.length || spans.length) {
					post({ type: 'notice', text: 'Commands do not use references; the reference(s) were not sent.' }, source);
				}
				return;
			}
			// A command that hands the turn over (`/review`) says what it printed first, and then
			// the turn's own streaming takes over.
			flush();
			const turnText = handled.text ?? prompt;
			// A command that rewrote the prompt (`/review`) names text the composer never measured: the
			// offsets point into the old body, so the stored prompt carries no pills. A skill
			// expansion keeps the composer's own text as the exact suffix of the turn text, so every
			// span moves wholesale by `turnText.length - input.length` — a pill's notation still reads
			// back verbatim and ingest still accepts it. Anything else that rewrote the text clears the
			// spans: their offsets would point at prose the composer never measured. A refusal still
			// hands the composer back its own text, so the spans survive for that draft.
			const shift = turnText.length - input.length;
			let storedSpans =
				shift >= 0 && turnText.endsWith(input)
					? spans.map((span) => ({ ...span, start: span.start + shift, end: span.end + shift }))
					: [];
			// Only a normal prompt carries picks. A generation trigger (`/quiet`, `/swipe`,
			// `/regenerate`, `/impersonate`, `/continue`) answers from the transcript, so its references
			// are dropped with a notice rather than resolved into a turn that will not present them.
			if ((references.length || spans.length) && (handled.trigger ?? 'normal') !== 'normal') {
				post({ type: 'notice', text: 'This generation type does not use references; the reference(s) were not sent.' }, source);
				references = [];
				spans = [];
				storedSpans = [];
			}
			if ((handled.trigger ?? 'normal') === 'normal' && (turnText.trim() || references.length)) {
				run.pendingPrompt = {
					sessionId: session.id,
					text: turnText,
					attachments,
					references,
					referenceSpans: storedSpans,
					at: Date.now(),
					fromLength: session.transcript.length,
				};
			}
			const result = await ctx.agent.runTurn({
				text: turnText,
				attachments,
				references,
				referenceSpans: storedSpans,
				sessionId: session.id,
				policy: handled.policy,
				trigger: handled.trigger,
				surface: SURFACE,
				signal: run.controller.signal,
			});
			turnSession = result.sessionId;
			run.stopped ||= result.stopped === true;
			refused = result.promptKept === false;
			// `/continue`, `/impersonate`, `/swipe`, `/regenerate` and `/quiet` are the ▾ menu from the
			// keyboard, so their answer is delivered the same way the menu's is.
			settled = result.stopped && !result.text ? null : deliver(handled.trigger ?? 'normal', result.text, run.streamed);
			rewrite = rewrote(handled.trigger);
		} finally {
			run.pendingPrompt = undefined;
			if (runs.get(run.sessionId) === run) {
				runs.delete(run.sessionId);
			}
			const settledSession = ctx.sessions.get(turnSession ?? '') ?? ctx.sessions.active();
			const quietSteps = settled?.type === 'quiet-reply' ? finishQuietTrace(run) : undefined;
			// Persist before `turn-end`: a reload between the two messages must still find the card.
			const stored =
				settled?.type === 'quiet-reply' && turnSession
					? ctx.sessions.addQuietReply(turnSession, { text: settled.text, at: Date.now(), steps: quietSteps })
					: undefined;
			if (rewrite || refused) {
				publishTurns(settledSession);
			}
			if (started) {
				// A quiet turn streams into a bubble that is not a turn of the chat: the guest removes it
				// on this flag, and the transcript steps sent with a normal turn-end do not apply to it.
				post({
					type: 'turn-end',
					sessionId: settledSession?.id ?? turnSession,
					stopped: run.stopped,
					command: handledByCommand,
					...(quietTurn ? { quiet: true } : settledTurn(settledSession)),
				});
			} else {
				// Nothing was accepted (empty input, attachment failure, or a stop before turn-start):
				// tell the guest its pending send is over; the text is still in the composer.
				post({ type: 'send-refused' }, source);
			}
			// After the redraw: a notice, a quiet reply and a draft have nowhere else to be read.
			if (settled) {
				if (settled.type === 'quiet-reply') {
					// The host's trace is authoritative: it survives a hidden view or a reload mid-turn,
					// where the guest never harvested the bubble's steps.
					post({
						...settled,
						sessionId: turnSession,
						...(stored
							? { id: stored.id, anchor: stored.anchor, steps: quietSteps?.map((step) => stepPayload(step, settledSession)) }
							: {}),
					});
				} else {
					postForSession(settledSession?.id ?? turnSession ?? '', settled);
				}
			}
			if (refused && (restoreText || references.length)) {
				// A refused prompt keeps the text it was typed with, the picks it carries and the pills
				// that place them, so sending again is one keystroke and not a second trip through the
				// picker.
				postForSession(settledSession?.id ?? turnSession ?? '', {
					type: 'draft',
					text: restoreText,
					references,
					referenceSpans: spans,
				});
			}
			refresh();
		}
	};

	/** The generation types the composer's ▾ menu offers: upstream's own list, in its order. */
	const generate = async (trigger: GenerationTrigger, text = ''): Promise<void> => {
		const session = ctx.sessions.active();
		if (!session) {
			return;
		}
		if (sessionRunning(session.id)) {
			post({ type: 'notice', text: 'A turn is already running in this chat — Stop it or wait for it to finish.' });
			post({ type: 'send-refused', ...(trigger === 'quiet' && text ? { text } : {}) });
			return;
		}
		if (await refuseIfModelMissing(undefined, trigger === 'quiet' ? text : undefined)) {
			return;
		}
		const turns = turnsOf(session.transcript);
		const last = turns[turns.length - 1];
		if (trigger === 'swipe' || trigger === 'regenerate') {
			if (!last) {
				post({ type: 'notice', text: 'There is nothing to generate again yet.' });
				return;
			}
		}
		if (trigger === 'continue' && !last) {
			// Nothing to carry on: the answer would have no message to be written into.
			post({ type: 'notice', text: 'There is nothing to continue yet.' });
			return;
		}
		if (trigger === 'quiet' && !text.trim()) {
			// A quiet generation is never written down, so its prompt has to be the one in the box.
			post({ type: 'notice', text: 'Quiet needs a prompt in the box — say what to ask privately.' });
			return;
		}
		const run: PanelRun = {
			sessionId: session.id,
			trigger,
			controller: new AbortController(),
			streamed: false,
			stopped: false,
			quietTrace: null,
		};
		runs.set(session.id, run);
		// A swipe and a regenerate replace the last reply in place: the webview swaps that turn for the
		// streaming one, and the variants it had are handed over so nothing the reader saw is lost.
		const replaces = trigger === 'swipe' || trigger === 'regenerate' ? last?.index : undefined;
		// A continue is not a turn of its own: its reply is written into the message it carries on, so
		// the webview grows that message instead of opening a second one.
		const continues = trigger === 'continue' ? last?.index : undefined;
		// An impersonation is not a turn of its own either: it is written into the composer, the way
		// upstream's own button does, so the webview streams it there instead of into the chat.
		post({
			type: 'turn-start',
			text,
			sessionId: session.id,
			replaces,
			continues,
			draft: trigger === 'impersonate',
			// A swipe or a regenerate replaces the reply in place; the prompt's attachments stay with it.
			attachments: ctx.attachments.publicAttachments(replaces !== undefined ? last?.promptAttachments : undefined),
		});
		let settled: ReturnType<typeof deliver> = null;
		let refused = false;
		try {
			const result = await ctx.agent.runTurn({
				text,
				sessionId: session.id,
				trigger,
				surface: SURFACE,
				signal: run.controller.signal,
			});
			run.stopped ||= result.stopped === true;
			refused = result.promptKept === false;
			settled = result.stopped && !result.text ? null : deliver(trigger, result.text, run.streamed);
		} finally {
			if (runs.get(run.sessionId) === run) {
				runs.delete(run.sessionId);
			}
			const quietSteps = settled?.type === 'quiet-reply' ? finishQuietTrace(run) : undefined;
			// Persist before `turn-end`: a reload between the two messages must still find the card.
			const stored =
				settled?.type === 'quiet-reply'
					? ctx.sessions.addQuietReply(session.id, { text: settled.text, at: Date.now(), steps: quietSteps })
					: undefined;
			// A continue, an impersonation and the swipes rewrite what the panel is drawing — the
			// streamed turn is not the transcript. A quiet turn writes nothing at all, so there is
			// nothing to hand over: its bubble is removed on the turn-end flag below.
			if (rewrote(trigger)) {
				publishTurns(ctx.sessions.active());
			}
			post({
				type: 'turn-end',
				sessionId: session.id,
				stopped: run.stopped,
				// A quiet turn is not a turn of the chat: it must not settle the previous turn's steps.
				...(trigger === 'quiet' ? { quiet: true } : settledTurn(session)),
			});
			// After the redraw: a quiet reply, a draft and an error have nowhere else to be read.
			if (settled) {
				if (settled.type === 'quiet-reply') {
					// The host's trace is authoritative: it survives a hidden view or a reload mid-turn,
					// where the guest never harvested the bubble's steps.
					post({
						...settled,
						sessionId: session.id,
						...(stored ? { id: stored.id, anchor: stored.anchor, steps: quietSteps?.map((step) => stepPayload(step, session)) } : {}),
					});
				} else {
					postForSession(session.id, settled);
				}
			}
			if (refused && trigger === 'quiet' && text) {
				postForSession(session.id, { type: 'draft', text });
			}
			refresh();
		}
	};

	/** Switches a reply to one of its variants. Nothing is generated: the text is already there. */
	const swipeTo = (index: number, turn?: number): void => {
		const session = ctx.sessions.active();
		if (!session || sessionRunning(session.id)) {
			return;
		}
		if (ctx.sessions.setSwipe(session.id, index, turn)) {
			// The variant that is showing is the transcript's own text, so the panel is handed the
			// transcript it just moved rather than left with the one it was drawing.
			publishTurns(ctx.sessions.active());
			refresh();
		}
	};

	/** Runs a turn again, dropping the reply it produced (the Regenerate button on the last turn). */
	const regenerate = async (turn: number | undefined): Promise<void> => {
		const session = ctx.sessions.active();
		if (!session || sessionRunning(session.id)) {
			return;
		}
		const turns = turnsOf(session.transcript);
		const last = turns[turns.length - 1];
		if (!last || (turn !== undefined && turn !== last.index)) {
			post({ type: 'notice', text: 'Only the last turn can be regenerated.' });
			return;
		}
		// A regenerate re-runs the prompt in place. When that prompt or a turn after it wrote files,
		// the same choice an edit offers is offered here: keep the workspace, or go back to before
		// this turn. A prompt that wrote nothing has nothing to ask about.
		const journal = ctx.get('checkpoints') as JournalApi | undefined;
		const workspace = session.policy.workingDirectory;
		const mark = last.promptAt === undefined ? undefined : markForRestore(session.marks, last.promptAt);
		if (journal && workspace && mark) {
			const answer = await vscode.window.showWarningMessage(
				'Regenerate this reply?',
				{
					modal: true,
					detail: 'The agent wrote files at or after this prompt. Restoring puts them back to their content before this turn; keeping them leaves the workspace as it is.',
				},
				'Regenerate',
				'Regenerate and restore files',
			);
			if (!answer) {
				return;
			}
			if (answer === 'Regenerate and restore files') {
				try {
					if (!(await restoreTo(journal, workspace, session.id, mark, unsavedPaths(workspace)))) {
						return;
					}
				} catch (error) {
					if (error instanceof DirtyEditorError) {
						explainDirty(error);
					} else {
						post({ type: 'notice', text: `Error: ${describe(error)}` });
					}
					return;
				}
			}
		}
		await generate('regenerate');
	};

	/**
	 * Replaces the prompt at `turnIndex` with `text` and runs it again; everything after it is
	 * discarded. The restore choice is the user's: when checked, files the agent wrote since the
	 * prompt go back before `runTurn` cuts the transcript, so a cancelled question or a blocking hook
	 * leaves both sides as they were.
	 *
	 * `references` and `spans` are three-state together: `undefined` is a locked (pre-upgrade) list
	 * the editor could not rebuild, and the agent then keeps the stored parts and their pills.
	 */
	const editPrompt = async (
		turnIndex: number,
		text: string,
		restoreFiles: boolean,
		references: ReferenceRequest[] | undefined,
		spans: ReferenceSpan[] | undefined,
	): Promise<void> => {
		const input = text.trim();
		const session = ctx.sessions.active();
		if (!session || sessionRunning(session.id)) {
			return;
		}
		if (session.cursor) {
			post({ type: 'notice', text: 'This session has a suspended tool call. Resume or stop it before editing a prompt.' });
			return;
		}
		const turn = turnsOf(session.transcript).find((item) => item.index === turnIndex);
		if (!turn || turn.promptAt === undefined) {
			postForSession(session.id, { type: 'notice', text: 'That message is not a prompt that can be edited.' });
			return;
		}
		// A prompt may be nothing but picks, and a locked (pre-upgrade) reference list keeps the
		// stored parts: an empty box with either is still a prompt.
		const locked = references === undefined && (turn.promptAttachments ?? []).some((part) => part.origin === 'reference');
		if (!input && !references?.length && !locked) {
			return;
		}
		// A pick the edit adds loads like one the original send carried; a block the stored prompt
		// already holds is skipped by the expansion's idempotence guard, so nothing doubles.
		let prompt = input;
		let promptSpans = spans;
		const expansion = expandSkillMentions(ctx.catalog.skills, input, spans ?? []);
		for (const notice of expansion.notices) {
			postForSession(session.id, { type: 'notice', text: notice });
		}
		for (const { skill } of expansion.loads) {
			ctx.audit.write(session.id, {
				kind: 'skill',
				skill: skill.id,
				source: skill.source,
				scope: skill.scope,
				path: skill.path,
				hash: skill.hash,
				via: 'mention',
			});
		}
		if (expansion.loads.length) {
			prompt = expansion.text;
			const shift = prompt.length - input.length;
			if (promptSpans) {
				promptSpans = promptSpans.map((span) => ({ ...span, start: span.start + shift, end: span.end + shift }));
			}
		}
		const promptAt = turn.promptAt;
		const journal = ctx.get('checkpoints') as JournalApi | undefined;
		const run: PanelRun = {
			sessionId: session.id,
			trigger: 'normal',
			controller: new AbortController(),
			streamed: false,
			stopped: false,
			quietTrace: null,
		};
		runs.set(session.id, run);
		let started = false;
		let settled: ReturnType<typeof deliver> = null;
		try {
			// A resend is a prompt, not a new command: text that starts with `/` is sent literally.
			const result = await ctx.agent.runTurn({
				text: prompt,
				references,
				referenceSpans: promptSpans,
				sessionId: session.id,
				surface: SURFACE,
				signal: run.controller.signal,
				rewriteAt: promptAt,
				prepareRewrite: async (live) => {
					const mark = restoreFiles ? markForRestore(live.marks, promptAt) : undefined;
					const workspace = live.policy.workingDirectory;
					if (restoreFiles && mark && journal && workspace) {
						try {
							if (!(await restoreTo(journal, workspace, live.id, mark, unsavedPaths(workspace)))) {
								return false;
							}
						} catch (error) {
							if (error instanceof DirtyEditorError) {
								explainDirty(error);
							} else {
								post({ type: 'notice', text: `Error: ${describe(error)}` });
							}
							return false;
						}
					}
					// The webview is about to draw the cut. Every panel already holds this much of the
					// transcript, so the `sessions/changed` this rewrite emits cannot repaint the live turn.
					for (const client of clients) {
						published.set(client, {
							id: live.id,
							length: promptAt,
							modelContextVersion: live.modelContext?.version,
						});
					}
					// An edit redraws the cut before the new turn resolves. Attachments whose pill was
					// removed must not linger as chips; the kept pills show pending until their parts
					// arrive. A locked edit (no spans) keeps the stored attachments as they were.
					const kept = spans ? new Set(spans.map((span) => referenceKey(span.request))) : undefined;
					const visible = kept
						? (turn.promptAttachments ?? []).filter(
								(part) => !part.source?.request || kept.has(referenceKey(part.source.request)),
							)
						: turn.promptAttachments;
					post({
						type: 'turn-start',
						text: input,
						sessionId: session.id,
						replacesFrom: turnIndex,
						attachments: ctx.attachments.publicAttachments(visible),
						references,
						referenceSpans: spans,
					});
					started = true;
					return true;
				},
			});
			run.stopped ||= result.stopped === true;
			if (started) {
				settled = result.stopped && !result.text ? null : deliver('normal', result.text, run.streamed);
			} else if (result.text) {
				// A hook or a stale index stopped the edit before anything was cut or redrawn.
				postForSession(session.id, { type: 'notice', text: result.text });
				// The refused prompt goes back to the composer with the picks it was edited with.
				if (input || references?.length) {
					postForSession(session.id, {
						type: 'draft',
						text: input,
						...(references ? { references } : {}),
						...(spans ? { referenceSpans: spans } : {}),
					});
				}
			}
		} finally {
			if (runs.get(run.sessionId) === run) {
				runs.delete(run.sessionId);
			}
			if (started) {
				// A turn can end with the panel on another chat: settle the one that was edited.
				const edited = ctx.sessions.get(session.id) ?? ctx.sessions.active();
				publishTurns(edited);
				post({ type: 'turn-end', sessionId: session.id, stopped: run.stopped, ...settledTurn(edited) });
				if (settled) {
					postForSession(session.id, settled);
				}
			}
			refresh();
		}
	};

	/**
	 * The host side of "delete from here": validates the guest's turn against the active session,
	 * asks for confirmation with the exact counts, and revalidates after the dialog because a turn or
	 * a task may have started while it was open.
	 */
	const deleteMessages = async (turnIndex: number, sessionId: string, source: vscode.Webview): Promise<void> => {
		const refuse = (text: string): void => {
			post({ type: 'notice', text }, source);
			post({ type: 'delete-cancelled' }, source);
		};
		const session = ctx.sessions.active();
		if (!session || !sessionId || session.id !== sessionId) {
			refuse('That chat is no longer active.');
			return;
		}
		if (sessionRunning(session.id)) {
			refuse('A turn is running in this chat. Wait for it to finish or stop it before deleting messages.');
			return;
		}
		if (session.cursor) {
			refuse('This chat has a suspended tool call. Resume or stop it before deleting messages.');
			return;
		}
		if (hasActiveWork(session)) {
			refuse('This chat has tasks in flight. Stop them in the Task Graph before deleting messages.');
			return;
		}
		const turns = turnsOf(session.transcript);
		const turn = Number.isInteger(turnIndex) ? turns.find((item) => item.index === turnIndex) : undefined;
		if (!turn || turn.promptAt === undefined) {
			refuse('That message is not a prompt that can be deleted.');
			return;
		}
		const beforeLength = session.transcript.length;
		const cut = turn.promptAt;
		const removedTurns = turns.length - turn.index;
		const removedMessages = beforeLength - cut;
		const chatName = trimTitle(session.title) || 'this chat';
		const answer = await vscode.window.showWarningMessage(
			`Delete ${removedTurns} ${removedTurns === 1 ? 'turn' : 'turns'} from "${chatName}"?`,
			{
				modal: true,
				detail:
					`${removedMessages} ${removedMessages === 1 ? 'message' : 'messages'} will be removed, from the selected message to the newest one. ` +
					'This cannot be undone — fork the chat first if you want a copy. ' +
					'Files the agent wrote stay in the Changes panel.',
			},
			'Delete',
		);
		if (answer !== 'Delete') {
			post({ type: 'delete-cancelled' }, source);
			return;
		}
		const live = ctx.sessions.active();
		if (!live || live.id !== sessionId) {
			refuse('That chat is no longer active.');
			return;
		}
		if (sessionRunning(live.id) || live.cursor || hasActiveWork(live)) {
			refuse('The chat started working while the confirmation was open. Stop it and try again.');
			return;
		}
		if (live.transcript.length !== beforeLength) {
			refuse('The chat changed while the confirmation was open. Select the turn again.');
			return;
		}
		const liveTurns = turnsOf(live.transcript);
		const now = liveTurns.length === turns.length ? liveTurns.find((item) => item.index === turnIndex) : undefined;
		if (!now || now.promptAt !== cut || now.at !== turn.at || now.prompt !== turn.prompt) {
			refuse('The chat changed while the confirmation was open. Select the turn again.');
			return;
		}
		estimates.delete(live.id);
		let outcome: Deletion | string;
		try {
			outcome = ctx.sessions.deleteFrom(live, turnIndex);
		} catch (error) {
			refuse(`Error: ${describe(error)}`);
			return;
		}
		if (typeof outcome === 'string') {
			refuse(outcome);
			return;
		}
		post({ type: 'delete-done' }, source);
		post(
			{
				type: 'notice',
				text: `Deleted ${outcome.turns} ${outcome.turns === 1 ? 'turn' : 'turns'} (${outcome.messages} ${outcome.messages === 1 ? 'message' : 'messages'}).`,
			},
			source,
		);
	};

	const resume = async (): Promise<void> => {
		const session = ctx.sessions.active();
		if (!session?.cursor || sessionRunning(session.id)) {
			return;
		}
		const run: PanelRun = {
			sessionId: session.id,
			trigger: 'normal',
			controller: new AbortController(),
			streamed: false,
			stopped: false,
			quietTrace: null,
		};
		runs.set(session.id, run);
		// A resume continues the suspended turn: no new prompt, the same turn keeps going.
		post({ type: 'turn-resume', sessionId: session.id });
		try {
			const result = await ctx.agent.resume(session.id, { surface: SURFACE, signal: run.controller.signal });
			run.stopped ||= result.stopped === true;
			if (result.text.startsWith('Error:') || result.text.startsWith('Blocked by hook')) {
				postForSession(session.id, { type: 'notice', text: result.text });
			}
		} finally {
			if (runs.get(run.sessionId) === run) {
				runs.delete(run.sessionId);
			}
			post({ type: 'turn-end', sessionId: session.id, stopped: run.stopped, ...settledTurn(session) });
			refresh();
		}
	};

	/**
	 * Opens a plan in the rightmost editor column: the built-in Markdown preview, or a text editor
	 * for a non-Markdown name. An explicit click still renders a legacy extensionless plan through
	 * the Markdown command; a quiet auto-open shows its source and keeps the chat focused.
	 */
	const openPlanPreview = async (
		session: Session,
		name: unknown,
		relative?: unknown,
		source?: vscode.Webview,
		quiet = false,
	): Promise<void> => {
		const target = planTargetOf(session, name, relative);
		if (!target) {
			if (!quiet) {
				post({ type: 'notice', text: 'That plan name is not valid.' }, source);
			}
			return;
		}
		try {
			const workspace = session.policy.workingDirectory || ctx.settings.workspace();
			const absolute = await guardPath(workspace, target.path, {
				access: 'read',
				sandboxMode: ctx.settings.get(session).sandboxMode,
				denyReadPaths: session.policy.denyReadPaths,
			});
			if (!existsSync(absolute)) {
				if (!quiet) {
					post({ type: 'notice', text: `The plan ${target.relative} is no longer on disk.` }, source);
				}
				return;
			}
			const uri = vscode.Uri.file(absolute);
			// A side preview resolves to "active column + 1" on every call, so a second preview drifts
			// one column right. Join the rightmost open column instead.
			const column = rightmostEditorColumn(vscode.window.tabGroups.all.map((group) => group.viewColumn));
			const showSource = () =>
				vscode.window.showTextDocument(uri, { preview: true, viewColumn: column, preserveFocus: quiet });
			if (isMarkdownPlanName(target.name)) {
				try {
					await vscode.commands.executeCommand('vscode.openWith', uri, MARKDOWN_PREVIEW_VIEW_TYPE, {
						viewColumn: column,
						preserveFocus: quiet,
					});
				} catch {
					// No built-in Markdown extension is active: show the source rather than nothing.
					await showSource();
				}
			} else if (quiet) {
				// The preview command has no preserveFocus: a background open keeps the source visible.
				await showSource();
			} else {
				// The preview editor only matches Markdown names, but the command renders any resource.
				// It opens in the active editor column and takes focus, which is what an explicit click asks for.
				try {
					await vscode.commands.executeCommand('markdown.showPreview', uri);
				} catch {
					await showSource();
				}
			}
		} catch (error) {
			ctx.log.message(`plan preview failed: ${describe(error)}`);
			if (!quiet) {
				post({ type: 'notice', text: `Could not open ${target.relative}.` }, source);
			}
		}
	};

	const previewPlan = async (name: unknown, owner: unknown, relative: unknown, source: vscode.Webview): Promise<void> => {
		const session = ctx.sessions.active();
		if (!session) {
			return;
		}
		if (typeof owner === 'string' && owner && owner !== session.id) {
			post({ type: 'notice', text: 'That plan belongs to another chat.' }, source);
			return;
		}
		await openPlanPreview(session, name, relative, source);
	};

	/** Build: read the plan, apply the card's model and mode, then send the implementing turn. */
	const buildPlan = async (
		name: unknown,
		owner: unknown,
		relative: unknown,
		model: unknown,
		mode: unknown,
		source: vscode.Webview,
	): Promise<void> => {
		const session = ctx.sessions.active();
		if (!session) {
			return;
		}
		if (sessionRunning(session.id)) {
			post({ type: 'notice', text: 'A turn is already running — wait for it to finish.' }, source);
			return;
		}
		if (typeof owner === 'string' && owner && owner !== session.id) {
			post({ type: 'notice', text: 'That plan belongs to another chat.' }, source);
			return;
		}
		// The card always names its mode; anything else is a client bug, never silently narrowed to sw.
		const buildMode = asBuildMode(mode);
		if (!buildMode) {
			post({ type: 'notice', text: 'Choose Edit or Execute before building.' }, source);
			return;
		}
		const target = planTargetOf(session, name, relative);
		if (!target) {
			post({ type: 'notice', text: 'That plan name is not valid.' }, source);
			return;
		}
		let content: string;
		try {
			const workspace = session.policy.workingDirectory || ctx.settings.workspace();
			const absolute = await guardPath(workspace, target.path, {
				access: 'read',
				sandboxMode: ctx.settings.get(session).sandboxMode,
				denyReadPaths: session.policy.denyReadPaths,
			});
			content = await readFile(absolute, 'utf8');
		} catch (error) {
			ctx.log.message(`plan build read failed: ${describe(error)}`);
			post({ type: 'notice', text: `Could not read ${target.relative}.` }, source);
			return;
		}
		// The reads above leave time for a switch or a second click; check again before starting work.
		if (sessionRunning(session.id) || ctx.sessions.active()?.id !== session.id) {
			post({ type: 'notice', text: 'The chat changed — press Build again.' }, source);
			return;
		}
		const modelPick = typeof model === 'string' && model.trim() ? model.trim() : undefined;
		if (modelPick && !(await ctx.model.keyReady(modelPick))) {
			post(
				{ type: 'notice', text: `${ctx.model.describe(modelPick)} has no API key — choose another model in the plan card.` },
				source,
			);
			return;
		}
		// The key check is async too: a switch or a second click can land while it runs.
		if (sessionRunning(session.id) || ctx.sessions.active()?.id !== session.id) {
			post({ type: 'notice', text: 'The chat changed — press Build again.' }, source);
			return;
		}
		if (!sandboxAllowsWrites(ctx.settings.get(session).sandboxMode)) {
			post({ type: 'notice', text: 'The sandbox is Read only — switch it to Workspace write before building the plan.' }, source);
			return;
		}
		try {
			// Only the model and mode move: approval, sandbox and network stay exactly as set.
			ctx.sessions.updateSettings(session, {
				...(modelPick ? { model: modelPick } : {}),
				mode: buildMode,
			});
		} catch (error) {
			ctx.log.message(`plan build settings failed: ${describe(error)}`);
			post({ type: 'notice', text: 'Could not save the model and mode for this build.' }, source);
			return;
		}
		// The plan file is the handoff: the research graph is history, and the build turn starts fresh.
		ctx.orchestrator.archiveTaskGraph(session);
		await send(buildPlanPrompt(target.relative, content, buildMode), undefined, [], [], source);
	};

	const handle = async (message: ChatGuestMessage, source: vscode.Webview): Promise<void> => {
		try {
			switch (message.type) {
				case 'ready':
					readyClients.add(source);
					// A fresh guest has no transcript of its own: hand it the one the session holds.
					// Only this client is forgotten; another panel may be mid-turn with its own copy.
					published.delete(source);
					refresh();
					if (pendingDeleteMode) {
						const wanted = pendingDeleteMode;
						pendingDeleteMode = null;
						if (ctx.sessions.active()?.id === wanted) {
							post({ type: 'delete-mode' }, source);
						}
					}
					postPendingApprovals();
					postPendingQuestions();
					// References picked before the composer loaded are finally in place to receive them.
					for (const pending of pendingReferences.splice(0)) {
						post({ type: 'addReference', reference: pending.reference, notation: pending.notation }, source);
					}
					// A reloaded guest forgot its overlay: hand it back, marked as an unsolicited open.
					{
						const viewed = subagentViews.get(source);
						const snapshot = viewed ? subagentSnapshot(viewed) : undefined;
						if (snapshot) {
							post({ ...snapshot, type: 'subagent-open' }, source);
						} else if (viewed) {
							subagentViews.delete(source);
						}
					}
					// The Task Graph modal is transient: a reloaded guest starts with it closed.
					taskGraphViews.delete(source);
					break;
				case 'resync': {
					// The guest lost the live stream (a dropped message, a race with a reload) and
					// asks for the transcript the host persisted while the turn ran. Only this client
					// is redrawn; a live turn re-attaches to it and the stream continues there.
					post(state(), source);
					postModels(source);
					publishTurns(ctx.sessions.active(), source);
					postPendingApprovals();
					postPendingQuestions();
					break;
				}
				case 'quiet-dismiss': {
					// The cards are persisted with the chat: forgetting one locally would bring it back on
					// the next reload, so the host deletes that card and tells every panel which one.
					const id = typeof message.sessionId === 'string' ? message.sessionId : '';
					const replyId = typeof message.id === 'string' ? message.id : '';
					if (id && replyId) {
						ctx.sessions.dismissQuietReply(id, replyId);
						post({ type: 'quiet-dismissed', sessionId: id, id: replyId });
					}
					break;
				}
				case 'focusState':
					if (message.focused === true) {
						focusedClients.add(source);
					} else {
						focusedClients.delete(source);
					}
					syncFocus();
					break;
				case 'send': {
					// The composer writes a pick as its notation and measures where; the host trims with
					// the same function, then keeps only pills the prompt really carries.
					const references = asReferenceRequests(message.references);
					const raw = message.referenceSpans;
					const trimmed = trimWithSpans(String(message.text ?? ''), Array.isArray(raw) ? raw : undefined);
					const spans = asReferenceSpans(trimmed.spans, trimmed.text, references, 'ingest');
					await send(trimmed.text, message.attachments, references, spans, source);
					break;
				}
				case 'attachment': {
					const id = String(message.id ?? '');
					post({ type: 'attachment', id, url: ctx.attachments.dataUrlById(id) ?? null }, source);
					break;
				}
				case 'stop': {
					// A Stop belongs to the chat whose card was clicked; the guest's id is authoritative.
					const active = ctx.sessions.active();
					const target =
						typeof message.sessionId === 'string' && message.sessionId
							? message.sessionId
							: active?.id;
					const run = target ? runs.get(target) : undefined;
					let ok = false;
					if (run && !run.controller.signal.aborted) {
						run.controller.abort();
						run.stopped = true;
						ok = true;
					}
					if (ctx.agent.stop(target ?? undefined)) {
						ok = true;
					}
					// The ack carries the host's truth for the chat currently on screen; another
					// chat's Stop must not clear this one's button.
					post({ type: 'stop-ack', ok, running: sessionRunning(active?.id) }, source);
					break;
				}
				case 'stopTasks': {
					// A task control follows the chat it was drawn for: a panel that switched chats
					// mid-click must not stop work in the chat that became active.
					const session = ctx.sessions.active();
					if (
						!session ||
						(typeof message.sessionId === 'string' && message.sessionId && message.sessionId !== session.id)
					) {
						break;
					}
					const tasks = Array.isArray(message.tasks)
						? message.tasks.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
						: [];
					if (!tasks.length && message.all !== true) {
						break;
					}
					try {
						await (message.all === true ? ctx.runs.stop(session.id) : ctx.runs.stop(session.id, tasks));
					} catch (error) {
						post({ type: 'notice', text: `Comonad: ${error instanceof Error ? error.message : String(error)}` }, source);
					}
					break;
				}
				case 'resumeTask': {
					const session = ctx.sessions.active();
					const id = typeof message.id === 'string' ? message.id : '';
					if (
						!session ||
						!id ||
						(typeof message.sessionId === 'string' && message.sessionId && message.sessionId !== session.id)
					) {
						break;
					}
					try {
						await ctx.runs.resumeTask(session.id, id);
					} catch (error) {
						post({ type: 'notice', text: `Comonad: ${error instanceof Error ? error.message : String(error)}` }, source);
					}
					break;
				}
				case 'approve': {
					const id = String(message.id ?? '');
					const pending = approvals.get(id);
					approvals.delete(id);
					const decision = message.decision === 'allow' || message.decision === 'always' ? message.decision : 'deny';
					pending?.resolve(decision);
					break;
				}
				case 'answer': {
					const id = String(message.id ?? '');
					const pending = questions.get(id);
					if (!pending || !Array.isArray(message.answers)) {
						break;
					}
					pending.resolve(sanitizeQuestionAnswers(message.answers, pending.options, pending.multi, message.manual));
					// Another panel showing the same card is done with it too.
					post({ type: 'question-withdraw', ids: [id] });
					break;
				}
				case 'newSession':
					await vscode.commands.executeCommand('comonad.newSession');
					break;
				case 'resetTodos': {
					const session = ctx.sessions.active();
					const id = typeof message.sessionId === 'string' ? message.sessionId : '';
					if (!session || id !== session.id) {
						break;
					}
					if (!ctx.agent.clearTodos(session.id)) {
						post({ type: 'notice', text: 'Stop the turn before starting a new todo list.' }, source);
					}
					break;
				}
				case 'switchSession':
					ctx.sessions.setActive(String(message.id ?? ''));
					postPendingApprovals();
					postPendingQuestions();
					break;
				case 'setHistoryScope':
					historyScope = message.scope === 'all' ? 'all' : 'workspace';
					refresh();
					break;
				case 'openSubagent': {
					const id = String(message.id ?? '');
					const snapshot = subagentSnapshot(id);
					if (!snapshot) {
						post({ type: 'notice', text: 'That subagent session is no longer available.' }, source);
						break;
					}
					subagentViews.set(source, id);
					post(snapshot, source);
					break;
				}
				case 'closeSubagent':
					subagentViews.delete(source);
					break;
				case 'openTaskGraph': {
					const session = ctx.sessions.active();
					const board = session ? ctx.orchestrator.board(session) : undefined;
					if (!session || !board) {
						post({ type: 'task-graph', sessionId: session?.id ?? null, view: null }, source);
						break;
					}
					taskGraphViews.set(source, session.id);
					post(taskGraphPayload(session, board), source);
					break;
				}
				case 'closeTaskGraph':
					taskGraphViews.delete(source);
					if (!taskGraphViews.size && taskGraphTimer) {
						clearTimeout(taskGraphTimer);
						taskGraphTimer = undefined;
					}
					break;
				case 'search': {
					const query = String(message.query ?? '');
					post({ type: 'search', query, items: ctx.sessions.search(query, 40, inHistory) });
					break;
				}
				case 'loadOlder': {
					const session = ctx.sessions.active();
					const before = Number(message.before);
					if (!session || !Number.isFinite(before)) {
						break;
					}
					if (message.sessionId && String(message.sessionId) !== session.id) {
						break;
					}
					post({ type: 'turns', sessionId: session.id, ...history(session, before), prepend: true }, source);
					break;
				}
				case 'rebuildSummary': {
					const session = ctx.sessions.active();
					if (!session) {
						break;
					}
					if (sessionRunning(session.id)) {
						post({ type: 'notice', text: 'A turn is already running in this chat — wait for it to finish.' }, source);
						break;
					}
					if (message.sessionId && String(message.sessionId) !== session.id) {
						break;
					}
					const answer = await ctx.agent.compact(session.id, undefined, true);
					post({ type: 'notice', text: answer }, source);
					break;
				}
				case 'mentionQuery': {
					// The picker asks only the webview that is typing; other panels must not repaint.
					const id = Number(message.id) || 0;
					const kind =
						message.kind === 'folder' || message.kind === 'symbol' || message.kind === 'selection'
							? message.kind
							: 'file';
					const query = String(message.query ?? '').slice(0, REFERENCE_LIMITS.queryChars);
					const session = ctx.sessions.active();
					const policy = session ? ctx.agent.policyFor(session) : ctx.agent.policyFor();
					const settings = ctx.settings.get(session);
					const result = await mentionResults(
						kind,
						query,
						{
							...scopeOf(policy),
							ignore: {
								excludeGitignored: settings.excludeGitignoredFromReferences,
								excludeComonad: settings.excludeComonadFromReferences,
							},
						},
						mentionFiles,
					);
					if (kind === 'file' && !ctx.references.supports('pdf')) {
						result.items = result.items.map((item) =>
							item.badge === 'pdf' ? { ...item, description: `${item.description} · PDF plugin not installed` } : item,
						);
					}
					post({ type: 'mentionResults', id, kind, query, ...result }, source);
					break;
				}
				case 'openSettings':
					await vscode.commands.executeCommand('comonad.openSettings', 'session');
					break;
				case 'configureModel':
					await vscode.commands.executeCommand('comonad.configureModel');
					break;
				case 'resume':
					await resume();
					break;
				case 'reconnectLocal':
					await vscode.commands.executeCommand('comonad.reconnectLocalModelHost');
					break;
				case 'renameSession':
					await vscode.commands.executeCommand('comonad.renameSession', String(message.id ?? ''));
					break;
				case 'deleteSession':
					await vscode.commands.executeCommand('comonad.deleteSession', String(message.id ?? ''));
					break;
				case 'forkSession':
					if (typeof message.id === 'string' && message.id) {
						ctx.sessions.setActive(message.id);
					}
					await vscode.commands.executeCommand('comonad.forkSession');
					break;
				case 'openUrl':
					await openLink(String(message.url ?? ''));
					break;
				case 'openReference':
					await openReference(message, source);
					break;
				case 'openPastedText':
					await openPastedText(message, source);
					break;
				case 'copy':
					await vscode.env.clipboard.writeText(String(message.text ?? ''));
					break;
				case 'fork': {
					// Fork from a completed turn even while a later reply streams. Only the turn being
					// written (or suspended) is not a boundary: its end may hold an unanswered call.
					const session = ctx.sessions.active();
					if (!session) {
						break;
					}
					const index = Number(message.turn);
					const boundary = forkBoundary(
						turnsOf(session.transcript, 0, session.notes),
						index,
						writingTranscript(session.id) || Boolean(session.cursor),
					);
					if ('blocked' in boundary) {
						postForSession(
							session.id,
							{
								type: 'notice',
								text:
									boundary.blocked === 'missing'
										? 'That message is no longer in this chat.'
										: session.cursor
											? 'This turn is waiting on a tool call — resume or stop it, or fork from an earlier turn.'
											: 'This reply is still running — wait for it to finish or fork from an earlier turn.',
							},
							source,
						);
						break;
					}
					publishTurns(ctx.sessions.forkAt(session.id, boundary.at));
					break;
				}
				case 'regenerate':
					await regenerate(Number.isFinite(Number(message.turn)) ? Number(message.turn) : undefined);
					break;
				case 'editPrompt': {
					// A missing set is not the same as an empty one: the editor sends nothing when it
					// could not rebuild a pre-upgrade list, and the agent must keep the stored parts and
					// their pills. A locked list therefore carries no spans to validate either.
					const references = message.references === undefined ? undefined : asReferenceRequests(message.references);
					const raw = message.referenceSpans;
					const trimmed = trimWithSpans(String(message.text ?? ''), Array.isArray(raw) ? raw : undefined);
					const spans =
						references === undefined
							? undefined
							: asReferenceSpans(trimmed.spans, trimmed.text, references, 'ingest');
					await editPrompt(Number(message.turn), trimmed.text, message.restoreFiles === true, references, spans);
					break;
				}
				case 'deleteMessages': {
					const turn = typeof message.turn === 'number' && Number.isInteger(message.turn) ? message.turn : NaN;
					const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
					await deleteMessages(turn, sessionId, source);
					break;
				}
				case 'generate': {
					const trigger = generationTrigger(message.trigger);
					// The Generate menu's Regenerate is the same action as the footer button: it must
					// ask about restoring files before it replays the last prompt.
					if (trigger === 'regenerate') {
						await regenerate(undefined);
					} else {
						await generate(trigger, String(message.text ?? ''));
					}
					break;
				}
				case 'setSwipe':
					swipeTo(Number(message.index), Number.isFinite(Number(message.turn)) ? Number(message.turn) : undefined);
					break;
				case 'setMode':
					if (typeof message.mode === 'string' && message.mode in MODE_LABELS) {
						saveSessionSettings({ mode: message.mode as WorkMode });
					}
					break;
				case 'previewPlan':
					await previewPlan(message.name, message.sessionId, message.relative, source);
					break;
				case 'buildPlan':
					await buildPlan(message.name, message.sessionId, message.relative, message.model, message.mode, source);
					break;
				case 'setApproval':
					if (typeof message.approval === 'string' && message.approval in APPROVAL_LABELS) {
						saveSessionSettings({ approval: message.approval as Approval });
					}
					break;
				case 'setSandboxMode':
					if (typeof message.sandboxMode === 'string' && message.sandboxMode in SANDBOX_LABELS) {
						if (ctx.host.sandboxKind() === 'none' && message.sandboxMode !== 'danger-full-access') {
							post({ type: 'notice', text: 'This host has no OS sandbox, so only No sandbox can be selected.' }, source);
							break;
						}
						saveSessionSettings({ sandboxMode: message.sandboxMode as SandboxMode });
					}
					break;
				case 'setReasoningEffort':
					saveSessionSettings({ reasoningEffort: asReasoningEffort(message.effort) });
					break;
				case 'setContextWindow':
					saveSessionSettings({ contextWindow: Math.max(0, Number(message.window) || 0) });
					break;
				case 'setModel': {
					const model = String(message.model ?? 'auto');
					// A setup row is not a ref: provider configuration is a workspace/user resource.
					if (model.startsWith('__setup:')) {
						const rest = model.slice('__setup:'.length);
						const colon = rest.indexOf(':');
						const providerId = colon < 0 ? rest : rest.slice(0, colon);
						const presetModel = colon < 0 ? undefined : rest.slice(colon + 1) || undefined;
						const before = ctx.settings.get().model;
						await vscode.commands.executeCommand('comonad.configureModel', {
							providerId,
							model: presetModel,
							scope: workspaceFirstScope(ctx.settings.workspace(), ctx.settings.trusted()),
						});
						const after = ctx.settings.get().model;
						if (after !== before) {
							saveSessionSettings({ model: after });
						}
						break;
					}
					if (!(await ctx.model.keyReady(model))) {
						const action = await vscode.window.showWarningMessage(
							`Comonad: ${ctx.model.describe(model)} has no API key for its endpoint.`,
							'Configure provider…',
						);
						if (action) {
							const before = ctx.settings.get().model;
							await vscode.commands.executeCommand('comonad.configureModel', {
								scope: workspaceFirstScope(ctx.settings.workspace(), ctx.settings.trusted()),
							});
							const after = ctx.settings.get().model;
							if (after !== before) {
								saveSessionSettings({ model: after });
							}
						}
						break;
					}
					saveSessionSettings({ model });
					break;
				}
				case 'review':
					await vscode.commands.executeCommand('comonad.review');
					break;
				case 'keepAll':
					await vscode.commands.executeCommand('comonad.keepAll');
					break;
				case 'undoAll':
					await vscode.commands.executeCommand('comonad.undoAll');
					break;
				case 'openFile': {
					// The row names a workspace-relative path; open the File Review tab, an editable file
					// tab whose merge view draws the deleted lines whole. Open in Editor is one button away.
					const session = ctx.sessions.active();
					const workspace = session?.policy.workingDirectory;
					const path = String(message.path ?? '');
					if (workspace && path) {
						const target = resolve(workspace, path);
						if (!isInside(workspace, target)) {
							break;
						}
						// A deleted file still reviews: the tab draws the baseline it was restored from.
						await vscode.commands.executeCommand('comonad.reviewFile', path);
					}
					break;
				}
			}
		} catch (error) {
			ctx.log.message(`chat panel error: ${describe(error)}`);
			post({ type: 'notice', text: `Error: ${describe(error)}` });
		}
	};

	const openLink = async (url: string): Promise<void> => {
		if (!url) {
			return;
		}
		if (/^https?:/i.test(url)) {
			await vscode.env.openExternal(vscode.Uri.parse(url));
			return;
		}
		const match = url.match(/^(.+?)(?::(\d+))?$/);
		const target = match?.[1] ?? url;
		const path = isAbsolute(target) ? target : join(ctx.settings.workspace() || ctx.settings.home(), target);
		try {
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
			const editor = await vscode.window.showTextDocument(document);
			if (match?.[2]) {
				const line = Math.max(0, Number(match[2]) - 1);
				const position = new vscode.Position(line, 0);
				editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
				editor.selection = new vscode.Selection(position, position);
			}
		} catch {
			post({ type: 'notice', text: `Could not open ${url}` });
		}
	};

	/** Where a clicked reference opens: beside the chat tab when it is an editor, else the rightmost group. */
	const referenceColumn = (source: vscode.Webview): vscode.ViewColumn =>
		panel && panel.webview === source
			? vscode.ViewColumn.Beside
			: rightmostEditorColumn(vscode.window.tabGroups.all.map((group) => group.viewColumn));

	/** Open the file a transcript chip names. The webview is never trusted. */
	const openReference = async (message: Record<string, unknown>, source: vscode.Webview): Promise<void> => {
		const session = ctx.sessions.active();
		if (!session) {
			return;
		}
		// A stale render from a chat the user already left must not open against the new workspace.
		if (typeof message.sessionId === 'string' && message.sessionId && message.sessionId !== session.id) {
			post({ type: 'notice', text: 'This chat changed — click the reference again.' }, source);
			return;
		}
		// A skill pill names a ref, not a path: it opens the SKILL.md the catalog resolves it to,
		// wherever the skill lives. A user-level skill sits outside the workspace, so this is a plain
		// showTextDocument — no workspace guard runs here.
		if (message.kind === 'skill') {
			const { skill } = ctx.catalog.find(String(message.path ?? ''));
			if (!skill) {
				post({ type: 'notice', text: 'That skill is not in the catalog anymore.' }, source);
				return;
			}
			try {
				await vscode.window.showTextDocument(vscode.Uri.file(skill.path));
			} catch (error) {
				ctx.log.message('open skill reference failed: ' + describe(error));
				post({ type: 'notice', text: 'Could not open ' + skill.path + '.' }, source);
			}
			return;
		}
		const path = typeof message.path === 'string' ? message.path : '';
		if (!path || path.length > REFERENCE_PATH_MAX) {
			return;
		}
		const start = typeof message.start === 'number' && Number.isSafeInteger(message.start) ? message.start : undefined;
		const end = typeof message.end === 'number' && Number.isSafeInteger(message.end) ? message.end : start;
		const workspace = session.policy.workingDirectory;
		if (!workspace.trim()) {
			post({ type: 'notice', text: 'This chat has no working directory.' }, source);
			return;
		}
		try {
			const absolute = await guardPath(workspace, path, {
				access: 'read',
				sandboxMode: ctx.settings.get(session).sandboxMode,
				denyReadPaths: session.policy.denyReadPaths,
			});
			if (!existsSync(absolute)) {
				post({ type: 'notice', text: `${path} is no longer on disk.` }, source);
				return;
			}
			// Folders and PDFs are not click targets.
			if (statSync(absolute).isDirectory() || /\.pdf$/i.test(absolute)) {
				return;
			}
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolute));
			const editor = await vscode.window.showTextDocument(document, {
				preview: true,
				viewColumn: referenceColumn(source),
			});
			const lines =
				start !== undefined && end !== undefined ? clampLineRange(start, end, document.lineCount) : undefined;
			if (lines) {
				const range = new vscode.Range(lines.start, 0, lines.end, document.lineAt(lines.end).text.length);
				editor.selection = new vscode.Selection(range.start, range.end);
				editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
			} else {
				const top = new vscode.Position(0, 0);
				editor.selection = new vscode.Selection(top, top);
				editor.revealRange(new vscode.Range(top, top), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
			}
		} catch (error) {
			ctx.log.message(`open reference failed: ${describe(error)}`);
			post(
				{
					type: 'notice',
					text:
						error instanceof PathEscapeError
							? 'That reference is outside what this chat may read.'
							: `Could not open ${path}.`,
				},
				source,
			);
		}
	};

	/** The read-only document a sent pasted-text chip opens. */
	const PASTE_SCHEME = 'comonad-paste';
	interface PastedTarget {
		sessionId: string;
		turn: number;
		index: number;
	}

	/**
	 * The paste attachment of one turn. A prompt accepted by the composer but not yet committed by
	 * `runTurn` lives only in `pendingPrompt`, so the live turn's index is recomputed the same way
	 * `history()` does (see 574-583).
	 */
	const pastedPart = (session: Session, turn: number, index: number): TextAttachment | undefined => {
		const stored = turnsOf(session.transcript, 0, session.notes ?? []).find((candidate) => candidate.index === turn);
		let parts = stored?.promptAttachments;
		const pendingPrompt = runFor(session.id)?.pendingPrompt;
		if (!parts && pendingPrompt) {
			const pending: Message = {
				role: 'user',
				content: pendingPrompt.text,
				attachments: pendingPrompt.attachments,
				at: pendingPrompt.at,
			};
			const last = turnsOf([...session.transcript, pending], 0, session.notes ?? []).at(-1);
			if (last?.index === turn) {
				parts = pendingPrompt.attachments;
			}
		}
		const part = parts?.[index];
		return part?.kind === 'text' && part.origin === 'user' && part.form === 'note' ? part : undefined;
	};

	const pastedTargetOf = (uri: vscode.Uri): PastedTarget | undefined => {
		if (uri.scheme !== PASTE_SCHEME) {
			return undefined;
		}
		try {
			const params = JSON.parse(decodeURIComponent(uri.query)) as Record<string, unknown>;
			if (typeof params.sessionId !== 'string' || typeof params.turn !== 'number' || typeof params.index !== 'number') {
				return undefined;
			}
			if (!Number.isInteger(params.turn) || !Number.isInteger(params.index)) {
				return undefined;
			}
			return { sessionId: params.sessionId, turn: params.turn, index: params.index };
		} catch {
			return undefined;
		}
	};

	const pastedUri = (target: PastedTarget, name?: string): vscode.Uri =>
		vscode.Uri.from({
			scheme: PASTE_SCHEME,
			path: '/' + (name || 'pasted text').replace(/[/\\]/g, '_'),
			query: encodeURIComponent(JSON.stringify(target)),
		});

	ctx.effect(() => {
		const disposable = vscode.workspace.registerTextDocumentContentProvider(PASTE_SCHEME, {
			provideTextDocumentContent: (uri) => {
				const target = pastedTargetOf(uri);
				const session = target ? ctx.sessions.get(target.sessionId) : undefined;
				return (
					(target && session && pastedPart(session, target.turn, target.index)?.text) ??
					'[This pasted text is no longer available.]'
				);
			},
		});
		return () => disposable.dispose();
	});

	const openPastedText = async (message: Record<string, unknown>, source: vscode.Webview): Promise<void> => {
		const id = typeof message.sessionId === 'string' ? message.sessionId : '';
		const session = (id ? ctx.sessions.get(id) : undefined) ?? ctx.sessions.active();
		const turn = typeof message.turn === 'number' ? message.turn : NaN;
		const index = typeof message.index === 'number' ? message.index : NaN;
		if (!session || !Number.isInteger(turn) || !Number.isInteger(index)) {
			return;
		}
		const part = pastedPart(session, turn, index);
		if (!part) {
			post({ type: 'notice', text: 'That pasted text is no longer available.' }, source);
			return;
		}
		try {
			const document = await vscode.workspace.openTextDocument(pastedUri({ sessionId: session.id, turn, index }, part.name));
			await vscode.window.showTextDocument(document, {
				preview: true,
				viewColumn: referenceColumn(source),
			});
		} catch (error) {
			ctx.log.message(`open pasted text failed: ${describe(error)}`);
			post({ type: 'notice', text: 'Could not open that pasted text.' }, source);
		}
	};

	const popOut = async (): Promise<void> => {
		try {
			await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
		} catch {
			void vscode.window.showInformationMessage('Comonad: this VS Code version cannot move the chat into its own window.');
		}
	};

	const openPanel = (options: { popOut?: boolean } = {}): void => {
		if (panel) {
			panel.reveal();
			focusGuest(panel.webview);
			if (options.popOut) {
				void popOut();
			}
			return;
		}
		const created = vscode.window.createWebviewPanel('comonad.chat', 'Comonad', vscode.ViewColumn.Active, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: resourceRoots(),
		});
		created.iconPath = vscode.Uri.joinPath(extensionUri, 'resources', 'comonad.svg');
		created.onDidDispose(() => {
			detach(created.webview);
			panel = null;
			syncActive();
		});
		// A background tab receives no messages, even with `retainContextWhenHidden`: whatever it missed
		// — a turn-end included — is replayed from the session when it comes back. `visible` change
		// only: the same event fires when an already-visible tab merely gains focus, and that must not
		// repaint the transcript.
		let shown = created.visible;
		created.onDidChangeViewState(() => {
			if (created.visible === shown) {
				return;
			}
			shown = created.visible;
			if (shown) {
				resyncClient(created.webview);
			} else {
				forgetFocus(created.webview);
			}
		});
		panel = created;
		attach(created.webview);
		syncActive();
		if (options.popOut || ctx.settings.get().chatWindow) {
			void popOut();
		}
	};

	// The chat view lives in the Secondary Side Bar, Cursor-style.
	const provider: vscode.WebviewViewProvider = {
		resolveWebviewView: (webviewView) => {
			view = webviewView;
			webviewView.webview.options = {
				enableScripts: true,
				localResourceRoots: resourceRoots(),
			};
			webviewView.onDidDispose(() => {
				if (view === webviewView) {
					view = null;
				}
				detach(webviewView.webview);
				syncActive();
			});
			webviewView.onDidChangeVisibility(() => {
				if (webviewView.visible) {
					// Messages posted while the view is hidden are dropped: resync from the session.
					// Only this view is forgotten — the transcript now includes the running turn, so
					// the guest can re-attach its live stream to it.
					resyncClient(webviewView.webview);
				} else {
					forgetFocus(webviewView.webview);
				}
			});
			attach(webviewView.webview);
			syncActive();
		},
	};
	ctx.effect(() => {
		const disposable = vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
			webviewOptions: { retainContextWhenHidden: true },
		});
		return () => disposable.dispose();
	});

	const openChat = async (): Promise<void> => {
		if (panel) {
			// The chat was popped out on purpose: bring it back where the user put it.
			panel.reveal();
			focusGuest(panel.webview);
			return;
		}
		try {
			await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
		} catch {
			try {
				await vscode.commands.executeCommand(CONTAINER_ID);
			} catch {
				openPanel();
			}
		}
		if (view) {
			focusGuest(view.webview);
		}
	};

	/** Starts the SillyTavern-style selection that deletes a turn and every later one. */
	const selectMessages = async (): Promise<void> => {
		const inform = (text: string): void => {
			void vscode.window.showInformationMessage(`Comonad: ${text}`);
		};
		const session = ctx.sessions.active();
		if (!session) {
			inform('there is no chat to edit.');
			return;
		}
		if (!turnsOf(session.transcript).length) {
			inform('this chat has no messages to delete.');
			return;
		}
		if (sessionRunning(session.id)) {
			inform('a turn is running in this chat. Wait for it to finish or stop it before deleting messages.');
			return;
		}
		if (session.cursor) {
			inform('this chat has a suspended tool call. Resume or stop it before deleting messages.');
			return;
		}
		if (hasActiveWork(session)) {
			inform('this chat has tasks in flight. Stop them in the Task Graph before deleting messages.');
			return;
		}
		if (readyClients.size) {
			await openChat();
			for (const client of readyClients) {
				post({ type: 'delete-mode' }, client);
			}
			return;
		}
		pendingDeleteMode = session.id;
		await openChat();
		if (pendingDeleteMode && readyClients.size) {
			pendingDeleteMode = null;
			for (const client of readyClients) {
				post({ type: 'delete-mode' }, client);
			}
		}
	};

	/**
	 * Put a structured reference in the composer of the chat the command just revealed. `notation`
	 * is the display text; a caller without one gets it derived from the request.
	 */
	const insertReference = (reference: ReferenceRequest, notation = formatReference(reference)): void => {
		const target = panel?.webview ?? view?.webview;
		if (target && readyClients.has(target)) {
			post({ type: 'addReference', reference, notation }, target);
			return;
		}
		// The composer has not loaded yet: the next ready message puts it in.
		pendingReferences.push({ reference, notation });
	};

	// The focus handoff in openChat is async: `editorTextFocus` stays true for a few frames after
	// the first press, so a fast double-press (or the macOS expandLineSelection dance) can fire
	// this twice and drop the reference twice, racing the visibility-triggered full refresh. One
	// gesture, one reference — the command sees no key events, so the window is time-based.
	let referenceCooldownUntil = 0;
	/** Cmd+L on a selection: the editor's lines as a structured file reference in the composer. */
	const referenceSelection = async (): Promise<void> => {
		const now = Date.now();
		if (now < referenceCooldownUntil) {
			return;
		}
		referenceCooldownUntil = now + 400;
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) {
			void vscode.window.showInformationMessage('Comonad: select some code first.');
			return;
		}
		if (editor.document.uri.scheme !== 'file') {
			void vscode.window.showWarningMessage('Comonad: only selections in file editors can be referenced.');
			return;
		}
		// Prefer the chat's workspace; an outside file keeps its absolute path and the resolver's
		// policy decides whether it can be read.
		const workspace = ctx.sessions.active()?.policy.workingDirectory || ctx.settings.workspace();
		const relativePath = workspace ? relative(workspace, editor.document.uri.fsPath).split(sep).join('/') : '';
		const path = relativePath && !relativePath.startsWith('..') ? relativePath : editor.document.uri.fsPath;
		const start = editor.selection.start.line + 1;
		let end = editor.selection.end.line + 1;
		if (editor.selection.end.character === 0 && editor.selection.end.line > editor.selection.start.line) {
			end -= 1;
		}
		const reference: ReferenceRequest = { kind: 'file', path, range: { start, end: Math.max(start, end) } };
		await openChat();
		insertReference(reference);
	};

	ctx.effect(() => () => {
		panel?.dispose();
		panel = null;
		view = null;
		chatUsed = false;
		focusedClients.clear();
		pendingReferences = [];
		pendingDeleteMode = null;
		mentionFiles.dispose();
		syncFocus();
		syncActive();
	});
	registerCommand(ctx, 'comonad.openChat', () => openChat());
	registerCommand(ctx, 'comonad.referenceSelection', () => referenceSelection());
	registerCommand(ctx, 'comonad.openChatWindow', () => openPanel({ popOut: true }));
	// The title-bar icons are commands; the chat list itself lives in the webview.
	registerCommand(ctx, 'comonad.toggleHistory', () => post({ type: 'toggleHistory' }));
	registerCommand(ctx, 'comonad.selectMessages', () => selectMessages());
}
chatPanel.inject = ['sessions', 'agent', 'orchestrator', 'runs', 'attachments', 'references', 'settings', 'model', 'usage', 'commands', 'catalog', 'audit', 'log', 'host'];

function splitChoices(labels: Record<string, string>): { id: string; label: string; description: string }[] {
	return Object.entries(labels).map(([id, label]) => {
		const [short, detail] = label.split(' — ');
		return { id, label: short ?? id, description: detail ?? '' };
	});
}

function trimTitle(title: string): string {
	return title.length > 42 ? `${title.slice(0, 42)}…` : title;
}

export function chatDocument(webview: vscode.Webview, extensionUri: vscode.Uri, assets: readonly ChatAssetSpec[] = []): string {
	const nonce = randomBytes(16).toString('base64');
	const uri = (file: string): string => String(webview.asWebviewUri(vscode.Uri.file(file)));
	const script = String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'chat.js')));
	const markdown = String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'markdown.js')));
	// The composer's editor bundle: it owns `#input`, and chat.js only calls its facade, so it has to
	// be there before the chat script runs.
	const composer = String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'composer.js')));
	const style = String(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', 'chat.css')));
	const assetStyles = assets.flatMap((asset) => asset.styles ?? []).map(uri);
	const assetScripts = assets.flatMap((asset) => asset.scripts ?? []).map(uri);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${escapeAttribute(style)}" />
${assetStyles.map((src) => `<link rel="stylesheet" href="${escapeAttribute(src)}" />`).join('\n')}
</head>
<body>
<!-- The bar is the recent-chats list's frame and nothing else: born folded, it opens with the list.
     Left up by default it reads as a black band under the title until the first state push — which
     waits on model discovery — i.e. as a shadow while the extension is still loading. -->
<header id="bar" hidden>
	<div id="chats" hidden>
		<div id="chats-card">
			<div id="chats-search">
				<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4"/><path d="M10 10l3.4 3.4"/></svg>
				<input id="search" type="search" placeholder="Search recent chats" spellcheck="false" autocomplete="off" />
				<button id="chats-scope" type="button" aria-pressed="false">This workspace</button>
			</div>
			<div id="chats-list"></div>
		</div>
	</div>
</header>
<main id="messages"></main>
<!-- A subagent's own conversation: the parent chat stays underneath, untouched. -->
<div id="subagent-view" hidden role="dialog" aria-modal="true" aria-label="Subagent session">
	<div id="subagent-head">
		<button id="subagent-close" type="button" class="ghost" data-tip="Back to the chat">← Back</button>
		<span id="subagent-title"></span>
		<span id="subagent-status" aria-live="polite"></span>
		<button id="subagent-stop" type="button" class="ghost" data-tip="Stop this task — its transcript is kept so it can be resumed" hidden>Stop</button>
	</div>
	<div id="subagent-children" hidden role="group" aria-label="Task sessions"></div>
	<div id="subagent-messages"></div>
</div>
<!-- The whole task graph: a root card and one card per task, with every child session. -->
<div id="task-graph-view" hidden role="dialog" aria-modal="true" aria-label="Task graph">
	<div id="task-graph-panel">
		<div id="task-graph-head">
			<div id="task-graph-heading">
				<span id="task-graph-title">Task Graph</span>
				<span id="task-graph-subtitle"></span>
			</div>
			<button id="task-graph-stop" type="button" class="ghost" data-tip="Stop every queued, running or verifying task — each one stays resumable" hidden>Stop all</button>
			<button id="task-graph-close" type="button" class="ghost" aria-label="Close the task graph" data-tip="Close the task graph">✕</button>
		</div>
		<div id="task-graph-body">
			<div id="task-graph-root"></div>
			<div id="task-graph-tasks"></div>
		</div>
	</div>
</div>
<footer>
	<!-- Floats at the bottom of the transcript, above every footer row, whenever the reader has
	     scrolled away from the newest message. -->
	<button id="jump-latest" type="button" hidden data-tip="Jump to the newest message">↓ Latest</button>
	<div id="todos" hidden>
		<button id="todos-toggle" type="button" aria-expanded="true" data-tip="Collapse the todo list">
			<span id="todos-chevron" aria-hidden="true">▾</span>
			<span id="todos-title" class="todo-head"></span>
		</button>
		<button id="todos-new" type="button" class="ghost" data-tip="Start a new todo list">New list</button>
		<div id="todos-list"></div>
	</div>
	<div id="delete-bar" hidden role="region" aria-label="Delete messages" aria-describedby="delete-hint">
		<span id="delete-hint" aria-live="polite"></span>
		<span id="delete-count" aria-live="polite"></span>
		<span id="delete-actions">
			<button id="delete-cancel" type="button" class="ghost">Cancel</button>
			<button id="delete-confirm" type="button" class="primary" disabled>Delete…</button>
		</span>
	</div>
	<div id="composer-shell">
		<div id="changes-panel" hidden>
			<div id="changes-head">
				<button id="changes-toggle" type="button" class="ghost" data-tip="Collapse the changed files" aria-expanded="true">▾</button>
				<span id="changes-title"></span>
				<span id="changes-actions">
					<button id="changes-undo" type="button" class="ghost">Undo</button>
					<button id="changes-keep" type="button" class="ghost">Keep</button>
					<button id="changes-review" type="button" class="primary">Review</button>
				</span>
			</div>
			<div id="changes-list"></div>
		</div>
		<div id="editor">
		<div id="composer-pastes" class="composer-pastes" hidden></div>
		<div id="composer-images" class="composer-images" hidden></div>
		<!-- The editor is the composer bundle's mount: it draws CodeMirror inside this div, so a pick
		     is an inline pill in the prompt rather than a chip in a row of its own. -->
		<div id="input" class="composer-input" role="textbox" aria-multiline="true" aria-label="Message Comonad" spellcheck="false" autocorrect="off" autocapitalize="off" data-placeholder="Ask Comonad…  @ to reference context · / for commands · $ for skills"></div>
		<div id="mention" class="mention-menu" role="listbox" aria-label="Composer suggestions" hidden>
			<div id="mention-head" class="mention-head" hidden></div>
			<div id="mention-list"></div>
		</div>
		<div id="context-card" class="context-card" role="dialog" aria-labelledby="context-card-title" hidden></div>
		<div id="controls">
			<div class="pill" data-control="model">
				<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Model"><span class="pill-label"></span><span class="chev">▾</span></button>
				<div class="pill-menu" hidden></div>
			</div>
			<div class="pill" id="task-graph-wrap" data-control="tasks" hidden>
				<button id="task-graph-pill" class="pill-trigger" type="button" data-tip="Open the Task Graph">
					<span class="tg-pill-icon"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.5"/><circle cx="13" cy="3.5" r="1.5"/><circle cx="13" cy="8" r="1.5"/><circle cx="13" cy="12.5" r="1.5"/><path d="M4.5 8h3.5M8 8l3.5-4.5M8 8h3.5M8 8l3.5 4.5"/></svg></span>
					<span class="pill-label">Task Graph</span>
					<span id="task-graph-count" class="tg-pill-count"></span>
					<span id="task-graph-dot" class="tg-pill-dot"></span>
				</button>
			</div>
			<!-- What belongs at the right edge of the box: the chips, the generation menu and Send. -->
			<div id="sendbar">
				<button id="context-ring" class="context-ring" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="context-card" data-tip="Show context usage" hidden>
					<svg viewBox="0 0 18 18" aria-hidden="true" focusable="false">
						<circle class="context-ring-track" cx="9" cy="9" r="7" pathLength="100"></circle>
						<circle class="context-ring-value" cx="9" cy="9" r="7" pathLength="100" stroke-dasharray="0 100"></circle>
					</svg>
				</button>
				<div class="pill pill-caret" data-control="generate">
					<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="More generation types" data-tip="More — Continue, Impersonate, Swipe, Regenerate, Quiet"><span class="pill-label">More</span><span class="chev">▾</span></button>
					<div class="pill-menu" hidden></div>
				</div>
				<button id="stop" class="ghost" data-tip="Stop the running turn — background tasks keep running; stop them in the Task Graph" hidden>Stop</button>
				<button id="send" class="primary" data-tip="Send — Enter">Send</button>
			</div>
		</div>
	</div>
	</div>
	<div id="pills">
		<div class="pill" data-control="mode">
			<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Work mode"><span class="pill-label"></span><span class="chev">▾</span></button>
			<div class="pill-menu" hidden></div>
		</div>
		<div class="pill" data-control="approval">
			<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Tool approval"><span class="pill-label"></span><span class="chev">▾</span></button>
			<div class="pill-menu" hidden></div>
		</div>
		<div class="pill" data-control="sandbox">
			<button class="pill-trigger" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Sandbox mode"><span class="pill-label"></span><span class="chev">▾</span></button>
			<div class="pill-menu" hidden></div>
		</div>
		<span id="environment" hidden></span>
	</div>
	<div id="chat-notice" class="chat-notice" hidden></div>
</footer>
<div id="tip" hidden></div>
${assetScripts.map((src) => `<script nonce="${nonce}" src="${escapeAttribute(src)}"></script>`).join('\n')}
<script nonce="${nonce}" src="${escapeAttribute(composer)}"></script>
<script nonce="${nonce}" src="${escapeAttribute(markdown)}"></script>
<script nonce="${nonce}" src="${escapeAttribute(script)}"></script>
</body>
</html>`;
}

/** A URI written into an HTML attribute; webview URIs can contain characters that would close it. */
function escapeAttribute(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('"', '&quot;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll("'", '&#39;');
}
