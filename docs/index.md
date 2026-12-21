# Comonad Agent for VS Code

**A local-first, auditable coding agent for VS Code — with precise control over what it can do.**
It runs a tool loop against the model provider you configure — a preset such as
OpenAI, Anthropic, Google Gemini or DeepSeek, or a custom endpoint on OpenAI Chat Completions,
Anthropic Messages or Gemini. No provider is configured out of the box. It journals every file it
writes, and asks before anything leaves the sandbox.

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

**From the Marketplace**

```sh
code --install-extension zeroDtree.comonad
```

**From a local VSIX**

```sh
./scripts/reinstall.sh --build-only
code --install-extension comonad-1.0.2.vsix
code --install-extension comonad-local.vsix   # local providers; optional
```

**From source**

```sh
pnpm install
pnpm build
```

Press `F5` in VS Code to launch the Extension Development Host.

Then configure a model:

- **Remote providers** live in the remote window's `~/.comonad/settings.json` and are added with
  **Comonad: Configure Model Provider**.
- **Local providers** live on your computer in `~/.comonad-local/settings.json` and are added with
  **Comonad Local: Open Model Settings**; their keys and HTTP traffic stay local.

The model menu groups `local/...` and `remote/...` refs. `auto` prefers a key-ready local provider.
A provider's **Default model** is only its default, not a whitelist. There is no default provider;
add one in **Settings → Models**. A DeepSeek entry can read its key from `DEEPSEEK_API_KEY`.
Open the chat with **Comonad: Open Chat**
(`Cmd+Alt+C` / `Ctrl+Alt+C`).

## First five minutes

1. Open the chat from the Secondary Side Bar.
2. Ask a question, or describe a change.
3. Approval prompts run inline: **Allow once**, **Always allow**, or **Deny**.
4. Shell and file changes are shown as tool cards; click a card to open the command and output.
5. Review pending files above the composer with **Keep**, **Undo**, or **Review**.

## Documentation

| Start | What it covers |
| --- | --- |
| [Chat](/guide/chat) | Sessions, composer, transcript, tool cards, `@` references |
| [Safety](/guide/safety) | Modes, approval policies, rules, sandboxing, secrets |
| [Context](/guide/context) | Window budget, compaction, `/context` |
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

Comonad Agent for VS Code is licensed under **AGPL-3.0-only**. See
[LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE). Third-party
components are listed in
[THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md).
