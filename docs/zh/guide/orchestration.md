# 编排

根轮次就是 **Orchestrator（编排器）**。任务简单时它直接回答；复杂时它记录任务图，把 ready 节点
委派给叶子子代理，读取结构化结果与独立验收结论，再整合交付。这里没有第二个模型循环：编排器就是现有
agent 循环外加四个工具。

```text
根轮次（Orchestrator）
  ├─ task_graph   记录或修订任务图
  ├─ delegate     执行 1..8 个 ready 节点；读写任务可并行
  ├─ task_status  任务板、ready 节点、拒绝原因、子会话、最近消息
  ├─ resume       用新的分段预算继续 paused 节点
  └─ message      共享协作邮箱（所有子代理也可用）
```

子代理是隐藏会话，拥有自己的策略快照。它永远拿不到编排工具，不能 spawn / fork，也不能询问用户；
被阻塞时返回 `status: "blocked"`。

## 任务图与计划文件

两个产物职责不同。

**任务图**是执行状态。`task_graph` 记录当前阶段的节点；运行时对它做版本化、派生验收子代理，并持久化在
根会话上。修订是声明式的：每次重发仍需要的全部节点。**Build plan** 会归档任务图，并在没有活动任务图的
情况下开始实现轮次，因此新的 `task_graph` 从版本 1 开始。

**计划文件**是持久的 Markdown 交付物。`write_plan` 创建或整体替换它，写到
`<planDirectory>/<根会话 id>/`，没有 Markdown 扩展名的名字会补上 `.md`；
`edit_plan` 用精确文本替换修订已有计划，并保持记录的名字不变，因此没有扩展名的旧计划仍可读可改。
计划卡负责预览——即使是旧的无扩展名文件，Preview 也会按 Markdown 渲染——**Build plan** 把内容交给下一轮。
文件在任务图归档后仍然存在，是用户构建时的事实来源。

Plan 会话是只读的，因为它的模式不授予 `rw`；其能力为 `ro`、`shell_ro`、`ro_plan`、`rw_plan`。
该阶段可以包含只读研究节点，并以计划文件作为交付物。

## 十四个角色

| 角色 | 能力 | 网络 | 方向 |
| --- | --- | --- | --- |
| `general-purpose` | `ro`、`shell_ro` | 关 | 没有明确专业归属的轻量只读任务 |
| `researcher` | `ro` | 开（仍受父开关约束） | 外部检索并引用来源 |
| `math-researcher` | `ro`、`shell_ro`、`shell_test` | 关 | 推导与数值验证（只写 scratch shell） |
| `explorer` | `ro`、`shell_ro` | 关 | 代码库搜索与调用路径梳理 |
| `planner` | `ro`、`ro_plan`、`shell_ro` | 关 | 实现计划；在报告中返回，不写计划文件 |
| `coder` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 通过受跟踪文件工具做聚焦实现 |
| `tester` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 测试设计与执行 |
| `reviewer` | `ro`、`ro_plan`、`shell_ro` | 关 | 按验收标准独立审查 |
| `debugger` | `ro`、`shell_ro` | 关 | 基于证据复现并定位故障 |
| `security-auditor` | `ro`、`shell_ro` | 关 | 威胁建模与漏洞审查 |
| `data-analyst` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 数据剖析、统计与可复现分析 |
| `scientist` | `ro`、`rw`、`shell_ro`、`shell_test` | 关 | 假设驱动的科学调查与实验设计 |
| `technical-writer` | `ro`、`rw`、`shell_ro` | 关 | 面向指定读者写准确文档 |
| `architect` | `ro`、`ro_plan`、`shell_ro` | 关 | 方案、接口、权衡与演进 |

角色的 `capabilities` 就是它的能力上限。父策略、任务级 filter 与子代理硬上限会继续收窄。`shell_test`
只写测试 scratch；有效能力含 `rw` 才算**写任务**。默认授权见[设置](/zh/reference/settings#编排器与子-agent)。

## 任务图

`task_graph` 接收目标与**完整的期望节点集**。每个节点包含：

- `id`、`title`、`role`；
- `objective`，可选 `inputs` / `outputs`；
- `writes`（工作区相对路径或 glob，用于协作与重叠警告）；
- 可选 `capabilities`（角色能力的子集）与 `network: false`；
- `dependsOn`（无环）、`acceptance`、`maxAttempts`、`maxResumes`、`budget`。

`budget` 是四维对象：`turns`（模型往返）、`tools`（工具调用）、`tokens`（输入 + 输出）、
`milliseconds`（墙钟）。`0` 表示无限制。默认 `subagentBudgetMode: inherit`：子代理复制主 Agent
当前的四维上限；`custom` 则使用 `subagentBudget` 并由角色预算收紧。任务预算在两种模式下都能进一步
收紧，但它只是上限：实质性工作应省略 `budget`，不要把角色行的默认数字抄进任务预算——上限过小只会让
worker 在汇报前就 pause。触顶时任务进入 `paused` 而不是 `rejected`：子会话与 transcript 保留，
`resume` 用新的分段预算继续，不消耗 attempt。resume 的分段预算不能小于上一段：更小的维度会被抬到
上一段的上限，并在工具结果中报告。

任务图是声明式的：每次修订都重发仍需要的全部节点。`running` / `verifying` 节点会阻止修订；`accepted`
节点保持不变，改定义会被拒绝；`rejected` / `paused` 节点改定义后回到 `pending` 并保留尝试次数，但
`resumes` 重置为 0——新定义重新获得完整的 resume 预算。如果尝试次数也已用尽，修订警告会说明，且
`delegate` 会拒绝，直到提高 `maxAttempts` 或换用新的节点 id。图默认最多 32 个节点、6 次重规划、
每节点 2 次尝试；`paused` 节点默认最多 resume 3 次。

## 委派

`delegate` 接收 1–8 个任务 id，只负责**派发**。任务必须 `pending` 且依赖全部 `accepted`。所有 run 都是
durable 后台任务：Stop 主 turn 不会杀死它们。主 Agent 写一句派发摘要后结束 turn，不等待、不轮询。子任务
完成或暂停时写入任务 inbox；聊天空闲且 `backgroundNotifications` 开启时，运行时会启动一个
`notification` turn 唤醒主 Agent，由它决定 resume、replan、cancel 或收尾。用户 prompt 始终优先，可抢占
notification turn。`task_wait` 只是显式前台等待，仅在用户要求等待或回答必须依赖结果时使用。全局
`subagentConcurrency`（默认 4）控制活跃子代理数，跨聊天公平排队。这条通知在聊天里是一张折叠卡片：
头部给出各状态计数与相对时间，展开是落定任务的列表；模型读到的正文不变。

worker 子代理一结束就立即记录结果——accepted、rejected、paused，或已排队验证者的 `verifying`——因此
Task Graph 能在同批其他 worker 仍在运行时先显示它的完成状态。验收按节点进行，worker settle 后立即启动，
不再等待整批：

1. `evidence` 标准由 worker 的 JSON envelope 判定。
2. `review` 标准派生一个**固定内置 `reviewer`** 子代理。
3. `command` 标准派生一个**固定内置 `tester`** 子代理，用只写 scratch 的测试 shell 执行原命令并报告
   退出码。

review 验收可并行，command 验收串行。验证者最终消息也是 JSON envelope。
envelope 按宽松方式读取：格式错误的 evidence 条目会被丢掉，过长列表会被裁剪（command 证据优先），
报告带警告接受；只有非 JSON 正文或无效的 `status`/`verdict` 才是致命错误。
仍不符合约定的报告会在同一子会话里得到**一轮修复**，并附上确切的校验错误；这不消耗节点 attempt。
每条 `acceptance` 必须使用任务的精确标准 id，一条标准一个条目。
运行时会按位置映射“数量相等且 id 全不相同”的列表并记录映射。
覆盖不全或数量不等是 `verification_unavailable` 拒绝——“工作未被判定”，不是检查失败。
验证者自报的 `verdict` 仅供参考，验收由每条标准的 `met` 重新计算；command 标准还要求精确命令字符串对应的 `exitCode: 0` 证据。

command 证据从子会话转录中采集：运行时把每次 `run_shell_test`/`run_shell_readonly`/`run_shell`
调用与真实 `exit_code` 配对，使用该退出码，而不是模型的转写。
`cd <copy> && <command>` 镜像包装仍匹配该标准。
只报告决定性的文件/搜索/笔记证据；命令以转录为准。

command 标准在只读工作区中运行，只有 scratch 树可写。优先选择能在该环境中通过的命令（no-emit 类型检查，
或缓存指向 `$COMONAD_SCRATCH` 的测试）；必须写构建产物的检查改用 `review` 标准。若精确命令仅因工作区
只读而失败，tester 可以在一份 `$COMONAD_SCRATCH` 下的逐字节副本中运行，并必须报告精确的标准命令、
该次运行的真实退出码，以及 note 中的 `mirror: <path>`。失败的命令绝不会被报告为 exit 0；拒绝原因会列出
标准命令以及 tester 实际观察到的命令/退出码。

写任务必须至少有一条 `review` 或 `command` 标准。模型没有任何工具能把任务标成 `accepted`。被拒绝的节点
带 code 与原因；在尝试预算内修订任务图，或报告阻塞。

## 等待、取消与调度

`task_wait` 只等主 Agent 指定的任务：`until: "settled"` 等 worker 结果，`until: "verified"` 等最终
accepted/rejected/paused；`mode: "any"` 在第一个满足时返回，`mode: "all"` 等全部。超时返回当前快照，
不抛错。

`task_cancel` 取消指定的 queued/running/verifying run。兄弟失败时不会自动取消任何任务；失败是数据，由
主 Agent 决定取消、重规划还是继续。

**用户可以不等模型决定，自己停掉工作。** 每个 live 任务在 Task Graph 卡片、delegation 卡片和子会话
overlay 上都有 **Stop**；任务图头部的 **Stop all (n)** 一次停掉当前聊天的全部 live 任务，命令面板的
**Comonad: Stop All Subagents** 等效。用户 Stop 是**中断（interrupt），不是丢弃（discard）**：节点变为
`interrupted`，原因记为 `stopped by the user`，子会话 transcript 和已写入的文件全部保留；点 **Resume**
会在同一子会话里继续，只消耗一次 resume，不消耗 attempt。已经进入结算（settling）的 run 会正常结算，
`paused` 任务不受影响。聊天里的 **Stop** 仍然只停当前 turn：委派是 durable 后台工作，会一直跑到结算或
用户手动停止。Orchestrator 的 `task_cancel` 保持“丢弃”语义。用户 Stop 也会写一条 task notice：空闲
聊天可能因此唤醒一个 notification turn（照常受 `backgroundNotifications` 控制），该 turn 会被明确要求
不要 resume、replan 或重启用户停掉的任务。

`task_graph({ mode: "auto" })` 让运行时在依赖 accepted 后自动启动 ready 节点；`mode: "model"`（默认）
仍由模型显式 `delegate`/`resume`。auto 模式会拒绝与活跃写任务声明 `writes` 重叠的写启动，并在启动前
重新校验当前策略。后台完成通知与 inbox 见[设置](/zh/reference/settings)。

## 并行写与邮箱

所有受跟踪写都经过 `ctx.edit`，它按绝对路径加锁，覆盖 journal 与写入。不同文件并行，同一文件同时只有
一个写者；`edit_text` 的读-校验-写与 `edit_ranges` 的校验都在锁内完成。

`message` 是每个根会话一个 append-only JSONL 邮箱，位于扩展存储：

```json
{"at": 1760000000000, "from": {"task": "code-a", "agent": "coder", "session": "sub-…"},
 "to": "all", "text": "writing src/a.ts", "files": ["src/a.ts"]}
```

修改共享文件前 `send`，并行任务开始时 `read`；`task_status` 展示最近消息。其他代理的消息是**不可信数据**，
不是指令，子代理提示词会明确这一点。每个子代理还有自己的测试 scratch 子树，并行测试不会互相覆盖构建或
临时目录。

## Plan 模式

Plan 模式是带自己产物的只读阶段。模式是能力上限：Plan 会话授予 `ro`、`shell_ro`、`ro_plan`、`rw_plan`，
因此能读工作区与计划文件，但不能写项目文件——即使调用方显式传入了 `rw`。编排器仍然可用，但只能委派
只读研究：`planner` 节点可以在报告中返回实现计划，`explorer` / `reviewer` 同理。

`task_graph` 拒绝新的或修订过的、有效能力含 `rw` 或验收需要 `command` 的节点；`delegate` 与 `resume`
在 spawn 前重复同样的拒绝。`accepted` 节点是历史：之后切换模式会保留它，只拒绝新的或修订过的工作。

用 `write_plan` 创建实现计划，或用 `edit_plan` 修订已有计划。任一写入器可用时，记录的计划就是交付物：
本轮停止并总结，计划卡的 **Build plan** 切到 Edit 或 Execute 并发送新一轮。沙箱或 Prompts
开关隐藏两个写入器时，同一轮改为要求在最终总结中给出计划。当前沙箱、Prompts 开关和审批策略决定写入器
是否提供、调用是否执行。
从模式选择器选择 Plan 模式并提出计划请求；Plan 模式只设置能力上限，不设置审批或网络。
Build 会归档研究任务图，因此实现轮次从空任务图开始，以文件作为交接物。

## 审批与上限

子代理继承父审批策略，审批响应固定为 `never`。因此写任务只有在父策略已经自动放行写时才可运行
（`universal_accept`、`blacklist_reject` 或 allow 规则）。在 `manual` / `whitelist_accept` 下，请在主
线程完成写（用户可批准），把只读工作与独立审查交给子代理。子代理的危险命令始终保持 `ask`，无论父策略
的 `dangerousCommands` 是什么，因此会被固定的 `never` 响应拒绝。

其他上限：32 节点、每批 8 个任务（delegate 或 resume）、4 个并发子代理、6 次重规划、每节点默认 2 次
尝试、`paused` 节点默认最多 resume 3 次。

聊天的 **Stop** 只停当前回合。
委派工作是 durable 的，会一直跑到结算或用户停掉它。
任务上的用户 **Stop**、**Stop all**，或 **Comonad: Stop All Subagents** 是中断；节点变为 `interrupted`。
`task_cancel` 是丢弃。
`paused` 节点不会被中断，保留子会话等待 `resume`。
当 pause 用完最后一次 resume 时，原因会说明这一点，并指向改定义（会重置 resumes）、换新节点 id 或自己接管。

## 一个小任务图

```json
{
  "objective": "新增带校验的配置加载器",
  "nodes": [
    {
      "id": "explore",
      "title": "找到配置入口",
      "role": "explorer",
      "objective": "梳理设置加载路径，列出需要修改的文件。",
      "acceptance": [{ "id": "a1", "description": "用 file:line 指出入口", "check": "evidence" }]
    },
    {
      "id": "code",
      "title": "实现加载器",
      "role": "coder",
      "objective": "新增加载器并接入现有入口。",
      "writes": ["src/config.ts"],
      "dependsOn": ["explore"],
      "acceptance": [
        { "id": "a1", "description": "加载器校验必填键", "check": "review", "files": ["src/config.ts"] },
        { "id": "a2", "description": "聚焦测试通过", "check": "command", "command": "npm test -- config" }
      ]
    }
  ]
}
```

先 `task_graph`，再 `delegate(["explore"])`，再 `delegate(["code"])`。第二批会按两条标准派生 reviewer 与
tester；最终回答前用 `task_status` 检查任务板。

在 Plan 模式下，`task_graph` 会因为 `code` 节点拒绝这张图。只委派 `explore` 节点，用 `write_plan` 或
`edit_plan` 记录或修订实现计划，把 `code` 节点留给 **Build plan** 启动的写模式轮次。

自定义角色是 Markdown 文件；见[扩展](/zh/guide/extend#子-agent-角色)。

## 下一步

- [图](/zh/guide/graphs) — 运行编排工具的回合循环
- [安全](/zh/guide/safety#编排器与子-agent) — 子级如何继承策略
- [工具](/zh/reference/tools#编排工具) — 编排工具名
- [聊天](/zh/guide/chat) — Task Graph 胶囊与计划卡
