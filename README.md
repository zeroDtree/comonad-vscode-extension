<div align="center">

<a href="https://github.com/zeroDtree/comonad-vscode-extension"><img src="https://raw.githubusercontent.com/zeroDtree/comonad-vscode-extension/main/packages/comonad/resources/icon.png" width="112" alt="Comonad"></a>

# Comonad

### A coding agent for VS Code. You choose the model. You decide what it can do.

It runs a tool loop against the provider you configure.
No provider is configured out of the box.

[![Marketplace version](https://img.shields.io/visual-studio-marketplace/v/zeroDtree.comonad-extension-pack?label=marketplace)](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack)
[![CI](https://github.com/zeroDtree/comonad-vscode-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/zeroDtree/comonad-vscode-extension/actions/workflows/ci.yml)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.137-007ACC)](https://code.visualstudio.com/)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE)

**[Docs](https://blog.zerodtree.com/comonad-vscode-extension/)** &nbsp;·&nbsp; **[Marketplace](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad-extension-pack)** &nbsp;·&nbsp; **English** · [中文](https://blog.zerodtree.com/comonad-vscode-extension/zh/)

</div>

You add the model provider.
Work mode, tool approval and sandbox mode decide what a turn may do.
Bring your own model, keep explicit control over tools, or use a remote window and keep local-provider keys on your computer.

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
See [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html).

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

| Feature | What you get |
| --- | --- |
| [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html) | A preset for a major API, or a custom endpoint on OpenAI Chat Completions, Anthropic Messages or Gemini |
| [Local and remote hosts](https://blog.zerodtree.com/comonad-vscode-extension/guide/remote.html) | Remote providers run on the workspace host; **Comonad Local Model Host** keeps local-provider keys and model HTTP on your computer |
| [Safety](https://blog.zerodtree.com/comonad-vscode-extension/guide/safety.html) | **Work mode**, **tool approval** and **sandbox mode** decide which tools exist, whether a call runs, and the read/write range |
| [Checkpoints and review](https://blog.zerodtree.com/comonad-vscode-extension/guide/checkpoints.html) | File-tool writes are journaled per file and reviewed with **Keep**, **Undo** or **Review**; shell writes are not journaled |
| [Decision trace](https://blog.zerodtree.com/comonad-vscode-extension/guide/audit.html) | `/audit <call_id>` reconstructs the decision path of one tool call |
| [Extending](https://blog.zerodtree.com/comonad-vscode-extension/guide/extend.html) | Cordis plugins, `SKILL.md` skills, orchestration and MCP |

## Documentation

The full guide is at **<https://blog.zerodtree.com/comonad-vscode-extension/>**.
The source lives in [`docs/`](https://github.com/zeroDtree/comonad-vscode-extension/tree/main/docs).

| Start | What it covers |
| --- | --- |
| [Chat](https://blog.zerodtree.com/comonad-vscode-extension/guide/chat.html) | Sessions, composer, transcript, tool cards, `@` references |
| [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html) | Providers, wires, local and remote refs |
| [Safety](https://blog.zerodtree.com/comonad-vscode-extension/guide/safety.html) | Modes, approval policies, rules, sandboxing, secrets |
| [Decision trace](https://blog.zerodtree.com/comonad-vscode-extension/guide/audit.html) | `/audit <call_id>` and the record behind each tool call |
| [Context](https://blog.zerodtree.com/comonad-vscode-extension/guide/context.html) | Window budget and proactive compaction |
| [Graphs](https://blog.zerodtree.com/comonad-vscode-extension/guide/graphs.html) | The Mermaid turn loop |
| [Orchestration](https://blog.zerodtree.com/comonad-vscode-extension/guide/orchestration.html) | Task graph, 14 roles, delegation, acceptance |
| [Checkpoints and review](https://blog.zerodtree.com/comonad-vscode-extension/guide/checkpoints.html) | Journal, Keep/Undo, restore points |
| [Skills](https://blog.zerodtree.com/comonad-vscode-extension/guide/skills.html) | `SKILL.md` folders and `$name` mentions |
| [Extending](https://blog.zerodtree.com/comonad-vscode-extension/guide/extend.html) | Plugins, hooks, subagent roles, MCP |
| [Remote and containers](https://blog.zerodtree.com/comonad-vscode-extension/guide/remote.html) | Remote SSH, WSL and Dev Containers |
| [Reference](https://blog.zerodtree.com/comonad-vscode-extension/reference/commands.html) | Commands, tools and settings |

## Development

See [CONTRIBUTING.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CONTRIBUTING.md) for setup, checks and documentation style.
See [CHANGELOG.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CHANGELOG.md) for release notes.

## License

Comonad Agent for VS Code is licensed under **AGPL-3.0-only**.
See [LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE), [THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md) and [NOTICE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/NOTICE).
