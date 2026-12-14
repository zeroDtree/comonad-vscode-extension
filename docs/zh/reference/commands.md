# 命令

在输入区输入 slash 命令，或从命令面板运行对应命令。`/help` 会列出当前注册的命令，包括插件命令。

## 核心命令

| 命令 | 用途 |
| --- | --- |
| `/help` | 列出命令 |
| `/review [focus]` | 只读审查待处理变更 |
| `/summarize [notes] [--rebuild]` | 扩展模型上下文摘要；`--rebuild` 从完整聊天重写（`/compress`、`/compact`） |
| `/clear`、`/new` | 新建会话 |
| `/fork` | Fork 当前会话并继续探索 |
| `/context` | 窗口、预算拆分与上次请求用量 |
| `/status` | Work mode、审批策略、Sandbox mode、模型、工作区与用量 |
| `/cost` | 今天与会话的 token 用量 |
| `/permissions` | 能力与完整策略：用户规则、审批策略和 Sandbox mode |
| `/clean [--all] [--dry-run]` | 清理过期会话 scratch；`--all` 忽略保留期，`--dry-run` 只报告 |
| `/audit [call_id]` | 最近终态事件，或某个工具调用的授权路径 |
| `/model` | 切换当前模型 |
| `/continue` | 续写最后一条消息 |
| `/impersonate` | 替你写下一句话 |
| `/swipe` | 为最后一条回复生成另一版 |
| `/regenerate` | 重新生成最后一条回复 |
| `/quiet [text]` | 生成回复但不写入转录；回复以可复制的历史卡片保存在聊天内，附带思考过程、只读工具调用与工具图片，每张可单独关闭，刷新后仍在 |
| `/init` | 创建 `COMONAD.md` 项目指令文件 |
| `/export` | 把会话导出为 Markdown |
| `/resume` | 恢复挂起（等待审批）的回合 |
| `/skills [name]` | 浏览 skill：列出可提及的，或查看单个的元数据 |

## Skill

`/skills` 只做浏览：列出可被你提及的 skill 及其来源与作用域，`/skills <name>` 显示单个 skill 的
元数据与文件路径，不启动回合。skill 只通过普通消息里的 `$name` 提及运行——`$demo summarize the notes`
把 skill 的说明注入该轮并启动回合。一条消息可以提及多个 skill，全部生效；提及只在当轮有效，下一轮
需要再次提及。未命中的 `$name` 保留原文并给出提示。同名存在于多个来源时按提示用 id 提及；
`user-invocable: false` 不能被提及，留给模型。每个提及的 skill 以 `via: "mention"` 记入审计。输入区
敲 `$` 会弹出 skill 补全。见 [Skill](/zh/guide/skills)。

## 自定义命令

自定义命令是 `.comonad/commands/*.md` 下的 Markdown 文件。可选 frontmatter：

```markdown
---
description: Explain a file
argument-hint: <path>
allowed-tools: read_file
model: deepseek-flash
---

Read `$ARGUMENTS` and explain what it does.
```

- `$ARGUMENTS` 替换为命令参数。命令参数里不扫描 skill 提及，`$ARGUMENTS` 等 `$` 占位符保持自己的
  含义。
- `` !`shell` `` 运行 shell 命令并插入输出。
- `@` 引用使用与输入区相同的解析器（文件、文件夹、符号和行范围）。
- `allowed-tools` 限制本轮工具；`description` 与 `argument-hint` 显示在 `/help`。

## 下一步

- [聊天](/zh/guide/chat) —— 输入区与生成菜单
- [安全](/zh/guide/safety) —— 命令所在回合能做什么
