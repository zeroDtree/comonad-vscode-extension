# Change Log

All notable changes to the "comonad" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [1.3.1] — 2026-12-26

- Enforce No sandbox mode on hosts without an OS sandbox

## [1.3.0] — 2026-12-24

- Update changelog and remove session title from chat UI
- Refactor settings panel: reorganize tabs, remove Inspect tab and Mermaid dependency, and split prompt/tool management
- Add provider setup checks, session management, and settings UI enhancements
- Add grepMaxHits setting, optimize caching, and improve trace/audit performance
- Bump protocol version to 3 and add denied path security checks

## [1.2.2] — 2026-12-22

- Update package script to run type checks and linting before build and update docs
- Settings: Prompts edits Comonad blocks and previews assembled messages; Tools is the tool catalog; plugin dependency trees open from Plugins. The Inspect tab and Tool Policy Flow diagram are gone from the panel.
- Settings: Default model, Reasoning and Context window now live together on the Models tab.
- Chat: the session title row above the transcript is gone; titles stay in Recent chats and the sidebar.

## [1.2.1] — 2026-12-22

- Add extension icon to comonad-local package

## [1.2.0] — 2026-12-22

- Update VSIX build instructions and sync version counts in scripts
- reinit
- init

## [1.1.1] — 2026-12-21

- docs: remove redundant provider details from README

## [1.1.0] — 2026-12-21

- docs: remove "not for you" disclaimer from README and documentation files
- docs: update documentation files and add Models guide for improved structure and coverage
- feat(docs): update README and index documentation for improved clarity on model configuration and capabilities
- feat(chat): update footer background and add row-modes styling for improved UI clarity
- feat(chat): add message timestamps for sent, received, and replied messages with styling
- Refactor orchestration and tool policies for improved clarity and functionality

## [1.0.2] — 2026-12-20

- feat(inspect): add Prompts sub-tab for viewing assembled message sequences and update related UI components

## [1.0.1] — 2026-12-20

- refactor: enhance scope control synchronization and update related tests

## [1.0.0] — 2026-12-20

- refactor: optimize session handling with caching and coalesced refreshes; update related tests
- Refactor chat composer to save settings in active session instead of workspace; update tests and UI components accordingly

## [0.9.2] — 2026-12-18

- refactor: implement fork boundaries and enhance chat forking logic

## [0.9.1] — 2026-12-18

- refactor: adjust footer and button styles for improved layout and consistency
- refactor: enhance search field width and improve scope title layout for better accessibility
- refactor: adjust sidebar and search field styles for improved layout and accessibility
- test: validate CSS adjustments for sidebar and tabs layout
- test: validate CSS adjustments for compact sidebar and tabs

## [0.9.0] — 2026-12-17

- refactor: update settings and chat panel UI for improved accessibility and layout
- feat: implement auto-collapse for settled turns' processes and tool calls

## [0.8.0] — 2026-12-14

- feat(chat): update context-window menu to read model's catalog window and enhance thinking ladder declaration
- feat(sandbox): update scratch cleanup process and UI hints
- feat: remove scratch usage features and related UI elements
- feat: add scratch management features and integrate into UI

## [0.7.10] — 2026-12-13

- feat: enhance tool call validation and schema enforcement

## [Unreleased]

- feat(settings): Inspect → Plugins drops the Layer and Provides columns; Inspect → Prompts shows the assembled message sequence as a color-coded list with a full-message view.
- feat(settings): add a Session scope for per-chat settings; chat composer picks (model, reasoning, context window, mode, approval, sandbox and plan Build) now default to the active chat instead of the workspace file.
- fix(settings): collapsed choice controls show only the short label; the full description remains in the option tooltip and above the control.
- perf(sessions): cache loaded chat documents and coalesce session refreshes so switching or creating a chat no longer reparses every session file.
- fix(chat): the context-window menu reads the model's catalog window again (`modelWindow`), and DeepSeek declares its five-rung thinking ladder instead of inheriting the protocol's six-rung default with `minimal`.
- feat(sandbox): workspace-write shells now use the session scratch's `tmp` instead of the project's `.comonad/tmp`. macOS points `TMPDIR` there; Linux keeps bwrap's private `/tmp`; the old workspace temp path is no longer created. Existing `<workspace>/.comonad/tmp` directories are not cleaned automatically; remove them by hand. Scratch cleanup is configurable (`scratchCleanup`, `scratchRetainDays`) and exposed through `/clean` and a Settings button.
- feat(chat): the composer's permanent status line is gone; its session totals live in the Context usage card. Approval waits and local-model disconnects remain as a conditional notice.
- feat(chat): the composer's context share is a ring beside Generate. It fills with the share of the window the last request used and opens a **Context usage** card that breaks the request into the prompt blocks (Identity, Tools, Instructions, Memory, Skills, Orchestration), Runtime snapshots, Tool definitions, MCP tools and Conversation. The total stays the provider's measurement; the rows split it by the local estimate so they add up to it. The card keeps the session totals, and a chat with no request shows an empty ring.
- fix(model): a provider may speak several API families from one origin, and the model catalog's family now selects the wire. OpenCode Go's `claude-*` models go through the Anthropic Messages API (streaming thinking, native tool calls) instead of the OpenAI-compatible translation layer; `deepseek-*` stays on Chat Completions. A model whose family the provider does not declare is hidden from the menu and refused with a clear error. A provider entry may pin one wire with `wire` (custom gateways).
- fix(model): every request now has explicit liveness clocks — connect, idle, progress. A silent stream fails with `timeout` naming the phase instead of looking like a hang; only the user's Stop produces `aborted`. An empty completion is `empty_response`, `[DONE]` and `message_stop` end the stream immediately, and the agent's separate 180-second watchdog is gone.
- fix(tools): tool calls are validated against the offered tool's schema before they run or reach the transcript. A malformed call is rejected with a tool result explaining what was wrong, so the model can retry instead of poisoning the session with a 400 on replay.
- breaking: a provider entry's `protocol` field is now `wire`, and provider definitions declare `baseURL` + `wires` instead of `defaults`. Entries that never set `protocol` need no change.
- fix(model): thinking is now a capability the model declares, not a ceiling every wire guesses. The catalog's `capabilities.reasoning` is read into `ModelInfo.thinking`, the protocol declares which ladder it can encode, and one resolver trims the pick — so a model with a shorter ladder gets the nearest rung instead of an out-of-range value, a model that declares no ladder offers only Auto/Off, and `Off` is a real switch where the endpoint has one. The composer's menu is built from that ladder and the pill shows the trim (`Max → high`). `topEffort` is gone.
- fix(model): a thinking chain is no longer invisible. The Messages wire asks for `adaptive` thinking with a summary by default (`thinkingDisplay` opts out), captures the block's `signature`, and replays it first in the next assistant turn; an omitted chain still returns its signature instead of being dropped. The Gemini wire now spends the pick as a thinking budget and asks for thoughts instead of silently ignoring every level but Off.
- fix(model): a model's wire is chosen from the families the provider actually declares. A model that lists an unimplemented family next to a declared one is routed to the declared one rather than hidden.
- feat(chat): the composer's two menus speak in the provider's numbers. The context ladder is bounded by the window the model's catalogue entry declares (`Auto (1M)`, sizes up to it, its own row when it is not a round number) and an over-large pick says so; the reasoning ladder is the model's own — `minimal` and `xhigh` included — and the rung names are derived from the endpoint's words instead of a fixed table. `none` in a ladder now means the endpoint can be turned off.
- fix(model): a model's facts are merged field by field instead of object by object: entry override > endpoint listing > curated table. A gateway that mentions only `supported` no longer erases the thinking ladder, and the endpoint's window now outranks a stale curated number. The Messages and Gemini listings are read for what they publish — window, output cap, effort rungs, thinking types — so `max_tokens` is no longer hand-copied, retired models are skipped, and a model that only accepts `thinking.type: "enabled"` is asked with a budget instead of `adaptive`. Disagreements land in the output channel.

## [0.7.9] — 2026-12-11

- feat(chat): the model menu only lists providers that can run. Unconfigured vendors (the setup rows for Kimi, OpenRouter, Qwen…) and providers without a key (`missing`) are no longer offered there; Settings → Models keeps them for repair, and the "⚙ Configure a provider…" row remains the one setup entry.

## [0.7.8] — 2026-12-11

- fix(chat): folding a long prompt no longer scrolls the transcript to the latest message. The fold anchors on the prompt's action row and restores the scroll offset; a reader already at the end stays at the end.

## [0.7.7] — 2026-12-11

- feat(plugin): the bundled Markdown math (KaTeX) plugin is installed by default on first run. Disable or uninstall it in Settings → Plugins; the decision is remembered in `~/.comonad/plugins/.defaults.json` and it is never re-added automatically. PDF documents stays opt-in.

## [0.7.6] — 2026-12-11

- fix(local): the catalog notification ran in the app context and threw `cannot get property "log" without inject`, so a local provider edit never refreshed the remote window. It now lives in an injected plugin (`localCatalog`) with a debounced, logged handler.
- fix(local): the remote "Local providers" row names the configured default model instead of the first model the endpoint lists, and shows how many models the provider offers.
- feat(local): a failed catalog notification is written to the `Comonad Local` output channel instead of being swallowed.

## [0.7.5] — 2026-12-11

- feat(local): provider edits are pushed to open remote windows. Saving/deleting in the local panel, setting or forgetting a key, and a hand-edited `~/.comonad-local/settings.json` all notify the workspace extension, which re-reads only the local catalog (forced past the local host's model-list cache). The 60-second refresh and the **Refresh** button remain the fallback.

## [0.7.4] — 2026-12-11

- fix(local): the bridge lease no longer strands a remote window. An idle, slept or restarted local host recovers on the next call (ping → re-hello → one retry); `connection is not open` is no longer terminal until Reload Window.
- fix(local): a failed catalog read keeps the last known local rows as stale instead of clearing them and reporting "Model profile … is gone".
- feat(settings): the local provider card shows Connected / Connecting / Disconnected with the reason and a **Reconnect** button; `Comonad: Reconnect Local Model Host` does the same from the palette.
- fix(settings): the Default model combo no longer keeps a stale label when the model list is empty.
- feat(chat): a local model whose bridge is down says so in the status line instead of only failing the turn.
- perf(streaming): `model.next` waits up to 1 s for an event instead of polling every 75 ms; the local host still returns on the first event.

## [0.7.3] — 2026-12-10

- feat(versioning): synchronize versioning across extensions and update related scripts
- feat(chat): adjust vertical alignment for active chat button and add related tests
- feat(provider): enhance local provider key display and styling
- feat(settings): add configurable prompt fold height for long prompts
- feat(chat): manage running state per chat session, enhancing chat functionality
- feat(todos): implement new list functionality and improve todo management
- feat(chat): ensure streaming events are scoped to the active chat session

## [0.7.2] — 2026-12-10

Build comonad-local before packaging the VSIX

## [0.7.1] — 2026-12-10

- refactor: streamline test and package commands across documentation and scripts
- fix

## [0.7.0] — 2026-12-10

- feat: separate release preparation and publishing processes with new scripts
- doc
- feat: enhance local model provider settings and UI
- feat: add model settings UI and functionality
- feat: introduce model host package and update protocol version
- chore: initialize pnpm workspace and update scripts for monorepo structure
- feat: enhance file review and checkpoint functionality with new error handling and path restrictions
- feat: add navigation and auto jump functionality in file review

## [0.6.3] — 2026-12-06

- feat: implement chat message deletion functionality

## [0.6.2] — 2026-12-06

- feat: introduce notification delay configuration and enhance test wait mechanisms
- feat: enhance provider status handling with pending state and error reporting

## [0.6.1] — 2026-12-05

- feat: update chat references from code to context and remove welcome lead sentence
- feat: implement repaintsAfterForeignTurn function to manage chat panel updates during turn preemption
- ^v^

## [0.6.0] — 2026-12-04

event system

## [0.5.0] — 2026-12-03

skill system

## [Unreleased]

### Architecture

- **Comonad is now a pnpm monorepo with two VS Code extensions.** `packages/comonad` is the workspace
  extension; `packages/comonad-local` is an optional UI-side local model host. `packages/protocol`
  defines the versioned `model.*` RPC contract, `packages/model-host` shares catalog/runtime adapters,
  and `packages/comonad-model` keeps the provider/protocol/runtime package.
- **Hybrid ModelHosts replace the Transport Bridge.** Remote providers keep their settings and keys on
  the remote host; local providers live in `~/.comonad-local/settings.json` with keys in the local
  extension's `SecretStorage`. Model refs are scoped: `local/<provider>[:<model>]`,
  `remote/<provider>[:<model>]`; `auto` prefers a key-ready local provider. `modelHost` and the
  `http.*` / `credentials.*` RPC methods are removed.
- **Protocol v2** exposes `model.catalog`, `model.open/chunk/start/next/cancel`,
  `model.complete` and `model.completeQuiet`. The workspace extension no longer sends provider URLs,
  headers or API keys to the local host.
- **Local Provider Manager is a form.** It supports add/edit/delete, Set/Forget key, Probe, a
  filterable Default model selector, advanced JSON fields, and local validation. The remote Settings
  page shows local providers read-only and offers **Open Local Model Settings**.
- **Model menus refresh automatically.** A local catalog ready/invalidated event refreshes the chat
  model menu and remote Settings; `local`/`remote` and `default` badges are shown.
- **Release preparation and publishing are separate.** `scripts/bump-version.sh` updates the main,
  root and extension-pack versions, syncs install snippets, updates `CHANGELOG.md`, and commits
  `release: x.y.z`. `scripts/auto_publish.sh` is now publish-only: it validates the current version,
  builds, tags, pushes, and watches the workflow. Both scripts use pnpm and understand the monorepo;
  re-running publish after a failure no longer bumps the version again.
- **Streaming events stay in the chat that owns the turn.** A new or switched chat no longer paints
  another chat's late text, tool cards, attachments or notices. The host tags stream messages with
  their session id and filters non-active turns; the webview ignores foreign session messages before
  its tool-result fallback can turn raw output into a notice.
- **Todo lists have an explicit lifecycle.** The footer can start a new list without creating a new
  chat; the reset boundary survives reloads and transcript cuts, stale caches are invalidated on
  edit/delete/replay, and the footer renders every item instead of silently stopping at six.
  `todo_write` now accepts at most one in-progress item and tells the model to start a fresh list
  for an unrelated task.
- **Running state belongs to each chat.** Starting or switching chats no longer inherits another
  chat's Stop button or send lock. A panel may run several chat sessions at once; each chat still
  allows only one active turn, and Stop targets the card that sent it.
- **A long prompt's folded height is a UI setting.** **Long prompt height** (Settings → UI, default 10
  lines, 3–40) sets how much of a long prompt a bubble shows before **Show more**; a Build turn, which
  inlines the plan, folds to that height instead of a fixed 18. The setting also decides when the
  toggle appears, and an open prompt stays open when it changes. The bubble's width is unchanged.
- **The two extensions share one version.** `comonad-local` moves from its own `0.1.0` line onto the
  workspace extension's version; `version:bump` moves both (with the monorepo root and the extension
  pack), and the publish script, the tag check and `reinstall` refuse a mismatched local version. The
  RPC protocol integer, not the version string, still decides compatibility.

### Added

- **The File Review tab can move through changes one at a time.** **Next Change** (also `F8`) jumps
  to the next block, looping at the end; **Keep** or **Undo** on a block moves to the next change
  automatically, controlled by an **Auto Jump** toggle that starts on and is remembered per review
  tab.
- **Keep and Undo in the File Review tab respond immediately and skip redundant journal work.**
  A block shows a short `Working…` disabled state while the action runs, and the journal/refresh
  path avoids duplicate file hashing, pending scans and diff passes. The final Keep/Undo result and
  all review checks are unchanged.
- **Messages can be deleted from a chosen turn to the newest.** A prompt's trash action or
  **Comonad: Select Messages to Delete** starts a selection; choosing a turn highlights it and every
  later turn, and **Delete…** confirms with the exact turn/message counts in a native modal. The cut
  always falls on a user prompt, so a tool call never loses its result; marks, fold markers, quiet
  cards, runtime snapshots, subagent links and an invalidated summary are cleaned up with it, while
  files, child sessions, the task graph, usage and the audit trail stay. Deletion is refused while a
  turn is running or paused, or while task work is in flight.
- **The user can stop a subagent from the chat.** Every live task carries **Stop** in its Task Graph
  card, on its delegation card and in the child overlay; the graph header offers **Stop all (n)** for
  the whole chat, and *Comonad: Stop All Subagents* does the same from the palette. A user stop is an
  interrupt, not a discard: the node becomes `interrupted` with `stopped by the user` as its reason,
  the child transcript and every file it wrote stay, and **Resume** continues the same session
  without spending an attempt. A paused task is never touched and a run already settling is left to
  settle. A stop leaves a task notice, and an idle chat may wake one notification turn (gated by
  `backgroundNotifications` as usual) that is told explicitly not to resume, replan or restart what
  the user stopped. The chat's own **Stop** button still stops only the running turn, and
  `task_cancel` keeps the Orchestrator's discard semantics.
- **A task-update notice is a folded card, not a wall of text.** The wake prompt a settled
  background task writes into the transcript now carries `notice` beside its text: a title, a count
  per way the task settled, and one item per task with its id, role, summary and whether it can be
  resumed. The text the model reads is byte-for-byte unchanged. The chat draws the card closed by
  default — a head with the counts and a relative time — and opening it lists the tasks; a notice
  stored before the card existed draws the same head with its text as the body.
- **Background dispatch with completion notifications.** `delegate` and `resume` now only dispatch
  durable background work and return handles immediately; the Orchestrator writes a one-line
  dispatch summary and ends its turn. When a task finishes or pauses, a completion notice is written
  to the task inbox; an idle chat wakes one low-priority automated `notification` turn to resume,
  replan, cancel or tidy up. A user prompt always wins and preempts a notification turn.
  `backgroundNotifications` controls the wake; with it off the notice waits for the next user turn.
  `task_wait` remains an explicit foreground wait, used only when the user asks to wait or the answer
  needs the result. `task_cancel` leaves sibling failures alone unless the Orchestrator decides to
  stop them. `task_graph` can run in `model` or `auto` mode; auto starts ready nodes as their
  dependencies are accepted. Worker and verifier runs share one durable, persisted queue, honour
  `subagentConcurrency` (default 4), and settle idempotently after an extension-host restart. Stop on
  the main turn leaves background work running; **Stop All Subagents** cancels it. Verification is
  per node, so a fast worker no longer waits for a slow sibling. See
  [Orchestration](docs/guide/orchestration.md) and
  [Claude Code background subagents](https://code.claude.com/docs/en/sub-agents#run-subagents-in-foreground-or-background).
- **A `$name` mention renders as a pill, like an `@` reference.** A pick from the `$` completion
  writes the mention as a pill — the same pill an `@` reference becomes: one atomic span that
  Backspace or Delete removes whole — and a sent message renders its mentions as the same pills in
  the bubble, kept when the session is reopened. Clicking a skill pill opens that skill's
  `SKILL.md`. Only a pick makes a pill: `$name` typed or pasted by hand stays ordinary text (a
  pasted notation is not a pick) and loads nothing. Skill pills and `@` reference pills mix
  in one message and share the cap of 20 pills per message.
- **A pill in the composer opens its pick on click.** Clicking a pill in the input box opens its
  target in the editor — a file or symbol pill with its line range selected, a skill pill its
  `SKILL.md` — both in the main composer and when editing a sent prompt. A folder pill keeps its
  caret-only behaviour, and clickable transcript pills now show a pointer and brighten on hover.
- **The `$` completion list shows full skill names.** Names are never truncated, and hovering a row
  shows the skill's description.
- **Skills load in three stages from four agent directories.** A `SKILL.md` folder under the project
  or user `comonad`, `claude`, `codex` or `copilot` skill folder is discovered on start and on
  change; project folders are read only in a trusted workspace. The system prompt lists metadata
  only (a 4,000-character budget, degrading to bare names), the `skill` tool loads a body with its
  resource manifest, and resources are read with `read_file`. A skill's id is `source:name`; a bare
  name works only when it is unique, and ambiguity returns the candidates. `allowed-tools` is never
  authorization, and discovery never executes a script. Each load writes a `kind: "skill"` audit
  record with the file's `sha256`. A user runs one by picking `$name` or `$source:name` from the skill
  completion, and `/skills` only browses the catalog. See
  [Skills](docs/guide/skills.md).
- **Dangerous commands can be auto-approved or reviewed by a second model.** `dangerousCommands`
  stays `ask` by default; `allow` runs the command without the confirmation, and `llm_review`
  sends the command to a separate one-shot LLM (`modelRoutes.dangerReview`, the chat's own model
  when unset) and asks the user only when it declines or cannot answer. The reviewer never
  overrides a hard denial, a user `ask` rule or the sandbox; a subagent always stays `ask`.
  Decision traces gain a `danger-review` layer, and `PolicySnapshot` is version 3.

### Fixed

- **The footer todo list survives a window reload and can be folded.** The live list was only an
  in-memory map on `Agent`, so reloading the window erased it even though the chat's transcript
  still held every `todo_write` call. A first read now rebuilds the list from the transcript's
  last successful `todo_write` (denied, stopped and unfinished calls are skipped), and the `Todos
  n/m` head is a toggle that folds the chips away and remembers the choice.
- **Quiet replies stay where they were asked.** A quiet turn writes no transcript, so the card is
  now anchored by the transcript length it ended at (`QuietReply.anchor`, written by
  `Sessions.addQuietReply()`) and redrawn at that boundary instead of piling up at the end of the
  chat; a summary that covers the boundary folds the card into "Show original messages" with its
  turns. The 100-card cap is gone: a card is never dropped for being old.

### Breaking changes

- **Skill invocation is pick-only; `/skill` is removed.** A skill runs only when a pick from the
  skill completion writes its `$name` or `$source:name` pill into the message; one message may carry several pills
  and all of them load, every picked skill's `SKILL.md` body is injected as a `<skill>` fragment
  for that turn only, and a later turn needs the pill again. The message keeps its text exactly
  as written: a `$name` typed or pasted by hand is plain text — it loads nothing, raises no hint,
  and never names a skill into action — pasted text that names a skill is quiet — and
  `user-invocable: false` cannot be picked
  (the model can still load it) while `disable-model-invocation: true` still runs from a pick. The
  model can still load a skill on its own through the `skill` tool when a task matches its
  description — that has nothing to do with the typed text. Typing a skill's full name and pressing
  Enter completes it into a pill; press Enter again to send. `/skill` is gone
  and `/skills` only browses (list the skills you can pick, or show one skill's metadata);
  typing `$` in the composer completes skills, and skill audit records gain `via: "mention"`. The
  model's `skill` tool (list/search/load) is unchanged. See [Skills](docs/guide/skills.md).
- **The system prompt is now stable; each turn's policy, todos, task board and context travel as a
  model-only runtime message before the user prompt.** The `Todos` and `Context` prompt blocks are
  replaced by one `Runtime` block (`comonad-runtime`); old layout entries for `comonad-todos` and
  `comonad-context` are ignored. The runtime is stored per chat in `session.runtime`, not in the
  transcript, so the cached prefix survives a turn that changes the board or the todo list.
- **Anthropic prompt caching is on by default.** The Messages request carries a top-level
  `cache_control: {type: 'ephemeral'}`; summary/soft-route/hook calls opt out. Cache writes are
  billed by the provider, so the 5-minute TTL is the default and `promptCacheTtl: '1h'` is opt-in.
- **Cache statistics now separate the main conversation from summaries and show the last request.**
  `SessionUsage` gains `last` and `summary`; `inputTokens`, `requests` and `cachedTokens` count only
  the main conversation. The status line shows `cache <total> (<cumulative>%) · last <last>%` and
  `/cost` lists summaries separately.
- **A failed cache hit is diagnosable.** A request that reports zero cached tokens after an earlier
  request logs the first changed system block, tool definition or message, or says the prefix was
  unchanged (a provider/route/TTL miss).

- **The sandbox mode label Full access is now No sandbox.** The settings value stays
  `danger-full-access`; the mode label, status copy and docs use the new name. Work mode labels no
  longer say 'the workspace': the mode names a capability, and the sandbox mode names the range.
- **A pick is an inline pill in the prompt, not a chip above the input.** The composer writes a
  pick's notation where you typed the `@query` — `@src/auth.ts:9-13`, `@src/lib/`,
  `@symbol:src/auth.ts:AuthService` — and keeps the structured request beside it; a pill is one
  unit of the text: Backspace or Delete removes it whole, the caret never lands inside it, copying
  it gives the notation, and undo restores it with the text around it. Picking the same item
  twice makes two pills and one reference; a message carries at most 20 references, and may be
  picks only, with no text.
- **A prompt's text `@` is no longer parsed.** The composer sends the picks as a structured
  `references` list, and the agent no longer scans prose for `@`. A hand-typed `@src/auth.ts`, an
  npm scope such as `@scope/pkg`, an email address and every `@` inside a pasted log are ordinary
  text: nothing is read and no error note is added. A reference exists only when it comes from the
  `@` picker, from **Current selection**, or from the `Cmd+L` / `Ctrl+L` chord. There is no
  compatibility mode: old chats load, but their body text is not re-parsed, and the `@` tokens in
  a sent message's text are not clickable — only that message's pills or stored chips open a file
  or symbol at its line range.
- **`Message.referenceSpans` records where each pick sits in a prompt.** An entry is
  `{start, end, request}` over the message's `content`, checked against the text both when the
  prompt is sent and when a session is loaded, so a reload, fork, swipe or regenerate paints the
  same pills in the same places. A message without spans — one sent before this release, or by a
  surface that does not measure them — has none to paint and falls back to its chip row under the
  body, which is unchanged. `Turn.promptSpans` is filled from the user message.
- **A bare `@file` attaches source information, not the file body.** The prompt receives the path
  and a line/size count only; select a line range, use **Current selection**, or reference a symbol
  when you want the contents, or let the agent read the file with its tool. Tools that read a path
  directly (`read_file`) are unchanged and still receive the full text.
- **The model reads the prompt body before its references.** `userText` sends the prompt text — the
  notation inline, exactly where it was written — first, then the framed reference blocks; the
  order was the reverse. A file's contents are still an attachment, never spliced into the sentence.

### Changed

- Two **Context search** settings control `@` discovery. `excludeGitignoredFromReferences` (on by
  default) hides `.gitignore`-matched files and folders from the `@` picker and folder overview;
  `excludeComonadFromReferences` (on by default) hides the workspace's `.comonad` and wins over
  `.gitignore`. Explicit `@path`, Current selection and file tools are unchanged.

- The composer's caret follows the editor cursor colour again, and an inline pill is exactly one
  line tall, so the prose, a Chinese character and a pill share one baseline.

- A missing or denied reference turns its pill red and adds one short line to the prompt naming it
  and the reason, without an absolute path; a reference dropped by the context budget keeps its
  pill, struck through, and is not sent at all.
- Editing a prompt restores its pills in place: unchanged picks reuse the stored snapshot and are
  not read again, and only a reference that was added or changed is resolved. A message can
  consist only of references, with no text, and is then titled `Reference prompt`.
- A text paste of 20,000 characters or more still becomes a **Pasted text** chip above the input
  rather than a pill, and its `@` signs stay text.
- The one-time wire reorder changes the first prompt after upgrading, so that request misses the
  provider's prompt cache once; later requests are stable again.
- **Work modes are named after what they let the agent do.** Chat, Read, Edit, Execute and Plan
  replace Chat Only, Read-Only, Semi-Write, Full Access and Plan; the one-line descriptions say
  which shell the mode allows. Mode ids, settings keys and the stored format are unchanged. The old
  `pl` alias is gone: a mode value the build does not know now reads as `ro`, never as a mode that
  can write.

## [0.4.1] — 2026-12-02

quiet

## [0.4.0] — 2026-12-02

cache rate, llm auto review

## [0.3.2] — 2026-11-30

context

## [0.3.1] — 2026-11-29

add model support

## [0.3.0] — 2026-11-28

model adapter

## [0.2.2] — 2026-11-25

- Reference chips under a sent message, and the `@` tokens in its text, are now clickable: a file
  or symbol reference opens in the editor with its line range selected. Folder and PDF chips stay
  read-only.
- A sent message's **Pasted text** chip opens the stored block in a read-only tab.
- Added host tests for single-token reference parsing, line-range clamping and the chip wiring.

## [0.2.1] — 2026-11-25

This release turns the transcript into a readable record and closes the remaining safety gaps.
Highlights are below; the full implementation notes are linked at the end. The user guide lives at
<https://zeroDtree.github.io/comonad-vscode-extension/>.

### Highlights

- **The SillyTavern content layer is removed.** The optional tavern plugin, its settings and
  commands, the pane framework, the character/world-book/persona/preset library, greetings, the
  lore tool and the `fuse.js` dependency are gone. Chat, the six generation types, swipes,
  tokenizers and compaction remain.
- **Compaction is proactive.** Before every model request — not only at a turn's start — the agent
  measures the whole request, calibrates the local estimate against the prompt size the provider
  last reported, and once fewer than `compactionHeadroom` tokens remain (20,000 by default) it
  summarizes the older turns and keeps only `compactionRetainPercent` of the window verbatim (10% by
  default). Summarizing now comes before tool-output trimming; trimming is the hard-limit fallback.
  Both settings are in Settings → Agent, and a successful fold reports its before/after size once.
- **One plan vocabulary.** The Orchestrator's execution DAG is `task_graph`; the Plan work mode is
  `plan`; `write_plan` / `edit_plan` / `read_plan` / `list_plans` are the plan-file tools. The mode
  is now a hard capability ceiling, Build archives the research task graph and starts a fresh one,
  and role `workMode` labels are gone. The tool rename has no alias; a stored `workMode: "pl"` still reads as
  `plan` only so an old Plan chat cannot silently become write-capable. The `plan` policy preset and
  the `/plan` command are removed; the Plan work mode and the plan-file tools are unchanged — select
  Plan mode and ask for the plan. The five policy layers stay independently configurable, and a
  custom `.comonad/commands/plan.md` now runs as an ordinary custom command.
- **Plans are editable in place.** `edit_plan` patches an existing plan file with a batch of
  exact-text replacements. Each anchor must occur exactly once; edits apply in order and
  all-or-nothing, so a missing or ambiguous anchor leaves the file unchanged. The plan card shows
  **Plan updated** with the same **Preview** and **Build plan** actions.
- **The root turn is an Orchestrator.** It records a persistent task graph with `task_graph`, runs
  ready nodes with `delegate`, and reads `task_status`; a shared `message` mailbox lets parallel
  children coordinate through one JSONL file. The old `agent` tool and the four generic built-ins
  (`explore`/`plan`/`review`/`implement`) are replaced by fourteen leaf roles: `general-purpose`,
  `researcher`, `math-researcher`, `explorer`, `planner`, `coder`, `tester`, `reviewer`, `debugger`,
  `security-auditor`, `data-analyst`, `scientist`, `technical-writer` and `architect`. There is no
  compatibility alias.
- **Acceptance is independent.** A write task must have a `review` or `command` criterion; the runtime
  derives a pinned built-in reviewer/tester after the worker batch and recomputes acceptance from the
  structured JSON envelope. The model cannot mark a task accepted. Read and write tasks run in
  parallel; tracked writes are serialised per absolute path, and each child gets its own test scratch
  subtree.

- **Verification survives a formatting slip.** The worker/verifier envelope is read tolerantly:
  malformed evidence is dropped and over-long lists are trimmed with warnings instead of discarding
  the report. A report that still fails the contract gets one repair round in the same child session,
  command evidence is harvested from the transcript's real exit codes, and a verifier that remains
  invalid is `verification_unavailable` — linked to its session, not reported as failed work.

- **Compaction sees the whole request.** The context budget now counts assistant reasoning, which
  DeepSeek sends back with every tool request, so a summary actually lands the next prompt under the
  configured window instead of leaving it at 145%. The user prompt is saved before compaction (a
  reload during a summary no longer drops it or binds the stream to the previous turn), the summary
  is a short non-thinking call bounded to four attempts per turn, and the transient “Summarizing…”
  row is replaced by a live footer timer.
- **Native run budgets and resumable pauses.** Every run has four independent hard limits — turns
  (model round trips), tool calls, tokens and wall-clock time. A limit stops the run at a message
  boundary, keeps the partial transcript and pauses the task; `resume` continues the same child
  session with a new segment budget and does not spend an attempt. The main-agent and child-default
  budgets are editable in Settings, and `subagentBudgetMode` (default `inherit`) makes a child copy
  the parent's four limits. The old single-dimensional `maxSteps`/`subagentSteps`/`maxTurns`
  concepts are removed.
- **Verifier and resume hardening.** A verifier's acceptance entries must use the task's exact
  criterion ids; when every reported id differs but the counts agree, the runtime maps them
  positionally and records the mapping, and incomplete coverage is an `invalid_output` rejection
  instead of a silent zero-check rejection. Command rejections now report the tester's observed
  command and exit code. A resume segment can no longer shrink the previous segment's limits
  (smaller values are clamped and reported), a materially changed paused/rejected definition resets
  its resume counter while keeping its attempts, and pause/attempt messages say when a cap is spent.
- **Graphs are plugins.** The graph engine now owns named Mermaid graphs and a node/route registry.
  The source lives in `comonad.graph`; empty uses the shipped `agent` loop.
- **The tool loop is a gate, not a route.** The shipped graph is now `llm → calls → gate →
  {tools, approval, reject}`; `agent.approval` returns to the gate, which re-evaluates the batch
  after the answer. The policy is a pure decision module and the only issuer of a single-use tool
  authorization; the executor refuses a call without one, so a custom graph cannot route around
  the rules. Stored graphs that name the old nodes fall back to the shipped loop.
- **File tools are named for their edits.** `apply_patch` is now `edit_text` and `apply_edits` is
  now `edit_ranges`; `write_file` keeps its name. Agent definitions and rules that name the old
  tools must use the new names — there is no alias.
- **Compaction no longer rewrites the chat.** The canonical transcript is kept in full; a summary
  card and model-context coverage live beside it. Original turns expand from the card, older turns
  page in on demand, and restore points no longer move. `/summarize --rebuild` can rewrite the
  summary from the complete history.
- **References are typed attachments.** `@` references (text, images, PDFs) resolve into the user
  message and persist there as a snapshot instead of a turn-only system block. Text is framed with a
  content-derived nonce; images are image parts. PDFs ship as the optional `comonad-plugin-pdf`
  resolver (page-marked text, `@file.pdf:1-5` ranges, no OCR), and `read_file` can read PDF pages.
  The mechanism stays in core; only format parsers are pluggable. Old sessions that stored `images`
  no longer render those images — there is no compatibility layer.
- **Tool cards** now carry the model's one-line description, the command utilities, an optional
  preview and a copy menu; `comonad.toolCard` starts them collapsed (the default), preview or open.
- **The step budget is optional.** `comonad.maxSteps` — the Agent tab's **Max steps** — now caps
  the turn instead of being ignored; it defaults to 0 (no limit), so a long tool loop never stops
  on a step budget unless one is set.
- **Stop actually stops** the turn, its process tree and its pending approval; background tasks stay
  independent.
- **Decision traces and authorization audit.** Every tool call that reaches the policy pipeline
  writes one immutable node per layer actually traversed and one terminal event (`denied` or
  `dispatch_started`). Nodes link by `parent_id`; the terminal names the head, so `/audit <call_id>`
  (or **Comonad: Show Decision Trace**) reconstructs the exact path after the fact. Each node carries
  a `policy_revision`, and the effective policy snapshot is stored once per revision. Trace writes
  are best effort and never fail a turn. See [Decision trace](docs/guide/audit.md).
- **Subagents have their own effective policy.** A delegation inherits the parent policy and can
  only narrow it: capabilities intersect, network is an AND, sandbox takes the stricter mode, ancestor
  rules accumulate their restrictions, and the child's tool approval is set separately. Its approval
  response is always `never`, so an ask is denied without a card; a write-capable agent needs an
  inherited allow rule or `approval: "universal_accept"` on the delegation. Spawn and Fork share the
  policy, the snapshot is persisted with a policy revision, and a running child is tightened by
  later parent restrictions (but never widened). See [Safety](docs/guide/safety.md#subagents).
- **One runtime policy pipeline.** Capability, network access, user rules, the tool approval policy,
  the approval response policy and the sandbox mode now run in a fixed order. The new
  `comonad.approvalResponse` (`ask`/`never`) decides who answers a confirmation, and
  `comonad.sandboxMode` (`workspace-read`, `read-only`, `workspace-write`, `danger-full-access`)
  replaces `confineRead`/`confineWrite`. A user rule that matches settles the call; the approval
  policy is consulted only when none of `deny`/`ask`/`allow` matched. A dedicated **Policies** tab
  groups the six layers in their decision order; the chat footer, `/permissions`, `/status` and the
  flow diagram show the same six layers.
- **Shell calls** take a model-chosen timeout and keep loopback available when network is off. With
  no OS sandbox, shell commands are refused unless the sandbox mode is `danger-full-access`; the
  read-only and test shells always need an OS sandbox.
- **Model keys belong to the endpoint**, not the profile, and the model menu is read from each
  endpoint.
- **The workspace boundary** is enforced where the panel says it is, with a writable scratch
  directory for confined shells and a narrow exemption for cleaning up the agent's own files.
- **Subagents can implement and test.** A new `run_shell_test` keeps the workspace read-only and
  writes only a private scratch tree. Subagent capabilities are granted per agent in
  **Settings → Subagents** (`comonad.subagents`), intersected with the parent mode and the agent
  definition's `tools`. Full shell and plan writes are never granted; every file write a subagent
  makes is journaled under the parent chat and appears in its diff.
- **Subagent conversations are watchable.** Each `agent` call creates a hidden child session; its
  card gains **Open session** as soon as the child exists. The read-only overlay shows the
  subagent's prompt, steps and tool results and follows the run live, without touching the parent
  chat's stream or scroll. Removing the parent removes its children.
- **Review is its own tab.** `Comonad: Review Changes` — the chat's Review button and `Cmd+Alt+D` —
  opens a multi-file diff with the pending listing, three lines of context, and Keep/Undo on every
  block. It replaces the old QuickPick; the accepted baseline, the chat's pending list and the
  File Review tab all still read the same journal.
- **A file review tab draws deletions whole — and is a real file tab.** Clicking a pending file (or
  `Comonad: Review Changed File`) opens it as a custom text editor: removed lines are real, wrapping
  rows — text VS Code's decoration API cannot draw — with Undo/Keep under every block.
  It is backed by the real `TextDocument`, so typing, undo/redo, `Cmd/Ctrl+S`, the dirty dot, the
  close prompt and encoding/EOL handling are VS Code's own; **Open in Editor** opens the same
  document in the standard editor as another tab in the same group. Saving behaves like any editor:
  a save that diverges from the agent's last write reads as *changed outside*; block actions stay
  available against that diff, and a whole-file Undo still asks before restoring. Same journal,
  same block keys, same refusals as the other surfaces.
- **Remote SSH, WSL and Dev Containers** are first-class; credentials stay client-side and model calls
  originate on the remote host.
- **Images, `@` references and in-place prompt editing** make the chat a working surface, not just a
  log. Typing `/` at the start of a prompt opens the same picker for every registered command and
  every `.comonad/commands/*.md`, with descriptions and argument hints, filtered as you type; Enter
  on an exact name runs it and Tab completes it.
- **The SillyTavern content layer** is complete enough to move cards, books, personas and presets
  between the two tools, and it ships as an optional plugin.
- **Every feature is a plugin** — including the tool tree and the journal — and a plugin can be
  installed, disabled or uninstalled from the settings panel.
- **Markdown math and syntax highlighting** ship as optional or generated assets, not core weight.
- **`ask_user` is inline in the chat.** The Comonad panel renders the model's question as a card in
  the transcript — options as buttons (single-select) or checkboxes (multi-select), plus an
  always-visible free-text field under them so an answer can be typed instead of chosen, or
  submitted together with the checked options — and the answer resumes the tool without a native
  popup. The `@comonad` participant and
  turns with no panel surface keep VS Code's quick pick/input box. A panel-surface question with no
  attached panel stays pending, blocks the turn, and is replayed when the panel reopens; an optional
  `questionNotification` (default on) shows an **Open Chat** notification.

- **The status line scales its numbers and shows prompt-cache reuse.** Session totals print as
  K/M/G, and a provider that reports prompt-cache statistics adds a cumulative `cache 8M (51%)`
  segment — the hits and their share of all input. Providers that report none are left off the
  line rather than shown as `0 (0%)`. The context share is not clamped, so a request over the
  configured window reads `117%` rather than a misleading `100%`.

### Detailed notes

The full, implementation-level notes for this release are kept at
[docs/internal/release-notes.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/docs/internal/release-notes.md).

## [0.2.0] — Cordis rewrite

- The extension is now a [Cordis](https://github.com/cordiverse/cordis) application: one plugin
  tree in `src/app.ts`, kernel/tools/adapters/UI all mounted as plugins and services on a shared
  Context; `deactivate()` disposes the root fiber and every registration unwinds.
- Kernel restructured into services (`agent`, `tools`, `llm`, `sessions`, `checkpoints`, `mcp`,
  `hooks`, `catalog`, `commands`, `approval`, `tasks`, `usage`, `audit`, `log`, `settings`) with a
  fakeable `Host` contract; `src/lib/` holds the pure domain code.
- Surfaces now communicate through typed events (`agent/token`, `agent/tool-result`,
  `sessions/changed`, …) instead of callback plumbing; approvals use a Cordis waterfall where each
  surface answers for its own turns and the command palette provides the modal fallback.
- Tool registration, MCP server trees and UI disposables are plugin effects: disposing a plugin
  removes exactly what it registered (verified by tests).
- Model adapters are pluggable: the OpenAI-compatible adapter registers into `ctx.llm` via
  `ctx.llm.use()`.
- Build: `tsc` now checks with bundler resolution (cordis is ESM-only); esbuild bundles both the
  extension and the test suite. The fast suite (24 tests) runs a headless Cordis kernel including a
  scripted agent turn; host tests activate the real extension in VS Code.

## [0.1.0]

- Initial release
