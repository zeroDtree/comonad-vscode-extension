# 工具

每个工具都声明 **capability**、是否使用**网络**、是否需要**工作区**。注册表在模型看到它之前按这三项
过滤。在 **Settings → Tools** 可以关掉某个工具，或调整它的顺序。

## 目录

| 分组 | 工具 |
| --- | --- |
| 文件 | `list_dir`、`read_file`、`grep_files`、`write_file`、`edit_text` |
| Shell | `run_shell_readonly`、`run_shell_test`、`run_shell`、`start_shell`、`shell_output`、`stop_shell` |
| 计划 | `list_plans`、`read_plan`（`ro_plan`，仅 Plan 模式）、`write_plan`、`edit_plan`（`rw_plan`，仅 Plan 模式） |
| 待办 | `todo_write` |
| 数学 | `calculate`、`describe_numbers`、`percentile`、`convert_units` |
| Web | `fetch_url`、`web_search` |
| VS Code | `find_files`、`find_symbols`、`get_diagnostics`、`edit_ranges`、`git_diff`、`run_task` |
| 编排 | `task_graph`、`delegate`、`task_wait`、`task_status`、`task_report`、`task_cancel`、`resume`（仅编排器）、`message` |
| Agent | `ask_user`、`skill`、`memory` |
| MCP | 每个服务器暴露的 `server__tool` |

`todo_write` 是替换当前 session 的列表，不是追加。聊天 footer 会显示全部条目，并提供
**New list**，无需新建聊天即可开始新列表；重置在 reload 后仍然有效。一次调用最多只能有一个
`in_progress` 项；模型也被要求在新任务开始时替换旧列表。

`ask_user` 在 Comonad 面板内渲染内嵌问答卡：选项以按钮（单选）或复选框（多选）展示，卡片下方
始终提供文本框，用户可以直接输入答案代替选择，多选时也可以把输入的文字与勾选的选项一起提交。
`@comonad` 参与者和没有面板 surface 的回合改用 VS Code 的 quick pick 或输入框。面板 surface 的提问在没有已连接面板时会保持等待（turn 阻塞），重新打开面板后
重放卡片；除非关闭 `questionNotification`，否则会弹一条带 **Open Chat** 按钮的 VS Code 通知。

`read_file` 还可以读取 PNG、JPEG、WebP 和 GIF（单张最多 4 MiB），并作为图像内容交给模型。安装
**PDF documents** 插件后，它可以把 PDF 读成带页码的文本；用 `pages`（如 `"1-5"`）选择页范围。未安装
插件时返回安装提示，不会把字节当成 UTF-8 文本。`startLine` 与 `lines` 只读取文本文件的一段，不必装入其余内容。

`grep_files` 会跳过工作区忽略集合中的目录（`node_modules`、`.git`、构建产物）以及 `.gitignore`
匹配的路径。二进制文件和大于 1 MB 的文件会被跳过，并在结果末尾注明。默认命中上限是 `grepMaxHits`
（1000）；单次搜索可传 `max` 覆盖。截断结果以 `[...truncated at N hits]` 结束。

## 编排工具

只有根轮次能看到 `task_graph`、`delegate`、`task_wait`、`task_status`、`task_report`、
`task_cancel` 和 `resume`。
子级白名单永远排除它们。
`message` 由编排器和所有子级共享。

`delegate` 与 `resume` 派发后台工作并立即返回。
`task_wait` 是显式前台等待。
`task_cancel` 丢弃选定的 run。
聊天的 **Stop** 则是中断，保留转录并提供 **Resume**。

协议、验收规则和 Plan 模式上限见[编排](/zh/guide/orchestration)。
子级继承父策略并只能收紧，见[安全](/zh/guide/safety#编排器与子-agent)。

## Skills

`skill` 列出、搜索并加载工作区与 home 目录中发现的 [skill](/zh/guide/skills)。它是同一目录的模型侧
入口：用户用 `$name` 提及运行 skill，不经过这个工具。不带参数时列出模型可加载的全部 skill；`query`
在 name 与 description 上做大小写不敏感的子串匹配（最多 20 条）；`name` 加载一个，接受 `source:name`
或全局唯一的裸名。加载返回 `SKILL.md` 正文、skill 根路径、文件的 `sha256` 以及资源清单（相对路径与
字节数），不返回内容——内容按需用 `read_file` 读取。未知、无效、被 `disable-model-invocation` 禁用
或有歧义的名字会报错并列出候选，不做猜测；被禁用的会提示改用 `$name` 提及显式运行。每次加载写一条
`kind: "skill"` 审计记录，含 id、source、scope、路径、hash 与 `via: "tool"`。skill 里的
`allowed-tools` 只是兼容信息，不授予任何权限。见 [Skills](/zh/guide/skills)。

## Shell 工具

- `run_shell_readonly` 没有任何写权限，且需要 OS 沙箱；`run_shell` 遵循 Sandbox mode，在
  `workspace-write` 下可在工作区内写入，在 No sandbox（`danger-full-access`）下可写任意位置。
- `run_shell_test` 保持工作区其余部分只读，只写会话的短私有 scratch 树，暴露为 `COMONAD_SCRATCH`（且
  `TMPDIR`、`HOME`、`XDG_CACHE_HOME` 都指向其中）。并行测试因此不会共用构建或临时目录。它需要 OS 沙箱和允许写入的 Sandbox mode。
- 沙箱内的嵌套 Comonad 通过 extension host 的 capability broker 继续调用 shell。broker 从外层
  capability 派生 profile，拒绝更宽的请求（`BrokerCapabilityDenied`）；没有 broker 则返回
  `NestedSandboxUnsupported`。
- `start_shell` 启动长时间运行的命令；用 `shell_output` 读取，用 `stop_shell` 停止。
- 前台调用可带 `timeout`（秒），限制在 1–300。
- 有 OS 沙箱时，每个 shell 都在沙箱中运行。见[安全](/zh/guide/safety)。

## 后台任务

`start_shell` 任务没有超时。**Tasks** 视图列出它们，带输出预览和停止操作。停止回合不会停止后台任务。

## MCP

MCP 服务器在[设置文件](/zh/reference/settings#mcp)的 `mcpServers` 设置中配置。
每个服务器可设置 `capability`、`writeTools`、`exclude` 和逐工具 `overrides`。
工具以 `server__tool` 出现，并经过与内置工具相同的策略门控。
见[扩展](/zh/guide/extend#mcp)。

## 下一步

- [编排](/zh/guide/orchestration)
- [命令](/zh/reference/commands)
- [设置](/zh/reference/settings)
- [扩展](/zh/guide/extend)
