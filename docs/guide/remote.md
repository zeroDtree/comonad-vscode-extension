# Remote and containers

Comonad supports **two model hosts**:

- **comonad** (`workspace`) owns the agent, tools, terminal and sessions. It can also own **remote
  providers** in the remote `~/.comonad/settings.json`.
- **comonad-local** (`ui`, optional) owns **local providers**, local API keys and model HTTP
  traffic. Its settings live in `~/.comonad-local/settings.json` on your computer.

Both catalogs are merged into one model menu. A model ref carries its scope:

```text
local/custom:qwen3        # runs on your computer
remote/deepseek:deepseek-chat  # runs on the remote host
auto                      # local key-ready provider first, then remote
```

You can install only `comonad` in a remote window and use public/remote providers. Install
`comonad-local` locally when you want a model server on `127.0.0.1`, or when you want keys and
network traffic to stay on your machine. The `comonad-extension-pack` installs both.

## Credentials

- Remote provider keys live in the remote extension's `SecretStorage`; `keyEnv` reads the remote
  environment.
- Local provider keys live only in `comonad-local`'s `SecretStorage`; `keyEnv` reads the local
  environment.
- Keys never cross the `model.*` RPC boundary. The remote extension sends model refs, messages,
  tools and options; the local host resolves its own provider, endpoint and key.

Local provider configuration is opened with **Comonad Local: Open Model Settings**. The remote
Settings → Models page shows the configured local providers read-only, reports whether a key is
present, and can invoke the same local command. A provider's **Default model** is used when that
provider is selected without an explicit model; it does not restrict the provider's other models.

## No tunnel required

When a provider is configured locally, `http://127.0.0.1:3425/v1` from the local host points at
your computer. No `RemoteForward` is required. Remote providers still use the remote network
directly. If you cannot install a local extension, configure the provider as a **remote** provider
or use an SSH forward for the remote machine itself.

## Sandboxing

Linux uses `bwrap`, macOS `sandbox-exec`. When neither is available — common on servers and on
Windows — `/status`, the chat and the settings panel say **no OS sandbox**, and shell commands are
refused unless the sandbox mode is `danger-full-access` and network access is on. Install bubblewrap
on the remote, or choose that combination deliberately when you accept unconfined commands.

## Everything else is remote

Sessions, audit logs, checkpoints and tokenizer files live in the remote extension's global storage.
MCP servers and hooks spawn on the remote. Multi-root workspaces use the first folder as the working
directory; bind another folder with `comonad.workingDirectory` if needed.

## Next

- [Safety](/guide/safety) — sandbox and approval details
- [Settings](/reference/settings) — `workingDirectory`, `sandboxMode`, provider settings
