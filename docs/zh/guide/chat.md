# 聊天

Comonad 自带聊天。用 **Comonad: Open Chat**（`Cmd+Alt+C` / `Ctrl+Alt+C`）打开，它位于右侧的
Secondary Side Bar。同样的会话也可以在 VS Code 内置聊天视图里通过 `@comonad` 使用。

没有可运行的 provider 时，空聊天会提供 **Add provider**。在配置好带密钥的 provider 之前，模型回合会被拒绝；`/help` 这类 slash 命令仍可运行。

## 会话

标题栏有四个控件：**Recent Chats**、**Select Messages**、**Settings** 和 **New Session**。

- 聊天在发送第一条消息后才进入历史。
- **Recent chats** 会搜索标题和消息正文，并在标题下显示匹配行。
- 列表默认只显示本工作区的聊天；**This workspace** 按钮可切到 **All workspaces**，避免其它文件夹的历史混进来。
- `Cmd+N`（聊天外为 `Ctrl+Alt+N`）新建干净会话，并把焦点放进输入框。
- 在 Activity Bar 的 **Comonad** 视图里右键会话，可重命名、删除或 fork。
- **Recent chats** 的每一行也提供 **Rename**、**Fork** 和 **Delete**。当前标题显示在转录上方。
- Fork 的标题带编号（`Title (fork 1)`…），并使用新的检查点身份。

## 输入区

输入提示词、slash 命令，或输入 `@` 打开引用选择器。在提示词开头输入 `/` 会打开命令选择器——与 `@`
选择器共用同一套列表、按键和过滤，并显示每条命令的说明与参数提示。`Enter` 发送，`Shift+Enter` 换行。

选中的项会作为 **pill** 写入提示词本身：你输入的 `@query` 会变成该位置上的记号，引用因此留在谈论它的句子里。
pill 是一个整体——Backspace 或 Delete 会整颗删除，光标不会落进它里面，复制得到的是记号。撤销会把删掉的 pill 连同周围文字一起恢复。

粘贴或拖入图片可附加（每条消息最多 6 张，单张 4 MiB，合计 12 MiB）。粘贴 20,000 字符以上的文本会变成输入框上方的
**Pasted text** 标签，并作为文本附件发送（单次粘贴最多保留 200,000 字符），输入框保持轻量、打字不卡；
删除标签即丢弃该段文本。消息发送后，它的 **Pasted text** 标签会在只读标签页中打开完整内容。
粘贴从来不是一次 pick：文本保持为文本，其中的 `@` 也一样，不会变成 pill。更短的粘贴仍以内联文本出现。

模型 pill 打开一个菜单，包含三个控件：

| 控件 | 作用 |
| --- | --- |
| **Reasoning** | 思考强度：Auto、Off，以及模型目录条目自己声明的档位 |
| **Context window** | Auto 就是模型自己的窗口；固定档位为这个聊天覆盖它 |
| **Model** | 新一轮使用的模型；本地与远程目录合并展示 |

模型行按 **Local** / **Remote** 分组，每行带 `local`/`remote` badge；provider 的
**Default model** 带 `default` badge。保存和运行的仍是模型 ID。搜索框按展示名、模型 ID、
provider 和 scope 过滤，所以输入 `local` 能找到本地模型。没有配置 provider 时，菜单只显示
setup 行——远程 provider 用 **Comonad: Configure Model Provider**，本地 provider 用
**Comonad Local: Open Model Settings**。从这里打开远程 setup 行会把 provider 和 model 写入
工作区文件（受信任时），与输入区其他选择一致。

provider 的本地/远程 **Default model** 只在该 provider 没有显式模型时使用，不会限制它的其他模型。

**Max** 会请求该模型目录条目所接受的最深层级。档位和档位名都来自那条条目，而不是一张固定表：
`minimal`、`xhigh` 都是真实档位；模型没有声明档位时只提供 **Auto**（以及在可关闭时提供 **Off**），
模型达不到的选择会被裁到它支持的最近一档——菜单随后显示为 `Max → High`。带签名的 thinking 块会在
下一次请求里原样回放，所以工具循环不会丢掉已经付过费的推理。

**Context window** 提供模型声明的窗口以及它以下的固定档位；窗口不是整数的模型会得到自己的一行
（`200K`）。选得比声明大时保留选择——那是刻意的覆盖——但菜单会写 `256K — above the model's 128K`。
这个数只决定压缩的预算，从不发给端点。

输入框下方：

| 控件 | 作用 |
| --- | --- |
| **Mode** | agent 能做什么 —— 见[安全](/zh/guide/safety) |
| **Tool approval** | 没有规则匹配时如何处理调用 |
| **Sandbox** | OS 强制的读写范围（Sandbox mode） |

聊天输入区的每个选择都会保存到当前聊天的 **Session** 层，而不是设置文件。Model、Reasoning、
Context window 菜单、Mode、Tool approval、Sandbox 胶囊以及计划卡片的 **Build** 都遵循这一规则。
新聊天从当前 User/Workspace 值开始；Fork 会复制源聊天的 Session 值。要清除当前聊天的所有覆盖，
使用 **Settings → Scope → Session → Reset chat**。

**Context** 在 **Agent** 中配置：在 Session scope 下修改只影响当前聊天；在 User/Workspace 下修改
会影响新聊天的默认值。**Display** 在 **UI**，**Network** 在 **Policies**（或使用
**Comonad: Toggle Network** 命令）。

**Tool cards** 就是 `toolCard` 设置。在 Comonad 的 **Settings** 面板改，或改
`~/.comonad/settings.json` 与 `<workspace>/.comonad/settings.json`。三档：

| 模式 | 卡片初始状态 |
| --- | --- |
| `collapsed` | 只显示标题栏（默认） |
| `preview` | 收起，显示前 5 行输出 |
| `open` | 展开，显示命令与完整输出 |

切换模式会重绘转录并重置单卡的手动展开状态；单击仍可单独切换一张卡。
**Auto-collapse thinking & tool calls**（设置 → UI）让回复完成后自动收起过程；回合页脚的
**Hide process** 则只收起当前回合，收起后正文上方会出现 **› Process** 锚点。

## 转录

一个 **turn** 是一条提示词加上 agent 为它做的所有步骤：思考、文本和工具调用，按顺序排列。流式
回合和重载后的同一回合使用同一个渲染器，所以刷新不会改变它的形状。

- **Thinking** 折叠为一行 *Thought*；模型仍在推理时显示 *Thinking…*，结束后显示耗时。
- **工具卡** 以模型写的一句话描述为标题，后面是命令使用的工具（`ls, echo, find, sort`）、耗时，
  以及输出预览或完整命令与输出。悬停 `…` 菜单可复制命令/参数或输出。失败调用使用错误色描边。
- **步骤计时** 运行时实时增长，结束后落在扩展测量的时长上。
- **回合页脚** 显示 *Worked for 12s · 3 tools* 或 *Working…* / *Stopped*，以及复制、fork 和重新生成操作。
  已完成且包含思考或工具调用的回合还提供 **Hide process**；页脚的 **Show process** 或正文上方的
  **› Process** 锚点都能重新展开。**设置 → UI → Auto-collapse thinking & tool calls** 可让回复完成后默认收起。
- **Task Graph** 在聊天有任务图时显示为模型选择器旁的胶囊。点击打开任务图：每个任务一张卡片，
  worker/verifier 子会话是 chip，并提供 **Stop** / **Stop all** / **Resume**。
  用户 Stop 是中断：转录与已写文件保留。见[编排](/zh/guide/orchestration)。
- `write_plan` 调用渲染一张 **Plan ready** 卡片；`edit_plan` 调用渲染 **Plan updated** 卡片。两者都带
  **Preview** 与 **Build plan**。Build plan 把聊天切到 Edit 或 Execute，并开始新的实现轮次。
  见[编排](/zh/guide/orchestration#plan-模式)。
- `delegate`/`resume` 工具卡带 **Open** 与 **Verify** 链接，打开子会话。**← Back** 回到父聊天。
  见[编排](/zh/guide/orchestration)。
- **Display**（设置 → UI）切换整个转录：**Rendered** 折叠思考并绘制工具卡，**Token** 只显示 assistant 文本和调用数，
  **Raw** 以纯文本显示完整记录。

### 编辑与重新生成

长提示词按 Settings → UI → **Long prompt height**（默认 10 行）折叠，**Show more** 展开其余部分。
用户提示词带有 **铅笔**。点击后气泡变成输入区本身；发送会替换该提示词及其之后的所有回合。
提示词会带着原来的 pill 回到原位。保留的 pill 复用已存快照——不会重新读文件——删掉的 pill
会从重发消息中去掉该引用，pill 周围的文字仍可修改。
编辑器里不能新增 pick：记号不会被解析，因此在那里输入的 `@src/auth.ts` 只是文本——新消息请用输入区的 `@` 选择器。
pill 出现之前存下的提示词没有偏移可恢复：它的引用在编辑器里显示为只读 chip 行并原样保留，
文件、文件夹或符号 pick 是锁定的 chip，其中的图片或 PDF 没有 chip，但仍随消息保留。
如果 agent 在该回合或之后写过文件，编辑器会提供 **Restore files too**。最新回合的 **Regenerate** 对回复做同样的询问。

### 删除消息

标题栏的 **Select Messages**、**Comonad: Select Messages to Delete** 命令，或提示词上的垃圾桶按钮会进入选择模式。
点击想删除的第一条回合，它和之后的所有回合会高亮，输入框上方的条显示回合数量。**Delete…** 会用对话框
确认确切的回合数与消息数；**Cancel**、`Esc` 或关闭对话框不会修改聊天。

选中的回合会连同之后的所有消息一起删除：回复、工具调用及其结果、折叠标记和 quiet 卡片。
切点总是落在用户提示词上，因此不会把工具调用和它的结果拆开。
覆盖了被删消息的摘要会被丢弃；仅覆盖保留前缀的摘要保留。

agent 写过的文件**不会**回滚：它们仍在 Changes 面板中，可 Keep/Undo。子会话、Task Graph、用量统计和审计记录
都会保留。删除不可撤销；想留副本请先 fork 聊天。回合运行中、等待审批（暂停）时，或任何任务处于
queued/running/verifying 时，删除会被拒绝。压缩不会删除聊天消息；只有这个显式操作会截断转录。

### 生成类型

**Send** 回答输入框。旁边的 **More** 提供其余生成类型：

| 类型 | 效果 |
| --- | --- |
| Normal | 回答输入框 |
| Continue | 把最后一条消息续写成同一条消息 |
| Impersonate | 替你写下一句话，写入输入框 |
| Swipe | 为最后一条回复增加一个版本 |
| Regenerate | 重新运行最后一条提示词 |
| Quiet | 生成但不写入转录；回复、思考过程、只读工具调用与工具图片以可复制的卡片保存在提问处，每张可单独关闭，刷新后仍在 |

有多个版本的回复会在页脚显示 `‹ n/m ›`。

## 引用

`@` 打开选择器，本身不会把任何东西变成引用。在输入区输入 `@` 会列出
**Files**、**Folders**、**Symbols** 和 **Current selection**。只有你选中的项才会成为引用：
它写在你输入的位置，作为提示词里的 pill，pill 显示该 pick 的记号：

```text
@src/auth.ts              仅源信息（路径与行数）
@src/auth.ts:9-13         第 9–13 行
@src/lib/                 文件夹概览
@symbol:src/auth.ts:AuthService
```

pill 是文本的一部分：Backspace 或 Delete 会整颗删除，光标不会落进它里面，复制得到的是记号。
一条消息最多 20 个引用；同一项选两次会得到两颗 pill，但仍是一个引用。

其他内容都不算。手输的 `@src/auth.ts` 仍是正文，不会读文件。`@scope/pkg`、邮箱地址，或粘贴日志里的 `@`
也是正文：提到 `@cordisjs/plugin-timer` 的终端粘贴不会增加引用，也不会报错。消息可以只有引用，输入为空。

**Settings → UI → Context search** 下的两项设置决定 `@` 选择器和文件夹概览会排除什么。
**Skip `.gitignore` files in `@` search**（默认开启）隐藏工作区 `.gitignore` 匹配的路径；
**Skip `.comonad` in `@` search**（默认开启）即使 `.comonad` 已被 gitignore 也会隐藏它。
两者只影响自动发现：显式 `@path`、Current selection 和 agent 的文件工具仍然可用，固定的构建/VCS 目录
（`node_modules`、`.git`、`dist` 等）始终隐藏。已经打开的编辑器即使路径会被忽略，仍可被引用。

匹配不区分大小写和全角/半角。中文名还支持拼音匹配——全拼（`guangyi`）或首字母（`gy`）——但始终排在
字面匹配之后。输入法打出的全角 `＠`、`／` 和中文标点与对应的半角形式等效。

聊天显示在窗口侧边栏时，在编辑器中选中代码后按 `Cmd+L`（`Ctrl+L`）即可把选区作为 pill 加到光标处。
该快捷键跟随这条侧边栏：切换到其他 Agent 的聊天时交还 `Cmd+L`；收起侧边栏后仍保留（只要用过
Comonad）；Comonad 的聊天面板打开时也保留。

引用在回合运行时解析，带行号，并受沙箱读取范围和 deny 规则约束。缺失或被拒绝的引用会把 pill 标红，
并在提示词中加一行说明原因——回合仍会运行，也不会发送绝对路径。被上下文预算丢掉的引用保留 pill，
加上删除线，不会发给模型。文件仍在读取时，pill 会变暗。

记号只用于显示：输入区发送的是 pick 本身——种类、路径，以及文件的行范围——没有任何东西会把记号读回去。
模型先得到提示词正文，也就是你的文字加上写在原处的记号，然后再得到解析后的引用。

裸 `@src/auth.ts` 只加入**源信息**：路径和行数/大小，从不加入正文。
需要内容时用 `@src/auth.ts:9-13`、**Current selection** 或 `@symbol:…`；
在 Agent 模式下，模型也可以用读文件工具打开该文件。整文件 pick 用来说明你指的是*哪一个*文件，不是用来粘贴它。
内容本身始终是附件，不会拼进句子。

解析后的引用是**该轮用户消息的一部分**：它随提示词保存，重载后仍在，swipe、重新生成、continue 和编辑都会复用。
它是快照——后续回合不会重新读取文件。需要当前内容时，让 agent 调用 `read_file`。

被引用的文件也可以是图片或 PDF。图片成为图像内容；安装可选的 **PDF documents** 插件后，PDF 成为带页码
的文本（见[图片与 PDF](#图片与-pdf)）。

已发送的提示词会把 pill 留在正文里。文件或符号 pill 会在编辑器中打开并选中对应行范围；
文件夹 pill 保持只读，解析为 PDF 的 pick 只显示 pill。图片 pick 保留 pill，并在消息下方显示缩略图。
pill 出现之前存下的提示词没有偏移可画，因此引用回退为正文下方的 chip 行。
正文里的 `@` 文本——新旧都一样——是纯文本：不会被解析，也不能点击；只有 pill 和已存 chip 能打开内容。
还在输入框里的 pill 同样可点击：点击即打开对应目标——skill pill 打开该 skill 的 `SKILL.md`——
只有文件夹 pill 仅落光标。

## 摘要与完整历史

聊天被压缩后，转录顶部会出现摘要卡。原始 turns 仍在聊天记录里，默认折叠在 **Show original
messages** 下；**Load older messages** 可以继续向前分页查看权威转录。**Rebuild** 或
`/summarize --rebuild` 会从完整历史重写摘要。压缩不会删除聊天消息，也不会移动恢复点。

## 图片与 PDF

`read_file` 可读取 PNG、JPEG、WebP 和 GIF（单张最多 4 MiB）并作为图像内容发给模型。提示词和工具结果
会在转录中显示缩略图。图片字节存在内容寻址存储里，会话只保留引用。拒绝图片的模型会按聊天记住，之后以
文本重试。

输入区支持通过 `@` 选择器、拖拽或粘贴附加 PDF。`comonad-plugin-pdf` 逐页抽取文本，每个 PDF 最多 20 页，
一条消息合计最多 40 页。扫描件没有可抽取文本，会明确说明；插件不做 OCR。从 **Settings → Plugins →
Install… → PDF documents** 安装。未安装时，PDF 引用会得到安装提示，而不是被当成文本解码。

## 下一步

- [模型](/zh/guide/models) — provider、wire、本地与远程引用
- [安全](/zh/guide/safety) — 模式、审批、规则与沙箱
- [检查点与审查](/zh/guide/checkpoints) — 回合写过的文件如何处理
- [命令](/zh/reference/commands) — 全部 slash 命令
