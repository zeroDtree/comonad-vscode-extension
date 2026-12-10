# Comonad Local Model Host

This is the local companion extension for Comonad. It runs on the machine that
shows the VS Code window (`extensionKind: ui`) and keeps model credentials and
model HTTP traffic away from remote workspaces.

- `comonad` (workspace extension) sends JSON RPC over `comonad.local.rpc`.
- `comonad-local` reads API keys from its own VS Code `SecretStorage`, performs
  HTTP/SSE requests from the local machine, and returns streamed events.
- Endpoint access is allowlisted and confirmed locally on first use.

Install this extension locally. The remote `comonad` extension discovers it at
runtime; no tunnel or `RemoteForward` is required when it is available.
