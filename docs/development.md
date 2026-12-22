# Architecture and development

Comonad is a pnpm monorepo with two VS Code extensions. The workspace extension is one
[Cordis](https://github.com/cordiverse/cordis) plugin tree: `packages/comonad/src/app.ts` composes
it, and `packages/comonad/src/main.ts` creates the root context and mounts the app. Deactivation
disposes the root fiber, and every registration unwinds with its plugin. `comonad-local` runs in
the local UI extension host and serves `model.*` RPC to the workspace extension.

```mermaid
flowchart TB
  Main["main.ts<br/>activate · dispose"] --> App["app.ts<br/>plugin tree"]
  App --> Host["host · log · settings<br/>built in"]
  App --> Agent["agent<br/>graph · policy · hooks · usage"]
  App --> Tools["tools<br/>fs · shell · plan · web · vscode"]
  App --> Local["local ModelHost<br/>comonad-local"]
  App --> Remote["remote ModelHost<br/>ModelRuntime + providers"]
  App --> UI["ui<br/>chat · participant · settings · views"]
  App --> Checkpoints["checkpoints<br/>journal · review"]
  Agent --> Tools
  Agent --> Local
  Agent --> Remote
  UI --> Agent
```

## Key seams

- **Surfaces talk to the agent through typed events.** A surface calls
  `ctx.agent.runTurn({ surface })` and renders `agent/*` events for its own surface id.
  `approval/request` is a Cordis waterfall: each surface answers for its own turns, and the command
  palette provides the modal fallback. `question/request` is the same shape for `ask_user`; the
  native host is its default when no surface claims the question.
- **Tools are plugin effects.** `ctx.tools.register(spec)` is attached to the calling plugin's
  lifetime. MCP mounts one child plugin per server.
- **One turn pipeline.** UI never assembles prompts; `ctx.agent` owns the graph loop, policy gate,
  hooks, usage and subagents, and mirrors everything to the audit log.
- **File writes go through `ctx.edit`** when the journal is loaded, which is how the journal sees
  every write without the agent knowing what a journal is.

## Source layout

```text
packages/
  comonad/          workspace extension: agent, tools, UI, sessions
    src/
      main.ts       activate/deactivate
      app.ts        the plugin tree
      host.ts       the VS Code Host contract
      lib/          pure domain: policy, subagent, trace, graph, sandbox, prompt, diff, references
      services/     Cordis services: agent, tools, decisions, model, sessions, checkpoints, mcp, hooks, …
      tools/        tool plugins
      ui/           chat panel, participant, settings, views, commands
      plugins/      watchers that reload catalogs and MCP on config/trust changes
  comonad-local/    UI extension: local provider settings, SecretStorage, local ModelHost, model.* RPC
  protocol/         @comonad/protocol: versioned model.* RPC contract
  model-host/       @comonad/model-host: shared catalog/runtime adapter
  comonad-model/    @comonad/model: provider/protocol/runtime/transport
  comonad-plugin-*  plugin bundles shipped beside the workspace extension
```

## Build and test

```sh
pnpm install
pnpm --filter comonad watch        # typecheck + bundle in watch mode
pnpm -r check-types
pnpm -r lint
pnpm --filter comonad compile-tests && pnpm --filter comonad exec mocha --ui tdd out/test/extension.test.js
pnpm test                          # builds shared model packages, then all tests
pnpm package                       # builds shared packages, then production-builds each package
pnpm --filter comonad test:pair
pnpm build                         # all packages
```

`pnpm test` first builds `@comonad/model`, `@comonad/protocol` and `@comonad/model-host`, so a clean
checkout does not need a separate `pnpm build` before the suite.

esbuild bundles the extension into one CJS file; the test bundle is built the same way, so the fast
suite runs the real services on a headless Cordis context with a fake host
(`packages/comonad/src/test/harness.ts`).
Tests cover the policy gate, rule syntax, graph parse/compile/suspend, frontmatter, path guards,
diff parsing, session persistence, the journal and the Cordis kernel itself.

## Plugin packages

Two packages ship beside the bundle as plugins:

- `packages/comonad-plugin-math` — KaTeX, its stylesheet and its fonts.
- `packages/comonad-plugin-pdf` — PDF text extraction.

Each is built as its own bundle by `pnpm --filter comonad build:plugins` (part of the workspace
extension build). A plugin imports the host's shared vocabulary by name (`@comonad/*`) and ships as
one folder.

## Releasing

Version preparation and publishing are separate:

```sh
pnpm version:bump patch --notes "Add the new tool; fix the parser"
# review the release commit
pnpm release:publish
```

`version:bump` updates `packages/comonad/package.json`, `packages/comonad-local/package.json`, the
root package and the extension pack, syncs the versioned VSIX name in README and the docs, updates
`CHANGELOG.md`, and commits `release: x.y.z`. It refuses to run unless those four versions already
match, and it moves all four together, so the workspace extension and its local host always ship the
same version. It does not build, tag or push.

`release:publish` reads the current version, checks the four version fields and the versioned
install snippets, runs `pnpm package`, creates `vx.y.z`, pushes the branch and tag, and waits for
the publish workflow. Re-run it after a failed workflow; do not bump the version again.

The version string is informational: the extensions interoperate by the RPC protocol integer, so a
newer workspace extension may talk to an older local host. Do not hand-edit one extension's version;
that would leave the two manifests mismatched and `version:bump`, `release:publish` and `reinstall`
would refuse to run.

## Documents

The docs site is VitePress. Run it locally:

```sh
cd docs
npm install
npm run dev
```

The site root is English; `/zh/` is Chinese. `docs/internal/` is excluded from the build.

## Contributing

See [CONTRIBUTING.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CONTRIBUTING.md)
for the development setup, test expectations and documentation style.

## Next

- [Models](/guide/models) — providers and the local host
- [Graphs](/guide/graphs) — the turn loop
- [Reference: settings](/reference/settings)
- [Extending](/guide/extend)
- [GitHub repository](https://github.com/zeroDtree/comonad-vscode-extension)
