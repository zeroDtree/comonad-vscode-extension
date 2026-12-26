# Remote and containers

Comonad supports **two model hosts**:

- **comonad** (`workspace`) owns the agent, tools, terminal and sessions.
  It can also own **remote providers** in the remote `~/.comonad/settings.json`.
- **comonad-local** (`ui`, optional) owns **local providers**, local API keys and model HTTP
  traffic.
  Its settings live in `~/.comonad-local/settings.json` on your computer.

Both catalogs are merged into one model menu.
A model ref carries its scope:

```text
local/custom:qwen3             # runs on your computer
remote/deepseek:deepseek-chat  # runs on the remote host
auto                           # local key-ready provider first, then remote
```

The recommended install is **Comonad Extension Pack** (`zeroDtree.comonad-extension-pack`).
It installs both halves; VS Code places each one where its `extensionKind` belongs.
You can install only `comonad` in a remote window and use public or remote providers.
Install `comonad-local` locally when you want a model server on `127.0.0.1`, or when you want keys
and network traffic to stay on your machine.

Provider setup, wires and the model menu are documented in [Models](/guide/models).

## Credentials

- Remote provider keys live in the remote extension's `SecretStorage`; `keyEnv` reads the remote
  environment.
- Local provider keys live only in `comonad-local`'s `SecretStorage`; `keyEnv` reads the local
  environment.
- Keys do not cross the `model.*` RPC boundary.
  The remote extension sends model refs, messages, tools and options; the local host resolves its
  own provider, endpoint and key.

Local provider configuration is opened with **Comonad Local: Open Model Settings**.
The remote Settings → Models page shows the configured local providers read-only, reports whether a
key is present, and can invoke the same local command.
A provider's **Default model** is used when that provider is selected without an explicit model; it
does not restrict the provider's other models.

## Local bridge

The local bridge is a lease.
Use refreshes it.
The next model call reconnects after idle windows, laptop sleep, or a local extension-host restart.

If the Models page reports a disconnect, use **Reconnect** on that page or
**Comonad: Reconnect Local Model Host**.
A disconnect does not delete local model rows.
They stay visible, marked stale, and become usable again after the reconnect.

Saving or deleting a local provider, setting or forgetting a key, or hand-editing
`~/.comonad-local/settings.json` notifies an open remote window.
The remote side re-reads only the local catalog.
The 60-second refresh and the Models **Refresh** button remain the fallback.

## No tunnel required

When a provider is configured locally, `http://127.0.0.1:3425/v1` from the local host points at
your computer.
No `RemoteForward` is required.
Remote providers still use the remote network directly.
If you cannot install a local extension, configure the provider as a **remote** provider or use an
SSH forward for the remote machine itself.

## Sandboxing

Linux uses `bwrap`, macOS `sandbox-exec`.
When neither is available — common on servers and on Windows — `/status`, the chat and the settings
panel say **no OS sandbox**, and only No sandbox can be selected.
See [Safety](/guide/safety#no-os-sandbox) for which shells are refused.

## Everything else is remote

Sessions, audit logs, checkpoints and tokenizer files live in the remote extension's global storage.
MCP servers and hooks spawn on the remote.
Multi-root workspaces use the first folder as the working directory; bind another folder with
`workingDirectory` if needed. Change it in Comonad's **Settings** panel, or in
`~/.comonad/settings.json` and `<workspace>/.comonad/settings.json`.

## Next

- [Models](/guide/models) — presets, wires and local refs
- [Safety](/guide/safety) — sandbox and approval details
- [Settings](/reference/settings) — `workingDirectory`, `sandboxMode`, provider settings
