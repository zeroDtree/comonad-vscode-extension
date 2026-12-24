# Tools

Every tool declares a **capability**, whether it needs **network**, and whether it needs a
**workspace**. The registry filters by all three before the model ever sees it. Switch a tool off
or change its order in **Settings → Tools**.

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
| Orchestration | `task_graph`, `delegate`, `task_wait`, `task_status`, `task_report`, `task_cancel`, `resume` (Orchestrator only), `message` |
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
decoding the bytes as UTF-8. `startLine` and `lines` read a window of a text file without loading
the rest of it.

`grep_files` skips directories named in the workspace ignore set (`node_modules`, `.git`, build
output) and paths matched by `.gitignore`. Binary files and files larger than 1 MB are skipped and
named at the end of the result. The default hit cap is `grepMaxHits` (1000); pass `max` to change
it for one search. A truncated result ends with `[...truncated at N hits]`.

## Orchestration tools

Only the root turn sees `task_graph`, `delegate`, `task_wait`, `task_status`, `task_report`,
`task_cancel` and `resume`.
A child's allowlist always excludes them.
`message` is shared by the Orchestrator and every child.

`delegate` and `resume` dispatch background work and return immediately.
`task_wait` is the explicit foreground wait.
`task_cancel` discards selected runs.
The chat **Stop** control interrupts instead, keeping the transcript and offering **Resume**.

The protocol, acceptance rules and Plan-mode limits live in [Orchestration](/guide/orchestration).
A child inherits the parent policy and only narrows it; see
[Safety](/guide/safety#orchestrator-and-subagents).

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

MCP servers are configured in the `mcpServers` setting of the [settings file](/reference/settings#mcp).
Each server can set `capability`, `writeTools`, `exclude` and per-tool `overrides`.
Tools appear as `server__tool` and pass through the same policy gate as built-ins.
See [Extending](/guide/extend#mcp).

## Next

- [Orchestration](/guide/orchestration)
- [Commands](/reference/commands)
- [Settings](/reference/settings)
- [Extending](/guide/extend)
