# Test runtime: the sandbox broker

The extension host is the only process that may apply an OS sandbox. A test shell runs inside one,
so a nested Comonad cannot call `sandbox-exec` itself: macOS makes a sandbox one-way, and a second
`apply` returns `EPERM`. The test runtime therefore uses a capability broker in the extension host.

## Pieces

- `packages/comonad/src/lib/scratch.ts` gives every session a short private scratch tree outside the
  workspace (`/private/tmp/comonad-<hash>` on macOS, `/tmp/...` on Linux). The length matters: VS Code
  puts its instance socket below `user-data`, and a `sun_path` above 103 bytes fails with `EINVAL`.
- `packages/comonad/src/services/broker.ts` listens on `<scratch>/.broker/broker.sock` (0700/0600).
  A token is bound to one session and one capability. Requests carry a tool name and arguments,
  never a profile.
- `packages/comonad/src/lib/broker-protocol.ts` checks requests. The profile is the narrower of the
  request and the outer capability. The broker can only tighten; a request wider than the outer
  sandbox is `BrokerCapabilityDenied`.
- `packages/comonad/src/lib/broker-client.ts` is the nested side:
  `COMONAD_BROKER_SOCKET`/`TOKEN` in the environment makes `run_shell*` ask the host instead of
  calling `sandbox-exec`.
- `scripts/broker-vscode` is a transparent launcher. `packages/comonad/.vscode-test.mjs` points
  `useInstallation` at it when a broker endpoint exists; the real VS Code is spawned by the broker
  with the scratch-write profile (install read-only, `ud`/`ext`/test copy writable).

## A VS Code test run inside a test shell

1. Copy the repository into `$COMONAD_SCRATCH/repo` (or a subdirectory); keep `node_modules` a
   read-only link to the host.
2. Run `pnpm build:test-deps && pnpm --filter comonad test` from the copy.
   `packages/comonad/.vscode-test.mjs` finds the host
   install through `COMONAD_WORKSPACE` (or `COMONAD_VSCODE_EXECUTABLE`), creates
   `$COMONAD_SCRATCH/ud` and `ext`, checks the socket path length, and points `useInstallation` at
   `scripts/broker-vscode`.
3. The wrapper forwards the launch to the broker. The real VS Code runs as a child of the extension
   host, not of the test shell, so it gets a fresh sandbox.
4. The extension under test sees the child broker token. Its `run_shell*` calls are checked against
   the VS Code profile; it can write the test copy and its own scratch, never the host workspace.

## Failure modes

| Condition | Error |
|---|---|
| Nested process has no broker | `NestedSandboxUnsupported` |
| Request wider than the outer capability | `BrokerCapabilityDenied` |
| Depth above `MAX_BROKER_DEPTH` | `BrokerDepthExceeded` |
| Foreign or expired token | `BrokerTokenInvalid` |

`danger-full-access` is never automatically granted to a nested request. Run full-access tests on
the host, or rewrite them against the scratch/workspace profile they actually need.

## Verification

- `pnpm -r check-types`
- `pnpm -r lint`
- `pnpm build:test-deps && pnpm --filter comonad test` on the host (direct `sandbox-exec`, no broker)
- `pnpm --filter comonad-local test` and `pnpm --filter protocol test` for the local/model contract
- `pnpm --filter comonad test:pair` for both extensions in one host
- A brokered run: `ud/logs/<timestamp>/main.log` exists, the install directory is unchanged, and a
  nested `run_shell` can write the test copy while a write to the host workspace is refused.
- Parallel subagents have separate sockets, tokens and scratch trees; a token from one session must
  not authenticate on another session's socket.
- The profile must be checked with real `sandbox-exec`, not only broker unit tests.
