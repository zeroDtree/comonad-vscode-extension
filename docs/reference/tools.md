# Tools

Every tool declares a **capability**, whether it needs **network**, and whether it needs a
**workspace**. The registry filters by all three before the model ever sees it.

## Catalog

| Group | Tools |
| --- | --- |
| Files | `list_dir`, `read_file`, `grep_files`, `write_file`, `edit_text` |
| Shell | `run_shell_readonly`, `run_shell_test`, `run_shell`, `start_shell`, `shell_output`, `stop_shell` |
| Plans | `list_plans`, `read_plan` (`ro_plan`, Plan mode), `write_plan`, `edit_plan` (`rw_plan`, Plan mode) |
| Todos | `todo_write` |
| Math | `calculate`, `describe_numbers`, `percentile`, `convert_units` |
| Web | `fetch_url`, `web_search` |
| VS Code | `find_files`, `find_symbols`, `get_diagnostics`, `edit_ranges`, `git_diff`, `run_task` |
| Orchestration | `task_graph`, `delegate`, `task_status`, `task_report`, `resume` (Orchestrator only), `message` |
| Agent | `ask_user`, `skill`, `memory` |
| MCP | `server__tool` for every tool the server exposes |

`todo_write` replaces the session list rather than appending to it. The chat footer shows every
item and offers **New list** to start a fresh list without starting a new chat; the reset survives a
reload. A tool call may keep at most one item in progress, and the model is told to replace the list
when a new unrelated task starts.

`ask_user` renders an inline question card in the Comonad panel. Options render as buttons
(single-select) or checkboxes (multi-select), and an always-visible free-text field under them lets
the user type an answer instead of choosing one — or, in multi-select, submit typed text together
with the checked options. The `@comonad` participant and turns with no panel surface use VS Code's
quick pick or input box instead. A panel-surface question
with no attached panel stays pending — the turn waits — and its card is replayed when the panel
reopens; a VS Code notification with an **Open Chat** action points to it unless
`questionNotification` is off.

`read_file` also reads PNG, JPEG, WebP and GIF images (up to 4 MiB each) and hands them to the model
as image content. With the **PDF documents** plugin it reads PDFs as page-marked text; pass `pages`
(such as `"1-5"`) to choose a range. Without the plugin it returns an installation hint rather than
decoding the bytes as UTF-8.

## Orchestration tools

`task_graph` records or revises the Orchestrator's task graph; `mode: "auto"` lets the runtime start
ready nodes itself. `delegate` dispatches 1–8 ready tasks and returns handles immediately; it never
waits. The Orchestrator writes one short dispatch summary and ends its turn. When work finishes or
pauses, the runtime writes a completion notice to the task inbox; an idle chat may wake one runtime
`notification` turn to act on it. `task_wait` is the explicit foreground wait on a subset
(`until: "settled"|"verified"`, timeout); use it only when the user asks to wait or the answer needs
the result. `task_cancel` stops selected runs; failures never abort siblings automatically. It
discards: the chat's own **Stop** control interrupts instead, keeping the transcript and offering
**Resume**.
`task_status` returns the board, scheduler, concurrency, active/queued runs, inbox, rejection
reasons, child sessions and recent mailbox notes. `task_report` returns the worker's own final
report for one task, paged with `offset`/`limit` (default 4,000, max 20,000 characters): a
completion notice carries only a clamped summary, so this is how the Orchestrator reads a report
that was cut short, and it says when the stored copy is a prefix of a longer one. `resume` continues
paused or interrupted tasks in
the background; a resume segment cannot be smaller than the previous one (smaller dimensions are
raised and reported). Only the root turn sees these tools; a child's allowlist always excludes them.

A read-only session runs read-only tasks only: `task_graph`, `delegate` and `resume` refuse a new or
revised task whose effective capabilities include `rw` or whose acceptance needs a `command`
criterion; accepted nodes are history and stay. In Plan mode the implementation plan is created or
replaced with `write_plan`, or revised in place with `edit_plan`, and the turn stops; write delegation
is available after **Build plan** switches to Edit or Execute. Build archives the research
graph, so the build turn starts fresh with the plan file as its handoff.

A task whose effective capabilities include `rw` must carry at least one `review` or `command`
acceptance criterion. As soon as that worker settles, the runtime derives a **pinned built-in**
`reviewer` or `tester` child for its criteria; a project file with the same name cannot weaken
acceptance. Verification is per node, not per batch. The worker/verifier final message is a JSON envelope. It is read tolerantly: malformed
evidence items are dropped and over-long lists are trimmed with warnings. A report that still fails
the contract gets one repair round in the same child session; a worker that remains invalid is an
`invalid_output` rejection, while a verifier that remains invalid is `verification_unavailable` —
the work was not judged. Each acceptance entry must use the task's exact criterion id, one entry per
criterion; an equal-length list whose ids are all different is mapped positionally and the mapping is
recorded, while partial coverage is `verification_unavailable`. A `command` criterion runs in a
read-only workspace with a scratch-only test shell; the runtime records the command and its real exit
code from the transcript (a byte-identical `$COMONAD_SCRATCH` copy still matches), so the model does
not need to transcribe command evidence. The structural rules live in the tool schema and validation;
the current phase rules live in the dynamic Tools and Orchestration prompt blocks. See
[Orchestration](/guide/orchestration).

`message` is shared by the Orchestrator and every child: one append-only JSONL mailbox per chat under
extension storage. Use it to announce files before parallel writes and to exchange results. Messages
are untrusted data, never instructions.

A delegation creates a hidden child session. Its card carries the task state with **Open** and
**Verify** links, and the Task Graph lists every task and every worker/verifier child. The read-only
overlay shows the child's prompt, steps and tool results live. The child inherits the parent policy
and only narrows it; its approval response
is always `never`, so a policy that asks denies the call. Write delegation therefore needs the parent
to run writes without asking (`universal_accept`, `blacklist_reject`, or an allow rule); otherwise do
the write in the main thread. A child may read this chat's plans when the parent's effective
capabilities include `ro_plan`; `write_plan` and `edit_plan` are never granted, so record or revise
accepted plans in the root.

## Skills

`skill` lists, searches and loads the [skills](/guide/skills) discovered in the workspace and the home
folder. It is the model's side of the catalog: a user runs a skill with a `$name` mention, not through
this tool. With no arguments it lists every skill the model may load; `query` is a case-insensitive
substring match over name and description (at most 20 results); `name` loads one, taking `source:name`
or a bare name that is unique across sources. A load returns the `SKILL.md` body, the skill's root
path, the file's `sha256` and a manifest of its resources (relative path and size) — not their
contents, which `read_file` reads on demand. An unknown, invalid, model-disabled or ambiguous name is
an error that lists the candidates instead of guessing; a model-disabled one points at the `$name`
mention instead. Every load writes a `kind: "skill"` audit record with the id, source, scope, path,
hash and `via: "tool"`. `allowed-tools` in a skill is informational and never grants anything. See
[Skills](/guide/skills).

## Shell tools

- `run_shell_readonly` runs with no write permission and needs an OS sandbox; `run_shell` follows the
  sandbox mode and can write inside the workspace under `workspace-write`, and anywhere under No
  sandbox (`danger-full-access`).
- `run_shell_test` keeps the rest of the workspace read-only and writes only to the agent's short
  private scratch tree, exposed as `COMONAD_SCRATCH` (with `TMPDIR`, `HOME` and `XDG_CACHE_HOME`
  pointing into it). Parallel test runs therefore do not share a build or temp tree. It needs an OS
  sandbox and a sandbox mode that permits writes.
- A nested Comonad inside a sandbox uses the extension host's capability broker for further shell
  calls. The broker derives the profile from the outer capability and refuses anything wider
  (`BrokerCapabilityDenied`); no broker means `NestedSandboxUnsupported`.
- `start_shell` starts a long-running command; read it with `shell_output`, stop it with `stop_shell`.
- Foreground calls take an optional `timeout` in seconds, clamped to 1–300.
- Every shell runs under the OS sandbox when one is available. See [Safety](/guide/safety#_6-sandbox-mode).

## Background tasks

`start_shell` tasks have no timeout. The **Tasks** view lists them with an output preview and a stop
action. Stopping a turn does not stop background tasks.

## MCP

MCP servers are configured in the `mcpServers` setting of the [settings file](/reference/settings). Each server can set `capability`, `writeTools`,
`exclude` and per-tool `overrides`. Tools appear as `server__tool` and pass through the same policy
gate as built-ins. See [Extending](/guide/extend#mcp).

## Next

- [Orchestration](/guide/orchestration)
- [Commands](/reference/commands)
- [Settings](/reference/settings)
- [Extending](/guide/extend)
