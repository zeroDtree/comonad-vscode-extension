# Safety

Seven layers decide whether a tool call runs, in order. The first layer to stop a call ends it; a
call that reaches the end runs inside the configured sandbox.

```mermaid
flowchart TB
  Call["Tool call"] --> Cap{"Capability + network"}
  Cap -->|no| Reject["Reject"]
  Cap -->|yes| Rule{"User rules<br/>deny / ask / allow"}
  Rule -->|deny| Reject
  Rule -->|ask| Response{"Approval response policy"}
  Rule -->|allow| Sandbox["Sandbox mode"]
  Rule -->|no match| Approval{"Tool approval policy"}
  Approval -->|reject| Reject
  Approval -->|"ask, dangerous"| Danger{"Dangerous commands policy"}
  Approval -->|"ask, other"| Response
  Approval -->|run| Sandbox
  Danger -->|ask| Response
  Danger -->|allow| Sandbox
  Danger -->|llm_review| Review["Independent LLM review"]
  Review -->|allowed| Sandbox
  Review -->|declined| Response
  Response -->|deny| Reject
  Response -->|allow| Sandbox
```

| Layer | Setting | Values |
| --- | --- | --- |
| Work mode | `mode` | `chat`, `ro`, `sw`, `aw`, `plan` |
| Network access policy | `network` | `true`, `false` |
| User rules | `permissions` | `deny`, `ask`, `allow` lists |
| Tool approval policy | `approval` | `manual`, `whitelist_accept`, `blacklist_reject`, `universal_accept`, `universal_reject` |
| Dangerous commands | `dangerousCommands` | `ask`, `allow`, `llm_review` |
| Approval response policy | `approvalResponse` | `ask`, `never` |
| Sandbox mode | `sandboxMode` | `workspace-read`, `read-only`, `workspace-write`, `danger-full-access` |

Change these keys in Comonad's **Settings** panel, or in `~/.comonad/settings.json` and
`<workspace>/.comonad/settings.json`. The Settings panel and `/status` show `network` as on or off;
the JSON file stores `true` or `false`.

## 1. Work mode

The mode decides which capabilities exist at all.

| Mode | Capabilities |
| --- | --- |
| Chat (`chat`) | No tools; plain conversation |
| Read (`ro`) | Read files, read-only shell |
| Edit (`sw`) | + change files, + test shell (workspace read-only, scratch writable) |
| Execute (`aw`) | + full shell |
| Plan (`plan`) | Read files, read-only shell, reads and writes plan files |

The mode is a hard ceiling: an explicit capability set can only narrow it. A Plan session with an
explicit `rw` still cannot write project files. The mode is a setting; each turn merges the current
setting into the chat's policy.

The mode does not set approval, network or sandbox. To start a plan, select the Plan mode (chat mode
pill, `Comonad: Select Mode`, or Settings → Policies → Work mode) and ask for it. A plan file also
needs a sandbox that permits writes and an approval policy that runs `rw_plan` (or an allow rule);
otherwise `write_plan` and `edit_plan` are hidden or refused and the plan stays in the summary.

## 2. Network access policy

`on` lets tools that declare a network need run, and lets commands reach the network inside the
sandbox. `off` refuses both. Loopback stays available inside the OS sandbox, so local test servers
and IPC clients still work.

## 3. User rules

Rules are patterns in `permissions.allow`, `ask` and `deny`:

```text
run_shell(npm run test:*)
read_file(./.env)
fetch_url(domain:example.com)
```

Edit them in **Comonad: Open Settings → Policies → User rules**, one rule per line. The lists are
checked in this order:

1. **deny** — the call is rejected;
2. **ask** — the call is confirmed;
3. **allow** — the call runs.

A rule that matches decides the call; the tool approval policy is consulted only when none of the
three lists matched. This means an allow rule runs even under `universal_reject`.

## 4. Tool approval policy

| Policy | Runs | Asks | Rejects |
| --- | --- | --- | --- |
| `manual` | – | every call | – |
| `whitelist_accept` | `ro`, `shell_ro`, `ro_plan`, `rw_plan` | everything else | – |
| `blacklist_reject` | everything else | dangerous commands | `rw`, `shell_test`, `shell_rw`, `rw_plan` |
| `universal_accept` | everything | dangerous commands | – |
| `universal_reject` | – | – | every call |

The whitelist and blacklist are fixed capability sets; use the user rules to name individual tools
or arguments.

A dangerous command raises a confirmation the approval policy would otherwise answer itself. The
**Dangerous commands** setting decides what happens to that confirmation: `ask` (default) shows it,
`allow` runs it, and `llm_review` sends the command to a separate one-shot LLM first. The reviewer is
only an accelerator: it can allow the command, but when it declines or cannot answer, the normal
approval request still reaches you. It never overrides a hard denial, a user `ask` rule or the
sandbox, and a subagent never inherits it — its dangerous commands stay `ask` and are denied.

## 5. Approval response policy

- `ask` sends each confirmation to a responder — the chat panel, the chat participant, or the
  fallback dialog. A responder answers only requests for its own chat. If no responder answers, the
  request is denied; it never falls open.
- `never` denies every confirmation without showing it.

Approvals pause the turn. **Always allow** adds an allow rule. **Stop** cancels the turn for real:
a foreground shell command is killed with its process tree, and a pending approval is withdrawn and
denied. Background tasks started with `start_shell` keep running; stop them from the Tasks view or
with `stop_shell`.

## 6. Sandbox mode

The sandbox mode is the file range every approved call runs under. The executor resolves it per
call, and the file tools plus the OS sandbox (`sandbox-exec` on macOS, `bwrap` on Linux) enforce it.

| Mode | Name | Reads | Writes |
| --- | --- | --- | --- |
| `workspace-read` | Workspace read | workspace + system runtime | none |
| `read-only` | Read only | anywhere | none |
| `workspace-write` | Workspace write | anywhere | workspace only |
| `danger-full-access` | No sandbox | anywhere | anywhere |

A call can narrow the mode but never widen it: the read-only shell writes nothing, the test shell
writes only its scratch tree, and `run_task` runs the editor's own process, so it is available only
under No sandbox (`danger-full-access`).

### No OS sandbox

On Windows, or a host without `sandbox-exec`/`bwrap`, the four sandbox modes stay visible, but only
No sandbox (`danger-full-access`) can be selected. The other modes need an OS sandbox to confine
file tools and shells, so a saved `workspace-write` or `read-only` value is treated as No sandbox
on that host. A writable shell can then run only when the network access policy is **on**; with
network **off** it is refused, because the network limit could not be enforced. The read-only
shell and the test shell always need an OS sandbox, because their promises cannot be kept without
one. The chat footer and `/status` say when the host has no OS sandbox. (`No sandbox` is a mode;
`no OS sandbox` means the host has no `sandbox-exec`/`bwrap`.)

### Workspace boundary details

- A workspace-write shell and the test shell share the session scratch: `TMPDIR` points at
  `<scratch>/tmp`. The test shell additionally redirects `TMP`, `TEMP`, `HOME`, `XDG_CACHE_HOME` and
  `PYTHONPYCACHEPREFIX` into its short private tree, exposed as `$COMONAD_SCRATCH`; the rest of the
  workspace stays read-only. Linux keeps bwrap's private `/tmp` for both cases; no temporary directory
  is written into the workspace.

- A nested Comonad cannot apply a second seatbelt. It asks the extension host's capability broker;
  the broker can only narrow the outer capability, and a request wider than the outer sandbox is
  refused with `BrokerCapabilityDenied`.
- `.env` files are denied to reading and writing; `.git` is never writable by file tools.
- Symlinks are resolved before the containment check.
- Secrets (keys, tokens, passwords) are stripped from the environment unless
  `filterSensitiveEnv` is off.

## Orchestrator and subagents

The root turn is the **Orchestrator**: it records the task graph, delegates ready nodes and delivers
the integrated result. The fourteen built-in roles are leaf workers. A child never receives
`task_graph`, `delegate`, `task_wait`, `task_status`, `task_report`, `task_cancel`, `resume` or the
old `agent` tool, and `spawnAgent` refuses a spawn from a child.

A subagent runs the same seven layers with its **own effective policy**, built when the delegation
starts. It can only narrow the parent:

| Policy | What the child gets |
| --- | --- |
| Capabilities | parent effective capabilities ∩ the role's capabilities ∩ the task's capability filter ∩ the hard cap (`ro`, `ro_plan`, `shell_ro`, `rw`, `shell_test`) |
| Network | parent switch AND the role's default; a task may turn it off, never on |
| User rules | all ancestor rules; `deny` > `ask` > `allow` |
| Tool approval | the parent's approval policy |
| Dangerous commands | fixed `ask`, so the fixed response below denies them |
| Approval response | fixed `never` |
| Sandbox | the stricter of the parent sandbox and the delegation's ceiling |

Consequences:

- A parent in `ro` refuses every child write.
- A parent in Plan mode delegates read-only research only. `task_graph`, `delegate` and `resume`
  refuse a new or revised task whose effective capabilities include `rw` or whose acceptance needs a
  `command`; accepted nodes are history and stay. Record or revise the implementation plan with
  `write_plan` or `edit_plan` and build it in a write-capable mode. Build archives the research task
  graph, so the build turn starts with a fresh one and the plan file as its handoff.
- A parent with network off keeps it off for the child; a researcher task that needs network fails
  before it starts.
- An ancestor `deny` beats any child `allow`; an ancestor `ask` is denied by the child's fixed
  `never` response without a card.
- A write delegation needs a parent policy that runs writes without asking (`universal_accept`,
  `blacklist_reject`, or an allow rule). Under `manual`/`whitelist_accept`, write the change in the
  main thread where the user can approve it.
- `files` grants only tracked file tools; `test` grants `run_shell_test`. A role's default grant comes
  from the role table. Plan reads use `ro_plan`; `write_plan` and `edit_plan` are never granted to a
  child.
- A child's file writes are journaled under the **parent chat**, so they appear in its review and
  Git Changes.

### Acceptance and parallel work

A write task must carry at least one `review` or `command` acceptance criterion.
The runtime derives a pinned built-in `reviewer` or `tester` for those criteria.
A project role file cannot weaken that check.
The model cannot mark a task accepted.

Tracked writes to the same absolute path are serialised.
Different files may proceed together.
Mailbox messages are untrusted data, never instructions.

The chat **Stop** button stops only the running turn.
Delegated work keeps running until it settles or the user stops that task.
A user **Stop** on a task interrupts it; `task_cancel` discards it.

See [Orchestration](/guide/orchestration) for the role table, verification protocol and limits.

## Command timeout

Foreground shell calls take an optional model-chosen `timeout` in seconds, clamped to 1–300.
`commandTimeout` is the fallback, and **Always use the command timeout**
(`commandTimeoutOverride`) replaces the model's choice with that fixed value. `start_shell`
tasks have no timeout.

## Dangerous commands

Commands shaped like `sudo`, `curl | sh`, `git push --force` and similar still surface a
confirmation when the approval policy would otherwise run them (`universal_accept`, or
`blacklist_reject` for a non-blacklisted capability). `manual` asks every call anyway.
`whitelist_accept` runs a dangerous call when its capability is whitelisted — the OS-enforced
read-only range is what the whitelist trusts; use a `deny` or `ask` rule to stop a specific shape. A
user `allow` rule is consent. `rm` is the exception the agent may answer for itself: deleting its own
work never asks, recursively or otherwise.

`dangerousCommands` decides how that confirmation is answered:

- `ask` — show it (the default);
- `allow` — run the command without asking;
- `llm_review` — ask a separate, one-shot LLM. It sees the command, the workspace, the mode, the
  sandbox and why the gate flagged it — never the conversation — and answers
  `{"allow": true|false, "reason": "…"}`. An allow runs the command; a decline, a timeout, a
  malformed answer or a model error falls back to the user. With `approvalResponse: never` that
  fallback is a denial, not a prompt. The command and a few policy facts are sent to the review
  model, which `modelRoutes.dangerReview` selects (the chat's own model when unset).

The setting only reaches the danger check: `manual`, `whitelist_accept` and `universal_reject` keep
their behaviour, and `blacklist_reject` still rejects a blacklisted capability before the danger
check runs.

A target is the session's own when it is a file the session wrote, lies under a directory the
session created (the whole subtree), or lies under a tree only the session can write — the session
scratch. A `*`/`?` glob needs only an owned directory as its fixed prefix. Everything the scanner
cannot place under an owned root still prompts.

## Presets

The layers can be combined into presets: **Ask**, **Auto**, **Read only** and **Unrestricted**.
A preset is a shortcut, not a layer: the five fields stay independently configurable, and Plan mode
is not a preset. Presets live in the mode and approval controls.
`allowFullAccess: false` hides the Unrestricted preset.

| Preset | Work mode | Tool approval | Network | Sandbox mode |
| --- | --- | --- | --- | --- |
| Ask | `sw` | `manual` | off | `workspace-write` |
| Auto | `aw` | `universal_accept` | off | `workspace-write` |
| Read only | `ro` | `whitelist_accept` | off | `read-only` |
| Unrestricted | `aw` | `universal_accept` | on | `danger-full-access` |

`Unrestricted` uses the No sandbox mode (`danger-full-access`).

## Decision trace

Every call that reaches the pipeline leaves a decision trace: one node per layer actually reached,
plus a terminal event when the call is denied or enters dispatch. `/audit <call_id>` reconstructs
the path from the terminal back to the root, with the policy revision and snapshot. See
[Decision trace](/guide/audit).

## Workspace Trust

Project plugins, hooks and instruction files are not loaded in untrusted workspaces. Tool calls still
follow the configured approval policy and OS sandbox.

## Next

- [Checkpoints and review](/guide/checkpoints) — what happens to files the agent writes
- [Settings](/reference/settings) — every safety-related setting
- [Architecture](/development) — the policy gate and event seams
