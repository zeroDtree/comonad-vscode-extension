# 图

回合的内层循环是一张编译后的 Mermaid 图：模型调用、策略闸门、审批挂起、工具步骤以及它们之间的
路由。

本页讲的是这张回合图。
它不是编排器的任务 DAG，也不是计划文件。
见[编排](/zh/guide/orchestration)。

源文件存放在 `graph` 设置中；空值使用内置的 `agent` 循环。
在 Comonad 的 **Settings** 面板改，或改 `~/.comonad/settings.json` 与
`<workspace>/.comonad/settings.json`。
一个源文件可以包含多个命名图：

```mermaid
%% default: agent

%% graph: agent
flowchart LR
  %% start: llm
  llm["llm.complete"] -->|route: agent.after-llm| calls["agent.calls"]
  llm -->|route: agent.after-llm| End
  calls --> gate["agent.gate"]
  gate -->|route: agent.gate| tools["agent.tools"]
  gate -->|route: agent.gate| approval["agent.approval"]
  gate -->|route: agent.gate| reject["agent.reject"]
  approval --> gate
  tools --> llm
  reject --> llm
```

`%% graph: id` 命名一个图，`%% default: id` 指定回合默认使用的图，`%% soft node: instruct` 让模型
选择目标。每个回合只运行默认图；其它命名图仍可供插件通过 `ctx.graphs.get(id)` 使用。

编排器的 `task_graph`、`delegate`、`task_status`、`resume` 是这个循环里的普通工具；任务编排不增加图节点。
一次 `delegate` 会用同一张默认图，在各自的隐藏会话里启动每个子级，因此子级同样经过闸门、授权、审批、沙箱和轨迹层。
任务图是编排器的执行状态，与工具执行图以及独立的计划文件都不是同一个东西。

## Graph、Policy 与 Executor

- **Graph** 驱动回合。`agent.calls` 开始一个工具批次，`agent.gate` 把策略结果映射成路由；
  `End` 只能从模型节点到达，因此回合总以模型回合收尾。
- **Policy** 是纯决策：对一个批次返回 `allow`、`confirm` 或 `reject`，并为每条调用给出 trace；
  它不认识节点或路由。
- **Executor**（`agent.tools` 与 `ctx.tools.invoke`）在任何工具体运行前核验 GATE 签发的单次
  `ToolAuthorization`。`agent.tools` 只有一个前驱 `agent.gate`；绕过闸门的自定义图会让调用不带
  授权地到达 Executor，从而被拒绝。
- `agent.approval` 挂起回合，恢复后回到 `agent.gate` 重新决策：策略拒绝或用户拒绝优先，审批通过
  则把 `confirm` 解析为 `allow`。

## 配置

在 User（`~/.comonad/settings.json`）或 Workspace（`<workspace>/.comonad/settings.json`）设置文件中
设置 `graph` 为 Mermaid 源文件。空值使用内置循环；无法解析或编译的源文件会被记录，并回退到内置循环。
`budget` 中的四个原生上限（turns、tools、tokens、墙钟毫秒）限制整个回合；图引擎另有一个
内部节点安全阀，防止自定义循环无限运行。插件通过 `ctx.graphs` 注册 node 实现和 route，因此自定义图
可以使用已加载插件提供的任何实现。

## 节点

| 节点 | 作用 |
| --- | --- |
| `llm.complete` | 一次模型调用 |
| `agent.calls` | 开始一个工具批次 |
| `agent.gate` | 把策略结果映射成路由 |
| `agent.tools` | 运行已授权的工具 |
| `agent.approval` | 挂起直到调用被回答 |
| `agent.reject` | 记录被拒绝的批次并回到模型 |
| `End` | 只能从模型节点到达 |

## 插件

Graph 是 `cordis.yml` 里的一个 row。关掉 **graph** 会让 agent 失去执行引擎，Plugins 标签页会显示
这条依赖。

## 下一步

- [编排](/zh/guide/orchestration) — 与本回合图不同的任务 DAG
- [安全](/zh/guide/safety) — 闸门评估的策略
- [设置](/zh/reference/settings#图) — `graph` 键
