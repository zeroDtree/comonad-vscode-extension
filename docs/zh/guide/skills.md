# Skill

Skill 是一个带 `SKILL.md` 的文件夹：frontmatter 是元数据，正文是工作流说明，旁边可以放资源。Comonad
原样读取 [Agent Skills](https://agentskills.io/specification) 格式，为 Claude、Codex、Copilot 写的
skill 可以直接加载，不需要任何 Comonad 专属字段。

提示里只有 skill 的名字和描述。正文在消息带着 skill pill（从 `$` 补全选中的 `$name`）的那一轮注入，或在
模型调用 `skill` 工具时返回，资源在任务需要时由 `read_file` 读取。发现和加载都不执行任何东西。

## 目录

skill 是下列根目录的直接子文件夹，文件夹名就是它的 `name`：

| 来源 | 项目根 | 用户根 |
| --- | --- | --- |
| `comonad` | `.comonad/skills/` | `~/.comonad/skills/` |
| `claude` | `.claude/skills/` | `~/.claude/skills/` |
| `codex` | `.agents/skills/` | `~/.agents/skills/` |
| `copilot` | `.github/skills/` | `~/.copilot/skills/` |

- 项目根属于当前工作区，只在受信任时读取；用户根始终读取。`comonad` 的两个根是 Comonad 自己的目录，
  其余六个属于其他 harness，这里只读。
- 只扫描当前工作区根，不向上找父目录，也不扫 monorepo 根。
- `SKILL.md` 必须直接在 skill 文件夹内；嵌套更深的 skill 不会被发现。
- 符号链接目录按 realpath 去重；遍历资源时不跟随 symlink。
- 任一目录下的改动会在短暂去抖后生效，不需要 Reload Window。

## SKILL.md

```markdown
---
name: pdf-processing
description: Extract text and tables from PDFs. Use when a task needs a PDF's contents.
---

# PDF processing

1. Run `scripts/extract.py <file>` and read what it prints.
2. Read `references/FORMS.md` when the PDF has form fields.
```

```
.claude/skills/pdf-processing/
  SKILL.md
  references/FORMS.md
  scripts/extract.py
```

| 字段 | 处理 |
| --- | --- |
| `name` | 必填。1–64 个字符，匹配 `^[a-z0-9]+(-[a-z0-9]+)*$`，且等于文件夹名。否则记 issue，不加载 |
| `description` | 必填，1–1024 个字符。在索引中折叠为一行并截断到 240 字符 |
| `license`、`compatibility`、`metadata` | 解析并保留，不解释执行 |
| `allowed-tools` | 仅作兼容信息，不产生任何授权。见[安全](#安全) |
| `argument-hint` | skill 参数的提示文本，随元数据展示 |
| `user-invocable` | 默认 `true`。`false` 时不出现在 `$` 补全与 `/skills`，没有 pick 能运行它；模型仍可加载 |
| `disable-model-invocation` | 默认 `false`。`true` 时不出现在提示索引，`skill` 工具拒绝加载；用户的 pick 仍可运行 |
| `context` | v1 不支持 `fork`；按 inline 运行，工具输出会说明这一点 |
| 其他字段 | 保留在原始 frontmatter 中，忽略 |

正文是 frontmatter 之后的 Markdown。规范建议少于 500 行或约 5k token；硬上限是 256 KB，超出记
issue 并排除。frontmatter 按 YAML 解析，`description: >` 和嵌套 map 都能用；v1 中只有 `SKILL.md`
使用这个解析器。

`references/`、`scripts/`、`assets/` 是约定，其他相对路径同样可用。加载 skill 只返回清单（相对路径
加字节数），不返回文件内容；遍历深度 ≤2、最多 200 项，跳过 `SKILL.md`、`.git`、`node_modules` 和
隐藏文件。

## 三级加载

1. **发现。** 扫描所有生效的根，读取每个 `SKILL.md`（frontmatter 与正文）并计算 `sha256`。其他文件
   不读，也不执行任何东西。
2. **元数据索引。** 系统提示的 Skills 块每个 skill 一行。行是 `name — description`；同名存在于多个
   来源时带来源，写作 `source:name — description`：

   ```text
   - pdf-processing — Extract text and tables from PDFs. Use when a task needs a PDF's contents.
   - claude:figures — Render charts from CSV files.
   - comonad:figures — Render a chart from a workspace table.
   ```

   该块的预算是 4,000 字符。放不下时降级为纯名字，并在最后一行提示用 `skill({query})` 搜索；描述不会
   被截成半行。没有有效 skill 时整块省略。进入提示的只有名字和描述，正文永远不进。
3. **加载。** `skill({ "name": "claude:pdf-processing" })` 返回正文、skill 的根路径、`sha256` 和
   资源清单。模型只在任务需要时用 `read_file` 读某个资源，照常经过路径守卫和沙箱。用户选中的 `$name`
   pill 不经工具拿到同一份正文，见[使用](#使用)。

## 身份与覆盖

- 规范 id 是 `source:name`，例如 `claude:pdf-processing`。
- 同一 source 内，workspace 的 skill 覆盖同名的 user skill。
- 不同 source 可以同名：两者并存，索引中带来源以区分。
- 裸名只在全局唯一时可用；有歧义时 `skill` 工具列出候选、不自动选，裸名 pill 只有在恰好一个候选是
  user-invocable 时才加载。
- 校验失败的 skill 不会出现在列表或加载中，但会作为 issue 报告，而不是静默跳过。

设置里的 `skills` 只门控提示索引；`$` 补全的 pick 和 `skill` 工具不依赖它。要彻底关闭，在 `cordis.yml`
中关掉 `tools-skill` 或 `catalog` 行。

## 使用

用户通过 `$` 补全选中 skill 来运行它：pick 把 **pill**（胶囊）写进消息——`$name`，名字出现在多个
来源时是 `$source:name`——只有 pill 才会加载 skill。手输或粘贴的 `$name` 是纯文本：不加载正文、
不产生任何提示，也不会点名触发 skill。模型仍可在任务明显命中某个 skill 的 description 时自行用
`skill` 工具加载——这与 `$name` 文本无关。

| 规则 | 行为 |
| --- | --- |
| 多个 pill | 一条消息可以带任意多个 skill pill，全部加载 |
| 作用域 | pill 只在当轮生效；下一轮要消息再次带上该 pill 才会再加载 |
| 注入 | 消息原文原样保留，skill 的 `SKILL.md` 正文以 `<skill>` 片段随该轮注入，其后是固定指导声明和覆盖消息的 `## Task` 标题 |
| 纯文本 | 手输或粘贴的 `$name` 是纯文本：不加载正文、不产生提示，不猜测、不改写原文 |
| 不是提及 | 只有 pick 产生的 pill 才是提及；文本里的 `$name` 不是提及，什么都不加载 |
| 门控 | `user-invocable: false` 不出现在 `$` 补全、选不中，落在它身上的 pill 会被拒绝并提示，留给模型，模型仍可加载；`disable-model-invocation: true` 可被 pick 运行，而 `skill` 工具仍拒绝 |

输入区里敲 `$` 会弹出 skill 补全，与 `@` 引用选择器、`/` 命令选择器并列。列表显示 skill 的完整名字，
不截断，悬停一行可以看到它的描述。选中补全会把提及写成 **pill**（胶囊），和 `@` 引用的 pill 是同一
种，写在你输入的位置：`$name`；名字出现在多个来源时是 `$source:name`。Enter 或 Tab 把高亮行补成
pill；手输全名后按 Enter 会把提及补成 pill（再按 Enter 发送）。全角 `＄` 同样打开补全。

pill 是文本中的一个整体：Backspace 或 Delete 一次删掉整个 pill，光标不会落进它里面。skill pill 和
`@` 引用 pill 可以在同一条消息里混用；每条消息最多 20 个，skill 与引用共用这个上限。只有选中补全
才会产生 pill：手输或粘贴的 `$name` 是普通文本——粘贴的记号不是 pick——普通文本不加载任何 skill。
消息发送后，气泡里的提及渲染成同样的 pill，重新打开会话后仍然保留；点击 skill pill 会打开该
skill 的 `SKILL.md`。还在输入框里的 pill 同样可点击跳转：点击即打开对应目标——`$` skill pill 打开该
skill 的 `SKILL.md`——只有文件夹 pill 仅落光标。

裸名存在于多个来源时，只有恰好一个候选是 user-invocable 才会加载；否则保留原文并提示候选——按 id
选中，如 `$claude:demo`。

纯文本从不按 `$name` 解析，所以自定义命令的 `$ARGUMENTS` 占位符保持自己的含义。每个加载了 skill 的
pick 写一条 `kind: "skill"` 审计记录，`via: "mention"`。

`/skills` 只浏览：列出可被你选中的 skill（含来源与作用域），`/skills <name>` 显示单个 skill 的元数据
与文件路径，不启动回合。skill 只通过 pick 产生的 pill 运行。

`skill` 工具是模型侧：

| 参数 | 结果 |
| --- | --- |
| `{ "name": "comonad:pdf-processing" }` | 加载一个 skill。裸名只在唯一时解析；有歧义则返回候选 |
| `{ "query": "pdf" }` | 在 name 和 description 上做大小写不敏感的子串搜索，最多 20 条 |
| `{}` | 列出模型可加载的全部 skill |

未知、无效、被 `disable-model-invocation` 禁用或有歧义的名字是各自不同的错误，并列出可用或候选
skill，不做猜测。

## 安全

- **信任。** 项目 skill 只在受信任的工作区加载；用户根是你自己的文件。
- **指导，不是权限。** skill 正文按工作流指导注入，并附固定声明；它不改变系统约束、能力、审批策略或
  沙箱。要求你绕过它们的 skill 一律不要遵从。
- **`allowed-tools` 永远不是授权。** 它只作为兼容信息展示；一轮能运行什么仍由 work mode、capability、
  用户规则和审批决定。
- **发现不执行。** 读 `SKILL.md` 不会启动任何脚本。脚本只能走普通 shell 工具，因此要经过 capability、
  审批和沙箱。shell 在工作区（或配置的 `workingDirectory`）中运行，用户级脚本需要绝对路径。
- **资源不越出 skill。** 清单遍历跳过 symlink 与隐藏目录，真正的读取走与其他文件相同的路径守卫。
- **输入有界。** `SKILL.md` 上限 256 KB，YAML alias 受限，超大或恶意文件会被拒绝而不是解析。
- **审计。** 每次加载写一条 `kind: "skill"` 记录，含 id、source、scope、路径、hash 和触发方式
  （工具加载是 `tool`，用户 pick 是 `mention`），工具结果也会带上 hash。见[决策轨迹](/zh/guide/audit)。

已知限制：`workspace-read` 沙箱模式下，`read_file` 不能读工作区之外，因此 `~/.claude/skills/...`
这类用户级 skill 的资源会被拒绝。把 skill 复制进 `.comonad/skills`，或切换沙箱模式。见
[安全](/zh/guide/safety#_6-sandbox-mode)。

## 验证

1. 在 `.claude/skills/demo/SKILL.md` 写 `description: >` 和 `references/notes.md`，Reload Window。
2. `/skills` 列出 `claude:demo`；`/skills demo` 显示元数据与路径；输入 `$demo` 按 Enter 补成
   `$demo` pill，在旁边写 `summarize the notes` 发送，注入正文并运行回合。
3. 手输 `$demo` 或粘贴含 `$skill` 的文本：原文照发——不提示、不注入。
4. Comonad 存储下的审计日志（`audit/<day>.jsonl`）出现 `kind: "skill"` 记录，含 id、路径、hash 与
   `via: "mention"`。
5. 再加 `.comonad/skills/demo`：两者并存，`$` 补全写成 `$claude:demo` / `$comonad:demo`，裸名
   `$demo` pill 会被判为歧义并提示候选。
6. `name` 与目录名不一致的 `SKILL.md` 成为 issue：不出现在提示与列表中，工具会报告。
7. 未受信任的工作区：项目根隐藏，只剩用户级 skill。
8. `disable-model-invocation: true`：提示索引不列出，`skill` 工具拒绝，pick `$demo` 仍可运行。
9. 关掉 `tools-skill` 行：工具消失；关掉 `catalog` 行：索引、工具与 `$` 补全一起消失。

## v1 的非目标

- 不做 Marketplace、安装、Import/Export 或双向同步；不做 Agent Plugin 包、MCP Skills 或 VS Code
  `chatSkills` 贡献点。
- `context: fork` 不映射到子代理；这类 skill 按 inline 运行并给出提示。
- 不做 skill 组合 DAG 或工作流文件：skill 可以建议任务，编排仍归 `task_graph`。
- 搜索是子串匹配；不做 embedding、BM25，也不做自动评测。
- 不做内容寻址快照与单独的活动面板；身份是 `id + path + sha256 + audit`。
- 不做 `comonad.yaml`，Settings 里也没有来源开关：四个根固定。

## 下一步

- [命令](/zh/reference/commands) —— `/skills` 与其他 slash 命令
- [工具](/zh/reference/tools) —— 目录中的 `skill` 工具
- [扩展](/zh/guide/extend) —— skill 与规则、子 Agent、命令的位置
- [安全](/zh/guide/safety) —— 加载后的 skill 仍然不能做什么
