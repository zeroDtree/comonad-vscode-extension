<div align="center">

<img src="/icon.png" width="112" alt="Comonad">

# Comonad

### A coding agent for VS Code. You choose the model. You decide what it can do.

It runs a tool loop against the provider you configure.
No provider is configured out of the box.

</div>

## Is Comonad for you?

Comonad is a VS Code extension.
You add the model provider.
Work mode, tool approval and sandbox mode decide what a turn may do.

It is for you if you bring your own model, want explicit control over tools, or use a remote window and want local-provider keys to stay on your computer.

## Quick start

### 1 · Install

Search for **Comonad Extension Pack** in the Extensions view, or run:

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

#### VSIX

Download `comonad.vsix` and `comonad-local.vsix` from the [latest release](https://github.com/zeroDtree/comonad-vscode-extension/releases/latest), then:

```sh
code --install-extension comonad.vsix
code --install-extension comonad-local.vsix
```

#### From source

Node.js 22 or newer, pnpm, and VS Code 1.137 or newer:

```sh
pnpm install
pnpm build
```

Press `F5` to launch the Extension Development Host.
To build an installable VSIX locally:

```sh
./scripts/reinstall.sh --build-only   # writes comonad-1.1.1.vsix
code --install-extension comonad-1.1.1.vsix
```

### 2 · Add a provider

Open **Settings → Models**.
Add a preset or a custom endpoint, then save the key.
See [Models](/guide/models).

### 3 · Open chat

Run **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`).
Ask a question, or describe a change.
Approvals appear inline: **Allow once**, **Always allow**, or **Deny**.
Review pending files above the composer with **Keep**, **Undo**, or **Review**.

## How it fits together

```mermaid
flowchart LR
  UI["VS Code chat<br/>panel · participant"] --> Agent["Agent<br/>graph + policy"]
  Agent --> Local["Local ModelHost<br/>comonad-local · this computer"]
  Agent --> Remote["Remote ModelHost<br/>comonad · workspace host"]
  Agent --> Tools["Tools<br/>files · shell · web · VS Code"]
  Tools --> Sandbox["OS sandbox<br/>sandbox-exec / bwrap"]
  Agent --> Journal["Change journal<br/>shadow store"]
  Journal --> Review["Keep / Undo / Review"]
```

## What it does

### Models

Add a preset for a major API, or a custom endpoint on OpenAI Chat Completions, Anthropic Messages or Gemini.
See [Models](/guide/models).

### Local and remote hosts

The workspace extension can call providers on the remote host.
**Comonad Local Model Host** keeps local-provider keys and model HTTP on your computer.
See [Remote and containers](/guide/remote).

### Safety

**Work mode**, **Tool approval** and **Sandbox mode** decide which tools exist, whether a call runs, and the read/write range.
Without an OS sandbox, including on Windows, a writable shell is refused unless the documented combination of sandbox mode and network is set.
See [Safety](/guide/safety).

### Checkpoints and review

File-tool writes are journaled per file.
Shell writes are not.
See [Checkpoints and review](/guide/checkpoints).

### Decision trace

`/audit <call_id>` reconstructs the decision path of one tool call.
See [Decision trace](/guide/audit).

### Plugins, skills, orchestration

The kernel, tools, model adapters and UI are Cordis plugins.
Skills load from `SKILL.md` folders.
The Orchestrator records a task graph and delegates ready nodes to leaf roles.
See [Extending](/guide/extend), [Skills](/guide/skills) and [Orchestration](/guide/orchestration).

## Documentation

| Start | What it covers |
| --- | --- |
| [Chat](/guide/chat) | Sessions, composer, transcript, tool cards, `@` references |
| [Models](/guide/models) | Providers, wires, local and remote refs |
| [Safety](/guide/safety) | Modes, approval policies, rules, sandboxing, secrets |
| [Decision trace](/guide/audit) | `/audit <call_id>` and the record behind each tool call |
| [Context](/guide/context) | Window budget, compaction, `/context` |
| [Graphs](/guide/graphs) | The Mermaid turn loop |
| [Orchestration](/guide/orchestration) | Task graph, 14 roles, delegation, acceptance |
| [Checkpoints and review](/guide/checkpoints) | Journal, Keep/Undo, restore points |
| [Skills](/guide/skills) | `SKILL.md` folders, loading stages, `$name` mentions |
| [Extending](/guide/extend) | Plugins, hooks, skills, subagents, MCP |
| [Remote and containers](/guide/remote) | Remote SSH, WSL and Dev Containers |
| [Commands](/reference/commands) | Built-in and custom slash commands |
| [Tools](/reference/tools) | The tool catalog and MCP |
| [Settings](/reference/settings) | The settings you are likely to change |
| [Architecture and development](/development) | Kernel seams, build and tests |

Also available in [中文](/zh/).

## License

Comonad Agent for VS Code is licensed under **AGPL-3.0-only**.
See [LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE).
Third-party components are listed in
[THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md).
