# Comonad Extension Pack

This is the recommended way to install Comonad.
The pack installs both halves:

- `zeroDtree.comonad` — the workspace extension, which runs the agent on the remote host
- `zeroDtree.comonad-local` — the local model and credential host, which runs on the client

VS Code installs each member where its `extensionKind` belongs.
When the local host is available, a remote window can use local providers without an SSH tunnel or `RemoteForward`.

See the [main README](https://github.com/zeroDtree/comonad-vscode-extension#readme).
