# Comonad Agent for VS Code

[![Marketplace version](https://img.shields.io/visual-studio-marketplace/v/zeroDtree.comonad?label=marketplace)](https://marketplace.visualstudio.com/items?itemName=zeroDtree.comonad)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.137-007ACC)](https://code.visualstudio.com/)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE)
[![Docs](https://img.shields.io/badge/docs-blog.zerodtree.com-4B32C3)](https://blog.zerodtree.com/comonad-vscode-extension/)

**A local-first, auditable coding agent for VS Code — with precise control over what it can do.**

Comonad runs against the model provider you configure: choose a preset from the table below, or a
custom endpoint on OpenAI Chat Completions, Anthropic Messages or Gemini. No provider is
configured out of the box. Local-provider keys and model traffic stay on your computer, and a
remote window can use them without a tunnel. **Work mode**, **Tool approval** and **Sandbox mode**
decide exactly what the agent can do, and the kernel, tools, model adapters and UI are all Cordis
plugins.

## Why Comonad

- **Local-first.** Local-provider keys live in the **Comonad Local Model Host** extension's
  `SecretStorage` on your computer, and model HTTP traffic leaves from your machine. A Remote SSH,
  WSL or Dev Containers window uses those providers as `local/...`; keys never cross the remote
  connection, and no tunnel is needed. Sessions, checkpoints and logs stay with the host that runs
  the agent.
- **Precise control.** **Work mode** sets which tool capabilities exist at all: Chat, Read, Edit,
  Execute or Plan. **Tool approval** sets whether a call runs, asks or is refused. **Sandbox mode**
  sets the read/write range every approved call runs under. Per-tool rules and a network switch
  tighten them further; Ask, Auto, Read only and Unrestricted presets bundle common settings.
- **Cordis plugins all the way down.** The kernel, tools, model adapters and UI are plugins on one
  [Cordis](https://github.com/cordiverse/cordis) context, configured as rows in `cordis.yml`. Turn a
  row off, configure it, or mount your own; everything a plugin registers — tools, commands, panels,
  policy hooks — is disposed with its row.
- **Auditable by construction.** Every tool call carries a reconstructable decision trace
  (`/audit <call_id>`), and every file write is journaled per file, so nothing is silently
  overwritten.

## Install

**From the Marketplace (recommended).** Search for **Comonad Agent** in the Extensions view
(`Cmd+Shift+X` / `Ctrl+Shift+X`), or run:

```sh
code --install-extension zeroDtree.comonad
```

**Remote windows.** The remote `comonad` can use providers configured in the remote window directly.
For local models, keys and network traffic on your own computer, install **Comonad Local Model
Host** (`zeroDtree.comonad-local`) on the client, or install the **Comonad Extension Pack**
(`zeroDtree.comonad-extension-pack`) to get both halves. The model menu groups `local/...` and
`remote/...` refs; `auto` prefers a key-ready local provider.

**From a VSIX.** Download `comonad.vsix` from the [latest
release](https://github.com/zeroDtree/comonad-vscode-extension/releases/latest), then:

```sh
code --install-extension comonad.vsix
code --install-extension comonad-local.vsix   # local providers; optional
```

**From source.** Node.js 22 or newer, pnpm, and VS Code 1.137 or newer are required.

```sh
pnpm install
pnpm build
```

Press `F5` to launch the Extension Development Host. To build an installable VSIX locally:

```sh
./scripts/reinstall.sh --build-only   # writes comonad-1.0.2.vsix
code --install-extension comonad-1.0.2.vsix
```

## Set up a model

Comonad ships with presets for the major API endpoints:

| Preset | Base URL | Key |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | saved in the setup flow |
| Anthropic | `https://api.anthropic.com` | saved in the setup flow |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| GLM (Zhipu) | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `GLM_API_KEY` |
| Kimi (Moonshot) | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` / `KIMI_API_KEY` |
| MiMo (Xiaomi) | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` |
| Qwen (DashScope) | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| OpenCode Go | `https://opencode.ai` | `OPENCODE_API_KEY` |
| Custom | any compatible base URL | saved in the setup flow |

A provider may speak several **wires** (API families) from one origin. The model catalog names each
model's family, and that selects the wire — OpenCode Go sends `claude-*` through the Anthropic
Messages API and `deepseek-*` through Chat Completions. A model whose family the provider does not
declare is hidden from the menu and refused with a clear error. `"wire"` on a provider entry pins
one wire for a custom gateway; `"timeouts"` overrides the connect/idle/progress clocks.

**Remote providers** are configured with **Comonad: Configure Model Provider** in the remote window;
their keys live in that extension's `SecretStorage`, and `keyEnv` reads the remote environment.

**Local providers** are configured with **Comonad Local: Open Model Settings** on your computer.
They live in `~/.comonad-local/settings.json`, their keys live in the local extension's
`SecretStorage`, and the model HTTP requests leave from your machine. The model menu groups both
catalogues as `Local` and `Remote`; `auto` prefers a key-ready local provider. A provider's
**Default model** is used when that provider is selected without an explicit model; it does not hide
the provider's other models.

The local bridge is a lease: it is refreshed by use and survives idle windows, laptop sleep and a
local extension-host restart. If it ever reports a disconnect, the next model call reconnects; the
Models page shows the state and a **Reconnect** button, and **Comonad: Reconnect Local Model Host**
does the same from the command palette. A disconnect never deletes local model rows — they stay
visible, marked stale, and become usable again after the reconnect.

Provider edits reach an open remote window without a reload: saving or deleting in **Comonad Local:
Model Settings**, setting or forgetting a key, or hand-editing `~/.comonad-local/settings.json` all
notify the remote side, which re-reads only the local catalog. The 60-second refresh and the Models
**Refresh** button remain the fallback when a notification cannot be delivered.

**Bundled plugins.** Markdown math (KaTeX) ships with Comonad and is installed by default on first
run; disable or uninstall it in **Settings → Plugins**, and the decision is remembered. PDF
documents stays opt-in.

Add a provider in **Settings → Models**; a DeepSeek entry can read its key from `DEEPSEEK_API_KEY`.

Open the chat with **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`).

## First five minutes

1. Open the chat from the Secondary Side Bar.
2. Ask a question, or describe a change.
3. Approvals appear inline: **Allow once**, **Always allow**, or **Deny**.
4. Shell and file changes are tool cards; click one to see the command and output.
5. Review pending files above the composer with **Keep**, **Undo**, or **Review**.

## Documentation

The full guide is at **<https://blog.zerodtree.com/comonad-vscode-extension/>** (also available in
中文 at `/zh/`). The source lives in
[`docs/`](https://github.com/zeroDtree/comonad-vscode-extension/tree/main/docs).

| Start | What it covers |
| --- | --- |
| [Chat](https://blog.zerodtree.com/comonad-vscode-extension/guide/chat.html) | Sessions, composer, transcript, tool cards, `@` references |
| [Safety](https://blog.zerodtree.com/comonad-vscode-extension/guide/safety.html) | Modes, approval policies, rules, sandboxing, secrets |
| [Decision trace](https://blog.zerodtree.com/comonad-vscode-extension/guide/audit.html) | `/audit <call_id>` and the record behind each tool call |
| [Context](https://blog.zerodtree.com/comonad-vscode-extension/guide/context.html) | Window budget and proactive compaction |
| [Graphs and orchestration](https://blog.zerodtree.com/comonad-vscode-extension/guide/orchestration.html) | Graph routes, the Orchestrator, 14 roles, task DAG, acceptance |
| [Checkpoints and review](https://blog.zerodtree.com/comonad-vscode-extension/guide/checkpoints.html) | Journal, Keep/Undo, restore points |
| [Extending](https://blog.zerodtree.com/comonad-vscode-extension/guide/extend.html) | Plugins, hooks, skills, subagent roles, MCP |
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
pnpm package                       # build shared packages, then package
pnpm build                         # all workspace packages
```

`pnpm build` builds the production bundles. To package and install the extensions, use
`./scripts/reinstall.sh`:

```sh
./scripts/reinstall.sh            # build, package and install both
./scripts/reinstall.sh --build-only
```

The docs site is VitePress and remains its own npm project:

```sh
cd docs
npm install
npm run dev
```

See [CONTRIBUTING.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CONTRIBUTING.md)
for the development setup, checks and documentation style.

## License

Comonad Agent for VS Code is licensed under **AGPL-3.0-only**. See
[LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE).

Third-party components and their licenses are listed in
[THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md);
provenance notes are in
[NOTICE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/NOTICE).
