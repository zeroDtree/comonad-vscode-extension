# Contributing

Comonad is a VS Code extension built as one Cordis plugin tree. This page covers the local loop and
the rules that keep the tree honest.

## Setup

```sh
pnpm install
pnpm build            # typecheck + lint + bundle for every package
```

Press `F5` to launch the Extension Development Host. Node 22 or newer and pnpm are required.

To rebuild and install a normal extension build into VS Code:

```sh
./scripts/reinstall.sh            # build, package and install
./scripts/reinstall.sh --build-only
```

## Checks

```sh
pnpm -r check-types
pnpm -r lint
pnpm --filter comonad compile-tests && pnpm --filter comonad exec mocha --ui tdd out/test/extension.test.js
pnpm test                          # builds shared model packages, then all tests
pnpm --filter comonad test:pair
```

`pnpm test` activates the real extension in VS Code and builds the shared model packages first. The
fast suite runs the real services on a headless Cordis context with a fake host
(`packages/comonad/src/test/harness.ts`). A change to a gate, a graph route, a tool schema or a
settings key needs a test.

## Code

- `packages/comonad/src/lib/` is pure domain code: no `vscode`, no `cordis`.
- `packages/comonad/src/services/` are Cordis services;
  `packages/comonad/src/tools/`, `packages/comonad/src/ui/` and `packages/comonad/src/plugins/`
  are plugins. The model runtime lives in `packages/comonad-model` and the host adapter in
  `packages/model-host`.
- Registrations are effects. If it is not registered through `ctx`, it does not disappear with its
  plugin, and that is a bug.
- Cross-module signals go through typed events (`packages/comonad/src/events.ts`), not callbacks.
- Comonad settings live in `~/.comonad/settings.json` and the trusted workspace's
  `.comonad/settings.json`, not in VS Code configuration. Read them through
  `packages/comonad/src/services/settings.ts`; provider entries are documented in
  `docs/reference/settings.md`.

## Testing in a sandbox

A test shell is itself sandboxed, so it cannot apply a second seatbelt. The extension host exposes a
capability broker instead; `run_shell*` and `scripts/broker-vscode` use it. To run the VS Code suite
inside a test shell, copy the repository into `$COMONAD_SCRATCH/repo`, keep `node_modules` a
read-only link, and run `pnpm build:test-deps && pnpm --filter comonad test` there.
`packages/comonad/.vscode-test.mjs` uses
`COMONAD_WORKSPACE` to find the host install and puts `ud`/`ext` in the short scratch. See
`docs/internal/test-runtime.md` for the protocol, capability rules and failure modes.

## Docs

The public docs are VitePress pages under `docs/`. English is the root locale; `docs/zh/` is the
Chinese translation. `docs/internal/` is excluded from the site.

```sh
cd docs
npm install
npm run dev
npm run build
```

When changing user-visible behavior, update the page that owns it — not the README. The README is a
landing page and should stay short.

The root `README.md` and `packages/comonad/README.md` must stay identical. The Marketplace listing
uses the package copy.

| Topic | Page |
| --- | --- |
| Chat UI | `docs/guide/chat.md` |
| Providers, wires, local bridge | `docs/guide/models.md` |
| Policy, sandbox, presets | `docs/guide/safety.md` |
| Decision records | `docs/guide/audit.md` |
| Context and compaction | `docs/guide/context.md` |
| Turn graph | `docs/guide/graphs.md` |
| Task graph and roles | `docs/guide/orchestration.md` |
| Journal and review | `docs/guide/checkpoints.md` |
| Skills | `docs/guide/skills.md` |
| Plugins, hooks, MCP | `docs/guide/extend.md` |
| Remote hosts | `docs/guide/remote.md` |
| Commands, tools, settings keys | `docs/reference/` |

`docs/zh/` is the Chinese translation of the same pages.

### Style

- One idea per paragraph; one sentence per line in the source.
- Sentence-case headings; one H1 per page.
- Backticks for identifiers, commands, settings and paths.
- Fenced code blocks carry a language.
- Tables for choices and defaults; avoid long bullet-essays.
- Explain a concept once and link to it elsewhere.
- No screenshots for now; Mermaid diagrams are welcome when they clarify a flow.
- Keep internal notes and status checklists in `docs/internal/`.

## Pull requests

- Keep one change per PR. Include the user-visible effect and the test that covers it.
- Run `pnpm -r check-types`, `pnpm -r lint` and `pnpm test` before pushing.
- Do not commit generated bundles or `docs/.vitepress/dist`.

## License

By contributing you agree that your contribution is licensed under AGPL-3.0-only.
