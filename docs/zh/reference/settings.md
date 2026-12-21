# 设置

设置保存在 Comonad 自己的文件中，而不是 VS Code 配置里：

| 作用域 | 存储位置 | 含义 |
| --- | --- | --- |
| **User** | `~/.comonad/settings.json` | 所有工作区的默认值 |
| **Workspace** | `<workspace>/.comonad/settings.json` | 仅当前工作区；provider 条目按 id 覆盖用户层 |
| **Session** | 当前聊天记录（`sessions/<id>.json`） | 仅当前聊天；在 User/Workspace 之上的稀疏覆盖 |

Settings 面板顶部的 Scope 选择器决定保存写入哪个层；打开面板时，若有已打开且受信任的工作区文件夹，
默认选中 **Workspace**，否则选中 **User**。标量键按 **User → Workspace → Session** 的顺序解析；
Session 值只在当前聊天明确覆盖该键时存在。键在文件中不带前缀（用 `model`，而不是 `comonad.model`）。

**Session scope 只用于聊天行为相关设置**：`model`、`reasoningEffort`、`contextWindow`、
`contextForm`、`mode`、`approval`、`dangerousCommands`、`approvalResponse`、`network`、
`sandboxMode`、`workingDirectory`、`commandTimeout`、`commandTimeoutOverride`、`denyReadPaths`、
`planDirectory`、`budget`、`permissions`、`compactionHeadroom`、`compactionRetainPercent`。
Providers、MCP servers、Tools、Prompts、Subagents、Plugins 等机器/工作区级资源仍只支持
User/Workspace；在 Session scope 下 Settings 面板会禁用这些页签。

Provider 条目是例外：它们按 id 分层叠加。生效列表先取 user 层，再取 workspace 层；workspace 的同 id
条目原地覆盖，新 id 追加。`null` 表示在该 scope 禁用这个 provider。**没有内置 provider**：两层都为空时
就没有可运行的模型，必须先添加一个。Advanced JSON 编辑的是当前 scope 的原始层，不是生效列表；`{}`
表示该层没有 override。

聊天输入区里的选择——**Model**、**Reasoning**、**Context window**，以及 **Mode**、**Tool approval**、
**Sandbox** 三个策略胶囊（包括计划卡片的 **Build**）——默认写入当前聊天的 **Session** 层。
新聊天从 User/Workspace 的值开始；Fork 会复制源聊天的 Session 值。Add Provider、key/env 控件仍写
当前 Settings 选中的 scope，因为 provider 是共享资源。因此不同项目的两个窗口各自保留自己的选择。
多根工作区使用第一个文件夹。要清除当前聊天的所有覆盖，使用 Session scope 中的 **Reset chat**。

工作区文件只在受信任的工作区中读取和写入。Model、显示与策略标签页的控件即时保存；运行中的回合保持
它开始时的策略，所以改动从下一条消息开始生效。工具声明按会话稳定：切换 Work mode 只改变运行时授权
与 mode 说明，不改变请求里的工具定义或 system prompt，因此不会产生新的 prompt-cache 前缀。

本页列出你最可能修改的键。Settings 面板为每个控件提供说明；JSON 文件使用相同的键名。

## 模型

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `model` | `auto` | `auto` 优先 key-ready 的本地 provider，其次远程 provider；也可写 scoped ref：`local/<provider>[:<model>]` / `remote/<provider>[:<model>]`。裸 `provider[:model]` 表示远程 host。没有 provider 时 `auto` 不可运行 |
| `providers` | `{}` | **远程 host** 的 provider：`{ "deepseek": { "base": "…", "model": "deepseek-flash" } }`。workspace map 是按 id 的 override；`null` 在该 scope 禁用。`keyEnv`（`null` 表示清除）、`keySource`、路径、请求头、选项、重试与 `fallback` 链都在条目上。`"wire"` 钉死 provider 的某个 API family（自定义网关用）；否则由模型 catalog 的 family 选择——OpenCode Go 的 `claude-*` 因此走 Messages API。`"timeouts": { "connectMs", "idleMs", "progressMs" }` 覆盖存活时钟。OpenCode Go 添加时预填 `https://opencode.ai`，读取 `OPENCODE_API_KEY`。Key 按 endpoint 存储：workspace key 覆盖同 endpoint 的 user key；workspace 没有 key 时回退 user key。本地 provider 使用下面的独立文件。见[聊天](/zh/guide/chat) |
| `modelRoutes` | 无 | 按用途的模型覆盖（`{compaction, softRoute, hook, dangerReview}`，每项为 scoped ref 或 `auto`）。`local/...` route 走本地 host；缺省使用聊天自己的模型 |
| `reasoningEffort` | `auto` | 思考强度：`auto`、`none`（Off），或模型目录条目声明的任意档位（`minimal`…`max`）；超出梯子的选择会被裁到最近一档，输入区显示裁剪结果（`Max → High`） |
| `contextWindow` | `0` | 覆盖模型输入窗口；`0` 使用提供商。输入区的菜单提供模型声明的窗口以及它以下的固定档位 |

> 在会话中途修改这个值（或某个 provider 的 `thinkingDisplay`）会让端点的 prompt cache 在下一轮
> 失效——换深度就要付一次 cache write。

### 模型事实从哪来

上下文窗口、输出上限、思考档位**不是在客户端手抄一份**，只要端点自己发布就用端点的。三层按**字段**合并，优先级从高到低：

1. `providers.<id>.models.<model>` —— 你在条目上写的覆盖。
2. 端点的模型列表 —— Anthropic 的 `/v1/models` 会返回窗口、输出上限、effort 档位和 thinking 类型；Gemini 的返回两个上限。
3. provider 定义里的内置表 —— 兜底，只补列表没说到的部分（以及压根不提供列表的端点）。

**缺失的字段等于"没说"**：端点只写了"支持思考"，不会抹掉表里列出的档位。端点与表不一致时端点优先，并把差异写进 `Comonad` 输出通道，而不是悄悄吞掉。两边都没描述过的模型没有事实——输入区这时显示文档里的回退窗口和本版本认识的档位，绝不编造数字。

旧版 `profiles` 数组和旧 per-profile key id 不会被读取或迁移；provider 条目只来自 `providers`，key 按 endpoint 存储。

本地 Provider 由 **Comonad Local** 在你自己电脑上的 `~/.comonad-local/settings.json` 配置，不出现在远程 settings 中。模型引用带 scope：
`local/<provider>[:<model>]` 或 `remote/<provider>[:<model>]`；裸 provider id 表示远程 host。

### Provider 预设

这些只是可选 definition：出现在 **Add provider** 中，添加后才产生 provider entry。

| Provider | Base URL | Key env | 说明 |
| --- | --- | --- | --- |
| GLM | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY`、`ZHIPUAI_API_KEY`、`GLM_API_KEY` | GLM-5.3/5.4 始终思考；`/models` 不可用时使用 catalog |
| Kimi | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY`、`KIMI_API_KEY` | 国际站 `https://api.moonshot.ai/v1`；两站 key 不通用 |
| MiMo | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` | Token Plan 使用地区 base，可在条目中覆盖 |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | 模型 ID 含 `/`，可能含 `:` 后缀；公共模型列表 |
| Qwen | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` | 也支持 workspace 地区 base；思考使用 `enable_thinking` |

## 上下文压缩

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `compactionHeadroom` | `20000` | 距窗口填满还剩这么多 token 时触发摘要；每次模型请求前都会检查。`0` 关闭主动压缩。上限为窗口的一半 |
| `compactionRetainPercent` | `10` | 摘要后按窗口百分比保留原文；最新回合始终保留 |

## 聊天显示

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `displayForm` | `rendered` | 整个转录的 `rendered`、`token` 或 `raw` |
| `contextForm` | `rendered` | 聊天回传给模型的内容 |
| `toolCard` | `collapsed` | 工具卡初始为 `collapsed`、`preview` 或 `open` |
| `autoCollapseProcess` | `false` | 已结束回合的思考与工具调用默认收起到正文上方的 **› Process** 锚点后 |
| `promptFoldLines` | `10` | 长提示词折叠后保留的行数；**Show more** 展开其余部分。范围 3–40 |
| `chatWindow` | `false` | 在独立浮动窗口中打开聊天 |

## 通知

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `questionNotification` | `true` | 提问等待回答且聊天面板关闭时，弹一条带 **Open Chat** 按钮的 VS Code 通知；无论是否通知，提问都会保持等待 |

## 策略与工作区

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `mode` | `sw` | Work mode：`chat`、`ro`、`sw`、`aw` 或 `plan`。模式是硬上限：有效能力集只能收窄它 |
| `approval` | `manual` | Tool approval policy：`manual`、`whitelist_accept`、`blacklist_reject`、`universal_accept`、`universal_reject` |
| `dangerousCommands` | `ask` | 危险命令确认的去向：`ask` 显示确认、`allow` 直接运行、`llm_review` 交给独立的一次性模型，模型拒绝或无法回答时回退给用户 |
| `approvalResponse` | `ask` | Approval response policy：`ask` 交给应答方并失败关闭；`never` 直接拒绝 |
| `network` | `false` | Network access policy：网络工具与 shell 内网络；回环仍可用 |
| `sandboxMode` | `workspace-write` | Sandbox mode：`workspace-read`（Workspace read）、`read-only`（Read only）、`workspace-write`（Workspace write）、`danger-full-access`（No sandbox） |
| `scratchCleanup` | `on-open` | 启动时清理过期会话 scratch（`on-open`），或只由 `/clean` / 设置按钮手动清理（`manual`） |
| `scratchRetainDays` | `7` | scratch 树闲置多少天后清理；`0` 表示清理所有过期树 |
| `workingDirectory` | 工作区根目录 | 文件与 shell 工具的工作目录 |
| `planDirectory` | `.comonad/plans` | 计划文件的工作区相对目录 |
| `allowFullAccess` | `true` | 提供 Unrestricted 预设 |
| `commandTimeout` | `60` | shell 超时回退值（秒） |
| `commandTimeoutOverride` | `false` | 始终使用该值，忽略模型选择的超时 |
| `budget` | `{turns:0, tools:0, tokens:0, milliseconds:0}` | 主 Agent 的四维原生硬预算；`0` 表示无限制 |
| `subagentBudget` | `{turns:24, tools:100, tokens:0, milliseconds:0}` | `subagentBudgetMode: custom` 下的子 Agent 预算；角色或任务只能收紧各维度 |
| `subagentBudgetMode` | `inherit` | `inherit` 复制主 Agent 的四维上限；`custom` 使用 `subagentBudget` |
| `filterSensitiveEnv` | `true` | 从命令环境中移除 key、token 与密码 |
| `permissions` | `{allow:[], ask:[], deny:[]}` | 用户规则；见[安全](/zh/guide/safety#_3-user-rule) |
| `subagents` | `{}` | 子角色的逐角色授权：`files`（可跟踪文件工具）与 `test`（`run_shell_test`）。默认值来自角色表：`coder`、`tester`、`data-analyst`、`scientist` 两者都有；`technical-writer` 只有 files；`math-researcher` 只有 test；其它内置角色默认只读。 |

## 图

| 键 | 默认 | 用途 |
| --- | --- | --- |
| `graph` | 内置 `agent` 图 | Graph 插件的多图 Mermaid 源；空值使用内置图。在 User 或 Workspace 设置文件中设置。 |

每个回合只运行默认图；命名图仍可供插件通过 `ctx.graphs.get(id)` 使用。详见[图](/zh/guide/graphs)。

## 子 Agent

`subagents` 覆盖角色的默认授权；默认值来自角色表，授权与角色不会互相矛盾：

```json
{
  "subagents": {
    "coder": { "files": true, "test": true },
    "tester": { "files": true, "test": true },
    "technical-writer": { "files": true },
    "my-writer": { "files": true }
  }
}
```

只读工具始终可用。只有 `files` 和 `test` 两种授权；`run_shell`、`start_shell`、`run_task` 和计划写入永远
不会授予子级。计划读工具（`list_plans`、`read_plan`）使用 `ro_plan`，仅在父级有效能力含它时可用。没有
`tools` 列表的自定义角色视为只读；复用内置 id 的自定义角色不继承内置默认授权。父级有效能力仍需包含该
能力。

委派继承父级有效策略并只能收紧，也继承父级的工具审批策略；审批应答固定为 `never`，任何需要询问的调用
都会被拒绝。因此写任务需要父策略自动放行写（`universal_accept`、`blacklist_reject` 或 allow 规则）；
否则请在主线程完成写。子会话保存完整有效策略、revision 和父会话。见
[安全](/zh/guide/safety#编排器与子-agent)与[编排](/zh/guide/orchestration)。

预算：每次运行有四个独立原生上限——`turns`（模型往返次数）、`tools`（工具调用次数）、`tokens`
（输入 + 输出 token）、`milliseconds`（墙钟毫秒）。`0` 表示无限制。`subagentBudgetMode` 默认
`inherit`：子代理复制主 Agent 当前的四维上限（不是剩余预算），忽略 `subagentBudget` 与角色预算；
任务预算仍可收紧。`custom` 下则按维度取 `subagentBudget`、角色预算、任务 `budget` 中最小的非零值。
任务预算只是上限：实质性工作应省略它，而不是抄角色默认值。任一维触顶后，运行停在消息边界，保留
partial transcript；子任务进入 `paused`。`resume` 用新的分段预算继续同一子会话，不消耗 attempt，且
新分段不能小于上一段（更小的维度会被抬高并报告）。因为 root 默认全 0，默认 `inherit` 下子代理也不限；
需要上限时给 root 设置有限值。见[设置](/zh/reference/settings#编排器与子-agent)。

## Skill

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `skills` | `true` | 在系统提示中放入 skill 元数据索引。它只门控索引：关掉后 `$name` 提及与 `skill` 工具仍然可用。要一并移除，在 `cordis.yml` 中关掉 `tools-skill` 或 `catalog` 行 |

四个 skill 根固定，没有逐来源开关。见 [Skill](/zh/guide/skills)。

## 检查点

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `checkpoints` | `true` | 记录 agent 写过的每个文件 |

日志是插件树里的一行；关掉它会连同审查命令一起移除。见[检查点](/zh/guide/checkpoints)。

## 审查

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `excludeComonadFromReview` | `true` | 工作区 `.comonad` 目录下的文件不出现在待处理列表、Review 标签页和 Keep All / Undo All 中。它们仍留在日志里保持待处理，关掉此开关即恢复；`Comonad: Review Changed File` 仍可显式打开单个文件。自定义到 `.comonad` 之外的 `planDirectory` 不会被隐藏 |

## 分词器

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `tokenizerDir` | 空 | 本地 tokenizer 目录（`src/tokenizers` 布局），用于随附的 tokenizer 文件；否则使用下载并缓存的 tokenizer |

Tokenizer 让上下文预算、压缩与 `/context` 的 token 计数保持精确。有公开 tokenizer 的模型会在首次使用时下载；OpenAI 系列使用 `tiktoken` 编码。

## 下一步

- [命令](/zh/reference/commands)
- [工具](/zh/reference/tools)
- [开发](/zh/development)
