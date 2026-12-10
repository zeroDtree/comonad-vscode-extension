# Comonad Extension Pack

This is an install-only extension pack. It installs both halves of Comonad:

- `zeroDtree.comonad` — the Agent workspace extension (remote host);
- `zeroDtree.comonad-local` — the local model/credential host (client).

VS Code installs each member where its `extensionKind` belongs. No SSH tunnel
or `RemoteForward` is required when the local host is available.
