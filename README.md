<div align="center">

<a href="https://github.com/zeroDtree/comonad-vscode-extension"><img src="https://raw.githubusercontent.com/zeroDtree/comonad-vscode-extension/main/packages/comonad/resources/icon.png" width="112" alt="Comonad"></a>

# Comonad

### A coding agent for VS Code. You choose the model. You decide what it can do.

It runs a tool loop against the provider you configure.<br>
No provider is configured out of the box.

[![Marketplace version](https://img.shields.io/visual-studio-marketplace/v/zeroDtree.comonad?label=marketplace)](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad)
[![CI](https://github.com/zeroDtree/comonad-vscode-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/zeroDtree/comonad-vscode-extension/actions/workflows/ci.yml)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.137-007ACC)](https://code.visualstudio.com/)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE)
[![Docs](https://img.shields.io/badge/docs-blog.zerodtree.com-4B32C3)](https://blog.zerodtree.com/comonad-vscode-extension/)

**[Docs](https://blog.zerodtree.com/comonad-vscode-extension/)** &nbsp;·&nbsp; **[Marketplace](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad)** &nbsp;·&nbsp; **[GitHub](https://github.com/zeroDtree/comonad-vscode-extension)** &nbsp;·&nbsp; **English** · [中文](https://blog.zerodtree.com/comonad-vscode-extension/zh/)

</div>

## Is Comonad for you?

Comonad is a VS Code extension.
You add the model provider.
Work mode, tool approval and sandbox mode decide what a turn may do.

It is for you if you bring your own model, want explicit control over tools, or use a remote window and want local-provider keys to stay on your computer.

It is not for you if you need a built-in model and account with nothing to configure.

## Quick start

**1 · Install.** Search for **Comonad Agent** in the Extensions view, or run:

```sh
code --install-extension zeroDtree.comonad
```

**Remote windows.** Install `zeroDtree.comonad` on the remote.
For local models, keys and network traffic on your own computer, also install **Comonad Local Model Host** (`zeroDtree.comonad-local`) on the client, or install the **Comonad Extension Pack** (`zeroDtree.comonad-extension-pack`).

**VSIX.** Download the assets from the [latest release](https://github.com/zeroDtree/comonad-vscode-extension/releases/latest), then:

```sh
code --install-extension comonad.vsix
code --install-extension comonad-local.vsix   # local providers; optional
```

**From source.** Node.js 22 or newer, pnpm, and VS Code 1.137 or newer:

```sh
pnpm install
pnpm build
```

Press `F5` to launch the Extension Development Host.
To build an installable VSIX locally:

```sh
./scripts/reinstall.sh --build-only   # writes comonad-1.0.2.vsix
code --install-extension comonad-1.0.2.vsix
```

**2 · Add a provider.** Open **Settings → Models**.
Add a preset or a custom endpoint, then save the key.
A DeepSeek entry can read its key from `DEEPSEEK_API_KEY`.
Presets, wires and local versus remote refs are in [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html).

**3 · Open chat.** Run **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`).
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
The model catalog names each model's API family, and that family selects the wire.
See [Models](https://blog.zerodtree.com/comonad-vscode-extension/guide/models.html).

### Local and remote hosts

The workspace extension can call providers on the remote host.
**Comonad Local Model Host** keeps local-provider keys and model HTTP on your computer.
A remote window can use those providers without a tunnel.
Local-provider keys stay in the local extension's `SecretStorage`.
Sessions, checkpoints and logs stay with the host that runs the agent.
See [Remote and containers](https://blog.zerodtree.com/comonad-vscode-extension/guide/remote.html).

### Safety

**Work mode** sets which tool capabilities exist.
**Tool approval** sets whether a call runs, asks or is refused.
**Sandbox mode** sets the read and write range.
On macOS the OS sandbox is `sandbox-exec`.
On Linux it is `bwrap`.
Without an OS sandbox, including on Windows, a writable shell is refused unless the documented combination of sandbox mode and network is set.
See [Safety](https://blog.zerodtree.com/comonad-vscode-extension/guide/safety.html).

### Checkpoints and review

File-tool writes are journaled per file.
Pending files are kept, undone or reviewed from the chat.
Shell writes are not journaled.
See [Checkpoints and review](https://blog.zerodtree.com/comonad-vscode-extension/guide/checkpoints.html).

### Decision trace

`/audit <call_id>` reconstructs the decision path of one tool call.
See [Decision trace](https://blog.zerodtree.com/comonad-vscode-extension/guide/audit.html).

### Plugins, skills, orchestration

The kernel, tools, model adapters and UI are [Cordis](https://github.com/cordiverse/cordis) plugins, configured as rows in `cordis.yml`.
Skills load from `SKILL.md` folders.
The Orchestrator records a task graph and delegates ready nodes to leaf roles.
See [Extending](https://blog.zerodtree.com/comonad-vscode-extension/guide/extend.html), [Skills](https://blog.zerodtree.com/comonad-vscode-extension/guide/skills.html) and [Orchestration](https://blog.zerodtree.com/comonad-vscode-extension/guide/orchestration.html).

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

```sh
pnpm install
pnpm --filter comonad watch        # typecheck + bundle in watch mode
pnpm -r check-types
pnpm -r lint
pnpm test                          # build shared model packages, then all tests
pnpm --filter comonad test:pair    # both extensions in one host
pnpm build                         # all workspace packages
```

```sh
./scripts/reinstall.sh            # build, package and install both
./scripts/reinstall.sh --build-only
```

The docs site is VitePress:

```sh
cd docs
npm install
npm run dev
```

See [CONTRIBUTING.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CONTRIBUTING.md) for the development setup, checks and documentation style.
See [CHANGELOG.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CHANGELOG.md) for release notes.

## License

Comonad Agent for VS Code is licensed under **AGPL-3.0-only**.
See [LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE).

Third-party components and their licenses are listed in
[THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md).
Provenance notes are in
[NOTICE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/NOTICE).
