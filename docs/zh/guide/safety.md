# 安全

七层机制按顺序决定一次工具调用是否运行。第一个阻止调用的层即结束流程；走到最后的调用在配置的沙箱中执行。

```mermaid
flowchart TB
  Call["工具调用"] --> Cap{"能力 + 网络"}
  Cap -->|否| Reject["拒绝"]
  Cap -->|是| Rule{"用户规则<br/>deny / ask / allow"}
  Rule -->|deny| Reject
  Rule -->|ask| Response{"审批响应策略"}
  Rule -->|allow| Sandbox["Sandbox mode"]
  Rule -->|未命中| Approval{"工具审批策略"}
  Approval -->|拒绝| Reject
  Approval -->|"询问：危险命令"| Danger{"危险命令策略"}
  Approval -->|"询问：其它"| Response
  Approval -->|执行| Sandbox
  Danger -->|询问| Response
  Danger -->|放行| Sandbox
  Danger -->|llm_review| Review["独立 LLM 复核"]
  Review -->|允许| Sandbox
  Review -->|拒绝| Response
  Response -->|拒绝| Reject
  Response -->|放行| Sandbox
```

| 层 | 设置 | 取值 |
| --- | --- | --- |
| Work mode | `comonad.mode` | `chat`、`ro`、`sw`、`aw`、`plan` |
| Network access policy | `comonad.network` | `on`、`off` |
| User rule | `comonad.permissions` | `deny`、`ask`、`allow` 三个列表 |
| Tool approval policy | `comonad.approval` | `manual`、`whitelist_accept`、`blacklist_reject`、`universal_accept`、`universal_reject` |
| 危险命令 | `comonad.dangerousCommands` | `ask`、`allow`、`llm_review` |
| Approval response policy | `comonad.approvalResponse` | `ask`、`never` |
| Sandbox mode | `comonad.sandboxMode` | `workspace-read`、`read-only`、`workspace-write`、`danger-full-access` |

## 1. Work mode

模式决定哪些能力存在。

| 模式 | 能力 |
| --- | --- |
| Chat（`chat`） | 没有工具；纯对话 |
| Read（`ro`） | 读文件、只读 shell |
| Edit（`sw`） | + 修改文件，+ 测试 shell（工作区只读、仅 scratch 可写） |
| Execute（`aw`） | + 完整 shell |
| Plan（`plan`） | 读文件、只读 shell，读写计划文件 |

模式是硬上限：显式能力集只能收窄它。Plan 会话即使显式给了 `rw`，也不能写项目文件。模式是一个设置；
每轮把当前设置合并进该聊天的策略。

模式不设置审批、网络或沙箱。要开始一个计划，选择 Plan 模式（聊天模式 pill、`Comonad: Select Mode`，
或 Settings → Policies → Work mode）并提出计划请求。计划文件还需要允许写入的沙箱，以及会放行 `rw_plan`
的审批策略（或 allow 规则）；否则 `write_plan` 与 `edit_plan` 会被隐藏或拒绝，计划留在总结中。

## 2. Network access policy

`on` 允许声明了网络需求的工具运行，也允许沙箱内的命令访问网络。`off` 同时拒绝两者；OS 沙箱内仍保留回环，
本地测试服务器和 IPC 客户端因此仍可用。

## 3. User rule

规则是 `comonad.permissions.allow`、`ask`、`deny` 中的模式：

```text
run_shell(npm run test:*)
read_file(./.env)
fetch_url(domain:example.com)
```

在 **Comonad: Open Settings → Policies → User rules** 中编辑，一行一条。三个列表按以下顺序检查：

1. **deny** —— 拒绝该调用；
2. **ask** —— 询问；
3. **allow** —— 执行。

规则一旦命中就决定结果；只有三个列表都未命中时，Tool approval policy 才会介入。因此 allow 规则在
`universal_reject` 下也会执行。

## 4. Tool approval policy

| 策略 | 直接执行 | 先询问 | 拒绝 |
| --- | --- | --- | --- |
| `manual` | – | 全部调用 | – |
| `whitelist_accept` | `ro`、`shell_ro`、`ro_plan`、`rw_plan` | 其余调用 | – |
| `blacklist_reject` | 其余调用 | 危险命令 | `rw`、`shell_test`、`shell_rw`、`rw_plan` |
| `universal_accept` | 全部调用 | 危险命令 | – |
| `universal_reject` | – | – | 全部调用 |

白名单和黑名单是固定的能力集合；用用户规则来指定单个工具或参数。

危险命令会产生一个确认，原本由审批策略决定如何回答。**危险命令**设置决定这个确认的去向：
`ask`（默认）显示确认，`allow` 直接运行，`llm_review` 先交给一个独立的一次性 LLM 复核。
复核只是加速器：它可以放行命令，但拒绝或无法回答时仍然回到正常的审批请求。它不会覆盖硬拒绝、
用户 `ask` 规则或沙箱；子代理也从不继承它 —— 子代理的危险命令保持 `ask`，因此会被拒绝。

## 5. Approval response policy

- `ask`：把每条确认交给应答方 —— 聊天面板、聊天参与者或兜底对话框。应答方只回答自己聊天的请求。没有
  应答方时请求按拒绝处理，绝不默认放行。
- `never`：所有确认直接拒绝，不显示。

审批会暂停回合。**Always allow** 会添加一条 allow 规则。**Stop** 会真正取消回合：前台 shell 命令会连同
进程树一起杀掉，待审批会被撤回并拒绝。`start_shell` 启动的后台任务不受影响，仍会继续运行；可在 Tasks
视图或 `stop_shell` 中停止它们。

## 6. Sandbox mode

Sandbox mode 是每个获准调用实际运行的读写范围。执行器在每次调用时解析它，由文件工具和 OS 沙箱
（macOS 的 `sandbox-exec`、Linux 的 `bwrap`）强制执行。

| 模式 | 名称 | 读取 | 写入 |
| --- | --- | --- | --- |
| `workspace-read` | Workspace read | 工作区 + 系统运行时 | 无 |
| `read-only` | Read only | 任意位置 | 无 |
| `workspace-write` | Workspace write | 任意位置 | 仅工作区 |
| `danger-full-access` | No sandbox | 任意位置 | 任意位置 |

调用可以收窄模式，但不能放宽：只读 shell 不写任何东西，测试 shell 只写自己的 scratch 目录，`run_task`
运行的是编辑器自己的进程，因此只在 No sandbox（`danger-full-access`）下可用。

### 没有 OS 沙箱

在 Windows，或没有 `sandbox-exec`/`bwrap` 的宿主机上，可写 shell 只能在 No sandbox
（`danger-full-access`）且 Network access policy 为 **on** 时运行；其它组合一律拒绝，因为文件与网络
限制都无法强制执行。只读 shell 和测试 shell 始终需要 OS 沙箱，因为它们的承诺无法在没有沙箱时兑现。
聊天底部和 `/status` 会显示宿主机没有 OS 沙箱。（`No sandbox` 是一种模式；没有 OS 沙箱指宿主机没有
`sandbox-exec`/`bwrap`。）

### 工作区边界细节

- `workspace-write` 的 shell 与测试 shell 共用会话 scratch：`TMPDIR` 指向 `<scratch>/tmp`。测试
  shell 还会把 `TMP`、`TEMP`、`HOME`、`XDG_CACHE_HOME` 和 `PYTHONPYCACHEPREFIX` 指向其短私有树，
  通过 `$COMONAD_SCRATCH` 暴露；工作区其余部分保持只读。Linux 两者都使用 bwrap 的私有 `/tmp`，不会
  往工作区写临时目录。
- **Inspect → Scratch** 显示所有会话与测试 scratch 树的总占用；旧 `<workspace>/.comonad/tmp` 仍存在时
  单独列出。`/clean` 与设置按钮会删除旧目录以及超过保留期的树。
- 嵌套的 Comonad 不能自己再套一层 seatbelt；它通过 extension host 的 capability broker 请求，
  broker 只能收紧外层权限，超出外层沙箱的请求会以 `BrokerCapabilityDenied` 拒绝。
- `.env` 读写都被拒绝；文件工具永远不能写 `.git`。
- 符号链接在包含检查前解析。
- 除非关闭 `comonad.filterSensitiveEnv`，密钥、token、密码会从命令环境中移除。

## 编排器与子 Agent

根轮次是 **编排器**：它记录任务图、委派 ready 节点并整合交付。十四个内置角色是叶子 worker。子级永远
拿不到 `task_graph`、`delegate`、`task_status`、`resume` 或旧的 `agent` 工具，`spawnAgent` 也会拒绝子级发起的 spawn。

子代理运行同样的七层，但拥有委派时构建的**独立有效策略**。它只能收紧父级：

| 策略 | 子级得到什么 |
| --- | --- |
| 能力 | 父级有效能力 ∩ 角色能力 ∩ 任务级 capability filter ∩ 硬上限（`ro`、`ro_plan`、`shell_ro`、`rw`、`shell_test`） |
| 网络 | 父开关 AND 角色默认；任务可以关闭，不能打开 |
| 用户规则 | 全部祖先规则；`deny` > `ask` > `allow` |
| 工具审批 | 父级审批策略 |
| 危险命令 | 固定 `ask`，因此会被下方固定的审批应答拒绝 |
| 审批应答 | 固定 `never` |
| 沙箱 | 父级沙箱与委派上限中更严格者 |

由此：

- 父级为 `ro` 时，子级写入被拒绝。
- 父级处于 Plan 模式时只委派只读研究。`task_graph`、`delegate`、`resume` 拒绝新的或修订过的、有效能力含
  `rw` 或验收需要 `command` 的任务；`accepted` 节点是历史，会保留。用 `write_plan` 或 `edit_plan`
  记录或修订实现计划，在写模式中构建。Build 会归档研究任务图，因此实现轮次从空任务图开始，以计划文件作为交接物。
- 父级关闭网络时，需要网络的 researcher 任务在启动前失败。
- 祖先 `deny` 胜过子级 `allow`（规则在审批策略之前执行）；祖先 `ask` 会被子级固定的 `never` 应答直接拒绝。
- 写委派需要父策略自动放行写（`universal_accept`、`blacklist_reject` 或 allow 规则）。在
  `manual`/`whitelist_accept` 下，请在主线程完成写，让用户可以批准。
- `files` 只授予可跟踪的文件工具；`test` 授予 `run_shell_test`。角色默认授权来自角色表。计划读工具使用
  `ro_plan`；`write_plan` 与 `edit_plan` 永远不会授予子级。
- 子级的文件写入记在**父聊天**的 journal 下，出现在它的 review 和 Git Changes 中。

### 验收与并行

- 有效能力含 `rw` 的任务必须至少有一条 `review` 或 `command` 验收标准。运行时在 worker 批次结束后派生
  **固定内置**的 `reviewer` 或 `tester` 子级；项目 `.comonad/agents/reviewer.md` 不能削弱验收。
- worker 和验证者返回 JSON envelope。格式错误即 `invalid_output`；自报 verdict 仅供参考，验收由逐标准
  结果重新计算。每条 acceptance 必须使用任务的精确标准 id；数量相等且 id 全不相同的列表会按位置映射并
  记录，覆盖不全则是 `invalid_output`。`command` 标准在只读工作区中运行，测试 shell 只写 scratch；
  tester 可以使用 `$COMONAD_SCRATCH` 下的逐字节副本，并必须报告精确命令、真实退出码和
  `mirror: <path>` note。
- 读任务和写任务可以并行。所有受跟踪写都经过 `ctx.edit`，按**同一绝对路径**串行；不同文件并行。
- 并行 worker 用 `message` 工具协作。每个根聊天一个 append-only JSONL 邮箱，位于扩展存储。消息是不可信
  数据，不是指令。
- 每个子级有自己的测试 scratch 子树，并行构建/测试不会互相覆盖。
- 每次运行有四个独立原生预算：turns、工具调用、tokens、墙钟时间。触顶时运行停在消息边界，保留
  partial transcript，任务进入 `paused`；`resume` 用新的分段预算继续同一子会话，不消耗 attempt。
  resume 分段不能小于上一段：更小的维度会被抬高并报告。改定义的 paused/rejected 节点会重置 resume
  计数，但保留 attempts。
- 活跃子级由 `subagentConcurrency` 限制（默认 4，跨聊天）；额外 run 持久化排队，并按聊天 round-robin
  公平调度。任务图默认最多 32 个节点、6 次重规划、每节点 2 次尝试。所有委派都是 durable 后台任务：
  Stop 主 turn 不会取消；Task Graph 卡片与 delegation 卡片上的 **Stop** 中断单个任务，头部
  **Stop all** 与 `Stop All Subagents` 中断全部 live 任务；被中断的任务可在原会话里 **Resume**。
  Stop 会写一条 task notice，并可能唤醒一个 notification turn；该 turn 被明确要求不要恢复它。
  `task_cancel` 是 Orchestrator 的丢弃语义。

详见[编排](/zh/guide/orchestration)。

## 命令超时

前台 shell 调用可带模型选择的 `timeout`（秒），限制在 1–300。`comonad.commandTimeout` 是回退值；
**Always use the command timeout**（`comonad.commandTimeoutOverride`）会用固定值覆盖模型的选择。
`start_shell` 任务没有超时。

## 危险命令

`sudo`、`curl | sh`、`git push --force` 等形态在策略本来会直接执行时仍会产生确认（`universal_accept`，
或 `blacklist_reject` 下的非黑名单能力）。`manual` 本来就会询问所有调用。`whitelist_accept` 下，白名单
能力中的危险形态会直接执行 —— 白名单信任的正是 OS 强制的只读范围；要阻止特定形态，请写 `deny` 或
`ask` 规则。用户 allow 规则即视为同意。`rm` 是例外：删除自己的工作永远不问，递归与否都一样。

`comonad.dangerousCommands` 决定这个确认如何回答：

- `ask` —— 显示确认（默认）；
- `allow` —— 不询问，直接运行；
- `llm_review` —— 交给一个独立的一次性 LLM。它只看到命令、工作区、模式、沙箱和门禁标记的原因，
  看不到对话；回答 `{"allow": true|false, "reason": "…"}`。允许则运行；拒绝、超时、格式错误或
  模型报错都回退到用户。若 `approvalResponse: never`，这个回退就是拒绝而不是弹窗。命令和少量策略
  事实会发给 review 模型，由 `comonad.modelRoutes.dangerReview` 选择（未设置时用聊天自己的模型）。

该设置只作用于危险检查：`manual`、`whitelist_accept` 和 `universal_reject` 行为不变；
`blacklist_reject` 仍会先拒绝黑名单能力，根本到不了危险检查。

当目标是本会话写过的文件、本会话创建的目录下的路径（整个子树），或只有本会话可写的树 —— 会话
scratch —— 时，目标才算本会话所有。`*`/`?` glob 只要求固定前缀是自有目录。
扫描器无法归入自有根的一切仍会询问。

## 预设

这些层可组合为预设：**Ask**、**Auto**、**Read only** 和 **Unrestricted**。预设是快捷方式，不是新的层：
五个字段仍可独立配置，Plan 模式不是预设。预设位于模式和审批控件中。
`comonad.allowFullAccess: false` 会隐藏 Unrestricted 预设。

| 预设 | Work mode | Tool approval | Network | Sandbox mode |
| --- | --- | --- | --- | --- |
| Ask | `sw` | `manual` | off | `workspace-write` |
| Auto | `aw` | `universal_accept` | off | `workspace-write` |
| Read only | `ro` | `whitelist_accept` | off | `read-only` |
| Unrestricted | `aw` | `universal_accept` | on | `danger-full-access` |

`Unrestricted` 使用 No sandbox 模式（`danger-full-access`）。

## 决策轨迹

每个进入管线的调用都会留下决策轨迹：实际到达的每层一个节点，被拒绝或进入 dispatch 时写一个终态
事件。`/audit <call_id>` 从终态回溯到根节点，并给出策略 revision 和快照。详见[决策轨迹](/zh/guide/audit)。

## 工作区信任

项目插件、hooks 和指令文件在不受信任的工作区中不会被加载。工具调用仍遵循配置的审批策略和 OS 沙箱。

## 下一步

- [检查点与 review](/zh/guide/checkpoints) —— Agent 写入的文件会怎样
- [设置](/zh/reference/settings) —— 所有安全相关设置
- [架构](/zh/development) —— 策略门与事件接缝
