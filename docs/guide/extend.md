# Extending

Everything in Comonad is a plugin on one [Cordis](https://github.com/cordiverse/cordis) context:
the kernel, tools, model adapters and panels. A plugin is a row in `cordis.yml`,
and anything it registers is an effect that disappears when the row is turned off.

```mermaid
flowchart TB
  Host["host · log · settings<br/>built in"] --> Tree["Cordis tree"]
  Tree --> Agent["agent"]
  Tree --> Tools["tools"]
  Tree --> LLM["llm"]
  Tree --> UI["chat · settings · views"]
  Tree --> Checkpoints["checkpoints"]
  Tree --> Plugins["your plugins"]
```

## Rows

Project rows live in `.comonad/cordis.yml`; user rows in `~/.comonad/cordis.yml`.

```yaml
# .comonad/cordis.yml
- { id: comonad-plugin-math, name: ./plugins/comonad-plugin-math/dist/index.js }
- { id: mine, name: ./mine.js, config: { greeting: hello } }
- { id: scratch, name: ./scratch.js, disabled: true }
```

A `name` that is a path is read as a file: `./x` and `../x` relative to the `cordis.yml` that names
it, `~/x` from your home folder, `/abs/x` as it is. Any other name is a package.

## Write a plugin

```js
// mine.js — a policy and a tool, both effects of the plugin
export const name = 'mine'
export const inject = ['tools'] // declared, never inferred

export function apply(ctx, config) {
  ctx.on('tools/pre-execute', (exec, next) =>
    exec.name === 'run_shell' && /rm -rf/.test(String(exec.arguments?.command ?? ''))
      ? { kind: 'deny', reason: 'not that command' }
      : next(),
  )

  ctx.tools.register({
    name: 'hello',
    description: 'Say hello.',
    capability: 'ro',
    needsNetwork: false,
    needsWorkspace: false,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async () => config.greeting,
  })
}
```

- **Reading a service requires `inject`.** A row that injects something not loaded stays *pending* —
  that is how "this feature is off" is spelled. The host's own `ctx.plugins` is the exception; read it
  with `ctx.get('plugins')`.
- **Everything a plugin registers goes away with it.** Tools, commands, watchers and panels are
  disposed with the row.
- **A config is the plugin's own schema.** Export `Config` (a schemastery schema) and the row's
  config is validated before `apply`.
- **A broken row is reported, not fatal.** The rest of the tree loads anyway.

## Reference resolvers

A plugin can teach `@` a new file type without touching the composer, the message model or the wire:

```js
export const inject = ['references']

export function apply(ctx) {
  ctx.effect(() => ctx.references.register({
    id: 'my-format',
    priority: 10,
    mimes: ['application/x-my-format'],
    extensions: ['.myf'],
    claim: ({ head }) => head[0] === 0x25 && head[1] === 0x4d && head[2] === 0x59 && head[3] === 0x46, // "%MYF"
    resolve: async (input) => {
      const bytes = await input.readBytes(input.limits.maxDocumentBytes)
      return [{ kind: 'text', form: 'file', source: { path: input.displayPath }, text: parse(bytes) }]
    },
  }))
}
```

`ctx.references` owns path guards, sandbox read scope, deduplication, budgets and the stamp that puts a
part on the user message. A resolver only recognizes a format and returns typed parts; a part that
claims a file and then fails becomes an error note, not a UTF-8 fallback. `comonad-plugin-pdf` is the
worked example for a document resolver.

## Install and manage

**Settings → Plugins → Install…** offers the plugins that ship with Comonad by name, or a folder of
your own. An install copies the folder to `~/.comonad/plugins/<id>` and writes a row into your
`cordis.yml`. **Uninstall** removes the row and the installed folder after confirmation.

The panel lists every row in load order, where it came from, what it resolved to, and its state
(`loaded`, `off`, or `not loaded` with the reason). A built-in row shows `built-in`; any other row
shows a **Path** button, and hovering it reads the resolved file. **Disable** / **Enable** writes the
change into the workspace list when trusted, otherwise the user list, and reapplies only that row.

Pick a plugin name on **Settings → Plugins** for its dependency tree: what it needs, who provides
it, and what goes down with it when turned off.
**Settings → Prompts → Messages** shows the assembled message sequence for the active chat as a
color-coded list; pick a message to read it in full.

## DeepSeek Harness plugins

The `harness` row redirects `@deepseek-ai/*` imports, so a plugin written for
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) loads as it is:

```json
{ "id": "permission-gate", "name": "./permission-gate.mjs" }
```

```ts
import type { Context } from '@deepseek-ai/cordis'

export const name = 'permission-gate'
export const inject = ['tools']

export function apply(ctx: Context) {
  ctx.on('tools/pre-execute', (exec, next) => {
    if (String(exec.arguments?.command ?? '').includes('rm -rf')) {
      return { kind: 'deny', reason: 'Denied by policy.' }
    }
    return next()
  })
}
```

Comonad implements the tool and policy half of the harness: `ctx.tools.register()` accepts both spec
shapes, `@deepseek-ai/cordis` is the same context class, and the four waterfalls — `tools/pre-execute`,
`tools/execute`, `tools/post-execute`, `tools/result` — use the harness payloads and decisions. The
harness's agent and session internals are not implemented; a missing name resolves to an empty module
and says so in the log.

## Hooks

Hooks run at lifecycle points: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `Stop`. Handlers can be a command, HTTP, an MCP tool or a prompt. A handler can
return a permission decision (`deny` / `ask` / `allow`), additional context, or updated input.

```json
{
  "PreToolUse": [
    {
      "matcher": "run_shell",
      "hooks": [
        {
          "type": "command",
          "if": "run_shell(rm:*)",
          "command": "echo '{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"no rm\"}}'"
        }
      ]
    }
  ]
}
```

Project hooks live in `.comonad/hooks.json`.
User hooks live in the extension's global storage as `hooks.json`.
They load only in trusted workspaces, and exit code 2 blocks.

## Other extension points

| Mechanism | Location | Notes |
| --- | --- | --- |
| Instructions | `COMONAD.md`, `AGENTS.md`, `.comonad/instructions.md` | Hierarchical; trusted workspaces only |
| Rules | `.comonad/rules/*.md` | Loaded into the system prompt |
| Skills | `<name>/SKILL.md` in the project or user skill folder of `comonad`, `claude`, `codex` or `copilot` | Metadata in the prompt; the body arrives with a `$name` mention or on demand through the `skill` tool, resources on demand. See [Skills](/guide/skills) |
| Subagents | `.comonad/agents/*.md` + `subagents` (settings) | Frontmatter selects the tools; settings grant the writes |
| Commands | `.comonad/commands/*.md` | Custom slash commands |
| MCP | `mcpServers` (settings) | stdio or streamable HTTP; per-server capability and overrides |
| Memory | Agent-owned `MEMORY.md` | Loaded into the prompt, edited with the `memory` tool |

### Subagent roles

The fourteen built-in roles live in code. A custom role is a Markdown file under `.comonad/agents/`
or `~/.comonad/agents/`:

```markdown
---
name: writer
description: Write a focused technical note.
mode: sw
network: false
capabilities: [ro, rw, shell_ro, shell_test]
files: true
test: true
tools: [read_file, grep_files, write_file, edit_text, run_shell_test, message]
maxTurns: 20
maxTools: 60
maxTokens: 0
maxMilliseconds: 0
---
Write the note. Use the file tools for every project write; run_shell_test writes only the scratch
directory.
```

The role id is a lowercase slug (`name` or the file name). `mode` (or `workMode`) is an input that
caps the role's capabilities; it is not stored or displayed as a runtime mode. `capabilities` is the
role's effective set and must stay inside the subagent hard cap (`ro`, `ro_plan`, `shell_ro`, `rw`,
`shell_test`). `network: true` only requests network; the parent switch still has to be on. `risk` is
derived from the effective capabilities and cannot be set in the file. A custom role appears in the
Orchestration block and can be named by a task's `role`.

The frontmatter **selects** tools. Writes also need a grant in the `subagents` setting (Settings →
Subagents); `files` enables tracked file tools (`write_file`, `edit_text`, `edit_ranges`) and `test`
enables `run_shell_test`. Read-only tools need no grant. Plan readers (`list_plans`, `read_plan`) use
`ro_plan` and are available only when the parent's effective capabilities include it; plan writes
(`write_plan`, `edit_plan`), `run_shell`/`start_shell` and the orchestrator tools are never granted
to a child. A definition without a `tools` list is read-only. A custom role that reuses a built-in id does not inherit the
built-in default grant. See [Safety](/guide/safety#orchestrator-and-subagents) and
[Orchestration](/guide/orchestration).

A custom role can set flat `maxTurns`, `maxTools`, `maxTokens` and `maxMilliseconds` fields. They
are four independent native limits: turns are model round trips, tools are tool calls, tokens are
input + output, and milliseconds are wall clock. `0` means no limit. Under
`subagentBudgetMode: custom`, each field can tighten `subagentBudget` but never
loosen it; under the default `inherit`, the parent's limits are used and the role fields are
ignored. A task's `budget` can tighten either result. A child paused by a limit keeps its session
and transcript and can be resumed with a new segment budget.
Change these keys in Comonad's **Settings** panel, or in `~/.comonad/settings.json` and
`<workspace>/.comonad/settings.json`.
See [Settings](/reference/settings#orchestrator-and-subagents).

### MCP

MCP servers are configured in **Settings → MCP**, or in the `mcpServers` setting of the [settings file](/reference/settings#mcp):

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
      "capability": "ro"
    }
  }
}
```

Each server can set `capability`, `writeTools`, `exclude` and per-tool `overrides`. Tools appear as
`server__tool` and pass through the same policy gate as built-ins. A server is a child plugin: turning
it off closes the connection and removes its tools.

## Next

- [Reference: tools](/reference/tools) — the built-in catalog
- [Architecture](/development) — the kernel seams and test host
- [Safety](/guide/safety) — how plugin tools are gated
