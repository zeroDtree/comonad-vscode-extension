# Settings

Settings live in Comonad's own files, not in VS Code's configuration:

| Scope | Where it lives | What it is |
| --- | --- | --- |
| **User** | `~/.comonad/settings.json` | Defaults for every workspace |
| **Workspace** | `<workspace>/.comonad/settings.json` | This workspace only; provider entries override the same ids |
| **Session** | The active chat record (`sessions/<id>.json`) | This chat only; sparse overrides over User/Workspace |

The Settings panel's scope selector chooses where a save lands, and a newly opened panel starts on
**Workspace** when a folder is open and trusted and on **User** otherwise. Scalar keys are resolved
in the order **User → Workspace → Session**; a Session value only exists when this chat has
explicitly overridden that key. Keys are stored bare (`model`, not `comonad.model`).

**Session scope is for conversation behavior only.** It covers `model`, `reasoningEffort`,
`contextWindow`, `contextForm`, `mode`, `approval`, `dangerousCommands`, `approvalResponse`,
`network`, `sandboxMode`, `workingDirectory`, `commandTimeout`, `commandTimeoutOverride`,
`denyReadPaths`, `planDirectory`, `budget`, `permissions`, `compactionHeadroom` and
`compactionRetainPercent`. Providers, MCP servers, tools, prompts, subagents, plugins and other
machine-level resources remain User/Workspace settings; the Settings panel disables those pages
while Session is selected.

Provider entries are the exception: they are a **per-id overlay**. The effective list is the user
layer first, then the workspace layer; a workspace entry replaces the same id in place, and a new
id appends. `null` disables that provider in the scope that declares it. **There are no built-in
providers**: with two empty layers there is nothing to run until you add one. The Advanced JSON box
edits the selected scope's raw layer, not the effective list; `{}` means no overrides in that layer.

Picks made in the chat composer — **Model**, **Reasoning**, **Context window**, and the **Mode**,
**Tool approval** and **Sandbox** pills, including the plan card's **Build** — are written to the
active chat's **Session** layer by default. A new chat starts from the User/Workspace values, and
a fork carries its source chat's Session values. The Add Provider flow and key/env controls still
write to the scope selected in Settings, because providers are shared resources. Two windows on
different projects therefore keep their own picks. In a multi-root workspace the first folder is
the workspace. Use **Reset chat** in the Session scope to clear every override for the active
chat.

The workspace file is read and written only in a trusted workspace. The Model, display and policy
tabs save each control as it changes, and a running turn keeps the policy it started with, so a
change applies from the next message. Tool declarations are stable for the session: switching Work
mode changes the runtime authorization and mode guidance, not the request's tool definitions or
system prompt, so it starts no new prompt-cache prefix.

This page lists the keys you are likely to change. The Settings panel documents each control; the
JSON files hold the same names.

## Model

| Key | Default | Purpose |
| --- | --- | --- |
| `model` | `auto` | `auto` prefers a key-ready local provider, then a key-ready remote provider; or a scoped ref: `local/<provider>[:<model>]` / `remote/<provider>[:<model>]`. A bare `provider[:model]` means the remote host. With no providers, `auto` is not runnable |
| `providers` | `{}` | Remote-host providers: `{ "deepseek": { "base": "…", "model": "deepseek-flash" } }`. The key names the provider unless `"provider"` says otherwise. A workspace map is a per-id overlay; `null` disables an id in that scope. `keyEnv` (or `null` to clear it), `keySource`, paths, headers, options, retry and the `fallback` chain ride on the entry. `"wire"` pins one of the provider's API families; otherwise the model catalog's family selects it. `"timeouts": { "connectMs", "idleMs", "progressMs" }` overrides the liveness clocks. Keys are endpoint-scoped: a workspace key overrides the user key for the same endpoint; a missing workspace key falls back to the user key. Local providers use their own file below. See [Models](/guide/models) |
| `modelRoutes` | absent | Per-purpose model overrides (`{compaction, softRoute, hook, dangerReview}`, each a scoped ref or `auto`). A `local/...` route runs on the local host; absent uses the chat's own model |
| `reasoningEffort` | `auto` | Thinking effort: `auto`, `none` (Off), or any rung the model's catalogue entry declares (`minimal`…`max`); a pick above the ladder is trimmed to the nearest rung and the composer shows the trim (`Max → High`). Settings → Models and the chat model menu both edit it |
| `contextWindow` | `0` | Override the model's input window; `0` uses the provider. The menu offers the declared window and the fixed sizes below it. Settings → Models and the chat model menu both edit it |

> Changing this value (or a provider's `thinkingDisplay`) mid-conversation invalidates the
> endpoint's prompt cache for the next request. A cache write is the price of a new depth.

### Where a model's facts come from

Window, output cap and thinking rungs are **not** copied into the client by hand when the endpoint
publishes them. Three sources are folded **field by field**, highest first:

1. `providers.<id>.models.<model>` — your own override on the entry.
2. The endpoint's model listing — Anthropic's `/v1/models` returns the window, the output cap, the
   effort rungs and the thinking types; Gemini's returns the two limits.
3. The provider definition's built-in table — a curated fallback, used for what the listing does not
   say (and for endpoints that list nothing).

A field that is absent says nothing: an endpoint that mentions only "thinking is supported" does not
erase the rungs a table spelled out. When the endpoint and the table disagree the endpoint wins, and
the disagreement is written to the `Comonad` output channel rather than silently dropped. A model
nobody described has no facts at all — the composer then shows the documented fallback window and the
thinking rungs this build knows, never a number it invented.

Legacy `profiles` arrays and old per-profile key ids are not read or migrated; provider entries live in `providers` and keys are endpoint-scoped.

Local providers are configured by **Comonad Local** in its own file on your computer:
`~/.comonad-local/settings.json`. They do not appear in the remote settings file. Model refs are
scoped: `local/<provider>[:<model>]` or `remote/<provider>[:<model>]`; a bare provider id is the
remote host.

### Provider presets

Presets appear in **Add provider** and create a provider entry only after you add one.
The full table is in [Models](/guide/models#presets).

## Context compaction

| Key | Default | Purpose |
| --- | --- | --- |
| `compactionHeadroom` | `20000` | Summarize when fewer than this many tokens remain before the window is full; checked before every model request. `0` turns proactive compaction off. Capped at half the window |
| `compactionRetainPercent` | `10` | Percent of the window kept verbatim after a summary; the newest turn is always kept |

## Chat display

| Key | Default | Purpose |
| --- | --- | --- |
| `displayForm` | `rendered` | `rendered`, `token` or `raw` for the whole transcript |
| `contextForm` | `rendered` | What a chat sends back to the model |
| `toolCard` | `collapsed` | Tool card starts as `collapsed`, `preview` or `open` |
| `autoCollapseProcess` | `false` | Hide a settled turn's thinking and tool calls behind a **› Process** anchor above the answer |
| `promptFoldLines` | `10` | Lines a long prompt keeps before it folds; **Show more** opens the rest. 3–40 |
| `chatWindow` | `false` | Open the chat in its own floating window |
| `excludeGitignoredFromReferences` | `true` | Leave files and folders matched by the workspace's `.gitignore` out of the `@` picker and folder overview. An explicit `@path` still resolves |
| `excludeComonadFromReferences` | `true` | Leave the workspace's `.comonad` folder out of the `@` picker and folder overview |
| `grepMaxHits` | `1000` | Default maximum matches returned by `grep_files`; a call may pass `max` to override it. 50–5000 |

## Notifications

| Key | Default | Purpose |
| --- | --- | --- |
| `questionNotification` | `true` | Show a VS Code notification with an **Open Chat** action when a question waits for an answer and the chat panel is closed; the question stays pending either way |

## Policy and workspace

| Key | Default | Purpose |
| --- | --- | --- |
| `mode` | `sw` | Work mode: `chat`, `ro`, `sw`, `aw` or `plan`. The mode is a hard ceiling: the effective capability set can only narrow it |
| `approval` | `manual` | Tool approval policy: `manual`, `whitelist_accept`, `blacklist_reject`, `universal_accept`, `universal_reject` |
| `dangerousCommands` | `ask` | What a dangerous-command confirmation becomes: `ask` shows it, `allow` runs it, `llm_review` asks a separate one-shot LLM and falls back to you when that model declines or cannot answer |
| `approvalResponse` | `ask` | Approval response policy: `ask` sends the request to a surface and fails closed; `never` denies without asking |
| `network` | `false` | Network access policy: network tools and network inside the shell sandbox; loopback stays available |
| `sandboxMode` | `workspace-write` | Sandbox mode: `workspace-read` (Workspace read), `read-only` (Read only), `workspace-write` (Workspace write), `danger-full-access` (No sandbox). Without an OS sandbox, only No sandbox is effective |
| `denyReadPaths` | `.env`, `**/.env` | Paths the file tools and sandbox refuse to read |
| `scratchCleanup` | `on-open` | Sweep stale session scratch trees at startup (`on-open`) or only from `/clean` / the Settings button (`manual`) |
| `scratchRetainDays` | `7` | Days a scratch tree may sit unused before a sweep removes it; `0` removes every stale tree |
| `workingDirectory` | workspace root | Working directory for file and shell tools |
| `planDirectory` | `.comonad/plans` | Workspace-relative folder for plan files |
| `allowFullAccess` | `true` | Offer the Unrestricted preset |
| `commandTimeout` | `60` | Fallback shell timeout in seconds |
| `commandTimeoutOverride` | `false` | Always use that value and ignore the model's timeout |
| `budget` | `{turns:0, tools:0, tokens:0, milliseconds:0}` | Four independent hard budgets for the main agent; `0` means no limit |
| `budgetUsd` | `0` | Session cost alert in US dollars; `0` means no alert |
| `subagentBudget` | `{turns:24, tools:100, tokens:0, milliseconds:0}` | Child budget under `subagentBudgetMode: custom`; a role or task can only tighten each dimension |
| `subagentBudgetMode` | `inherit` | `inherit` copies the main agent's four limits; `custom` spends `subagentBudget` |
| `subagentConcurrency` | `4` | Global cap on active worker/verifier children across all chats; 1..32 |
| `orchestrationMode` | `model` | `model`: the Orchestrator delegates each batch; `auto`: the runtime starts ready nodes itself |
| `backgroundNotifications` | `true` | Wake the main agent with a runtime task update when background work settles or pauses; off keeps updates in the inbox for the next user turn |
| `filterSensitiveEnv` | `true` | Strip keys, tokens and passwords from command environments |
| `permissions` | `{allow:[], ask:[], deny:[]}` | User rules; see [Safety](/guide/safety#_3-user-rules) |
| `subagents` | `{}` | Per-role subagent grants: `files` (tracked file tools) and `test` (`run_shell_test`). Defaults come from the role table: `coder`, `tester`, `data-analyst` and `scientist` get both; `technical-writer` gets files; `math-researcher` gets test; every other built-in is read-only. |

## Graph

| Key | Default | Purpose |
| --- | --- | --- |
| `graph` | shipped `agent` loop | Mermaid source for the Graph plugin's named graphs; empty uses the shipped graph. Set it in the User or Workspace settings file. |

Only the default graph runs a turn; named graphs remain available to plugins through
`ctx.graphs.get(id)`. See [Graphs](/guide/graphs).

## Orchestrator and subagents

`subagents` overrides the default grant of a role:

```json
{
  "subagents": {
    "coder": { "files": true, "test": true },
    "tester": { "files": true, "test": true },
    "technical-writer": { "files": true },
    "my-writer": { "files": true }
  }
}
```

Read-only tools are always available.
`files` and `test` are the only grants.
Policy inheritance, budgets and notification turns are documented in
[Safety](/guide/safety#orchestrator-and-subagents) and [Orchestration](/guide/orchestration).
The keys themselves are in the policy table above.

## MCP

| Key | Default | Purpose |
| --- | --- | --- |
| `mcpServers` | `{}` | Map of server id to `{ command, args, env }` or `{ url, headers }`. Optional fields: `enabled`, `capability`, `writeTools`, `exclude`, `overrides`, `timeoutMs`. See [Extending](/guide/extend#mcp) |

## Skills

| Key | Default | Purpose |
| --- | --- | --- |
| `skills` | `true` | Put the skill metadata index in the system prompt. It gates the index only: `$name` mentions and the `skill` tool keep working with it off. To remove those too, turn off the `tools-skill` or `catalog` row in `cordis.yml` |
| `instructions` | `true` | Load project instructions (`COMONAD.md`, `AGENTS.md`, `.comonad/instructions.md`) into the prompt |
| `memory` | `true` | Load agent-owned `MEMORY.md` into the prompt |

The four skill roots are fixed; there is no per-source toggle. See [Skills](/guide/skills).

## Checkpoints

| Key | Default | Purpose |
| --- | --- | --- |
| `checkpoints` | `true` | Journal every file the agent writes |

The `checkpoints` setting journals file-tool writes.
Turning off the `checkpoints` plugin row removes the service and the review commands with it.
See [Checkpoints](/guide/checkpoints).

## Review

| Key | Default | Purpose |
| --- | --- | --- |
| `excludeComonadFromReview` | `true` | Leave files under the workspace's `.comonad` folder out of the pending list, the Review tab and Keep All / Undo All. They stay pending in the journal and come back when this is off; `Comonad: Review Changed File` still opens one explicitly. A custom `planDirectory` outside `.comonad` is not hidden |

## Tokenizers

| Key | Default | Purpose |
| --- | --- | --- |
| `tokenizerDir` | empty | A local tokenizer folder (`src/tokenizers` layout) for the tokenizer files it ships; downloaded and cached tokenizers are used otherwise |

Tokenizers make token counts exact for the context budget, compaction and `/context`. Models with a
published tokenizer are downloaded on first use; OpenAI-family models use `tiktoken`'s encodings.

## Next

- [Commands](/reference/commands)
- [Tools](/reference/tools)
- [Development](/development)
