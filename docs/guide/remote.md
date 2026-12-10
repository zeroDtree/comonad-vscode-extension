# Remote and containers

Comonad is split into two extensions:

- **comonad** (`extensionKind: ["workspace"]`) runs the agent, tools, terminal and sessions where the workspace lives.
- **comonad-local** (`extensionKind: ["ui"]`) runs on your computer and owns model credentials and model HTTP traffic.

In a Remote-SSH window both extension hosts are active at once. The agent stays on the remote host,
but model requests are sent to `comonad-local` over VS Code's cross-host command channel. The local
extension reads API keys from its own `SecretStorage` and performs the HTTP/SSE request from your
computer.

## Credentials

API keys live only in `comonad-local`'s VS Code `SecretStorage`; they are never sent to the remote
workspace or `~/.vscode-server`. Provider entries still live in Comonad's settings because they are
not secret. A provider whose base URL is `http://127.0.0.1:3425/v1` therefore keeps working in a
remote window when `comonad-local` is installed locally.

The first request to a new endpoint shows a local confirmation prompt; approve it once in
**comonad-local**. The local extension stores the allowed origin in its own storage.

## Installing both halves

Install `comonad` in the remote window and `comonad-local` on your computer. The
`comonad-extension-pack` extension pack installs both in one action; VS Code uses each extension's
`extensionKind` to place it on the correct side. If you install from VSIX, install
`comonad-local-<version>.vsix` locally and `comonad-<version>.vsix` in the remote window.

## Fallback without the local host

If `comonad-local` is unavailable, Comonad falls back to the old direct path (`modelHost=auto`) and
a loopback provider points at the remote machine. You can either install the local host, set
`modelHost=direct` explicitly, or use an SSH forward in `~/.ssh/config`:

```text
Host devbox
  HostName devbox.example.com
  RemoteForward 11434 127.0.0.1:11434
```

Then use `http://127.0.0.1:11434/v1` in the remote window. This old fallback remains for users who
cannot install a local UI extension.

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
- [Settings](/reference/settings) — `workingDirectory`, `sandboxMode`, `providers`
