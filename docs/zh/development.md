# 架构与开发

Comonad 是一个 pnpm monorepo，包含两个 VS Code 扩展。workspace 扩展是一棵
[Cordis](https://github.com/cordiverse/cordis) 插件树：`packages/comonad/src/app.ts` 负责组装，
`packages/comonad/src/main.ts` 创建根上下文并挂载应用。停用时会 dispose 根 fiber，所有注册随所属
插件撤销。`comonad-local` 在本地 UI 扩展宿主运行，通过 `model.*` RPC 为 workspace 扩展提供本地模型。

```mermaid
flowchart TB
  Main["main.ts<br/>activate · dispose"] --> App["app.ts<br/>插件树"]
  App --> Host["host · log · settings<br/>内置"]
  App --> Agent["agent<br/>图 · 策略 · hooks · usage"]
  App --> Tools["tools<br/>fs · shell · plan · web · vscode"]
  App --> Local["本地 ModelHost<br/>comonad-local"]
  App --> Remote["远程 ModelHost<br/>ModelRuntime + providers"]
  App --> UI["ui<br/>chat · participant · settings · views"]
  App --> Checkpoints["checkpoints<br/>journal · review"]
  Agent --> Tools
  Agent --> Local
  Agent --> Remote
  UI --> Agent
```

## 关键接缝

- **Surface 通过类型化事件与 agent 通信。** surface 调用 `ctx.agent.runTurn({ surface })`，并渲染属于
  自己 surface id 的 `agent/*` 事件。`approval/request` 是 Cordis waterfall：每个 surface 回答自己的
  回合，命令面板提供模态回退。`question/request` 对 `ask_user` 采用同样的形状；没有 surface 认领时，
  原生 host 是默认回退。
- **工具是插件 effect。** `ctx.tools.register(spec)` 附着在调用插件的生命周期上。MCP 为每个服务器挂载
  一个子插件。
- **单一回合管线。** UI 从不组装提示词；`ctx.agent` 拥有图循环、策略门控、hooks、usage 和子代理，并把
  一切镜像到审计日志。
- **文件写入经 `ctx.edit`。** 日志行加载时，写入会经过它，所以日志能看到每次写入，而 agent 不需要知道
  日志的存在。

## 源码布局

```text
packages/
  comonad/          workspace 扩展：agent、工具、UI、session
    src/
      main.ts       activate/deactivate
      app.ts        插件树
      host.ts       VS Code Host 契约
      lib/          纯领域：policy、subagent、trace、graph、sandbox、prompt、diff、references
      services/     Cordis 服务：agent、tools、decisions、model、sessions、checkpoints、mcp、hooks…
      tools/        工具插件
      ui/           聊天面板、participant、设置、视图、命令
      plugins/      配置/信任变化时重载目录与 MCP 的 watcher
  comonad-local/    UI 扩展：本地 provider 设置、SecretStorage、本地 ModelHost、model.* RPC
  protocol/         @comonad/protocol：版本化 model.* RPC 契约
  model-host/       @comonad/model-host：共享 catalog/runtime 适配层
  comonad-model/    @comonad/model：provider/protocol/runtime/transport
  comonad-plugin-*  随 workspace 扩展发布的插件包
```

## 构建与测试

```sh
pnpm install
pnpm --filter comonad watch        # 类型检查 + watch 打包
pnpm -r check-types
pnpm -r lint
pnpm --filter comonad compile-tests && pnpm --filter comonad exec mocha --ui tdd out/test/extension.test.js
pnpm test                          # 先构建共享模型包，再跑全部测试
pnpm package                       # 先构建共享包，再对各个 package 做生产构建
pnpm --filter comonad test:pair
pnpm build                         # 全部 package
```

`pnpm test` 会先构建 `@comonad/model`、`@comonad/protocol` 和 `@comonad/model-host`，所以 clean
checkout 不需要额外先跑 `pnpm build`。

esbuild 把扩展打成单个 CJS 文件；测试包用同样方式构建，所以快速套件在无头 Cordis 上下文和假 Host
（`packages/comonad/src/test/harness.ts`）上运行真实服务。测试覆盖策略门控、规则语法、图解析/编译/挂起、frontmatter、
路径防护、diff、会话持久化、日志以及 Cordis 内核本身。

## 插件包

两个包作为插件随 bundle 发布：

- `packages/comonad-plugin-math` —— KaTeX、样式与字体。
- `packages/comonad-plugin-pdf` —— PDF 文本提取。

每个都通过 `pnpm --filter comonad build:plugins`（包含在 workspace 扩展构建中）构建为独立 bundle。
插件按名字引用宿主共享词汇（`@comonad/*`），并以一个文件夹发布。

## 发布

版本准备与发布是分开的：

```sh
pnpm version:bump patch --notes "Add the new tool; fix the parser"
# review the release commit
pnpm release:publish
```

`version:bump` 更新 `packages/comonad/package.json`、`packages/comonad-local/package.json`、根 package
和 extension pack，同步 README/docs 中的版本化 VSIX 名称，更新 `CHANGELOG.md`，并提交
`release: x.y.z`。它要求这四个版本事先一致，并把它们一起推进，因此 workspace 扩展和它的本地宿主
永远同版本。它不 build、不 tag、不 push。

`release:publish` 读取当前版本，校验四个版本字段和版本化安装片段，运行 `pnpm package`，创建
`vx.y.z`，推送分支和 tag，并等待发布 workflow。workflow 失败后直接重跑它；不要再次 bump 版本。

版本字符串只用于展示：两个扩展通过 RPC protocol 整数互通，较新的 workspace 扩展可以与较旧的本地
宿主配合。不要手改单个扩展的版本——两个 manifest 会不一致，`version:bump`、`release:publish` 和
`reinstall` 都会拒绝运行。

## 文档

文档站是 VitePress。本地运行：

```sh
cd docs
npm install
npm run dev
```

站点根是英文，`/zh/` 是中文。`docs/internal/` 不会构建。

## 贡献

开发环境、测试要求和文档风格见
[CONTRIBUTING.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/CONTRIBUTING.md)。

## 下一步

- [模型](/zh/guide/models) — provider 与本地宿主
- [图](/zh/guide/graphs) — 回合循环
- [参考：设置](/zh/reference/settings)
- [扩展](/zh/guide/extend)
- [GitHub 仓库](https://github.com/zeroDtree/comonad-vscode-extension)
