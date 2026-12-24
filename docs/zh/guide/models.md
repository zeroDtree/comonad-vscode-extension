# 模型

Comonad 默认不配置任何 provider。
第一次聊天前，在 **Settings → Models** 添加一个。
预设只填入 base URL 和默认密钥来源；添加之后才会产生 provider 条目。

workspace 扩展负责 **远程** provider。
**Comonad Local Model Host** 负责显示 VS Code 窗口的那台电脑上的 **本地** provider。
模型菜单会合并两边的目录。

## 添加 provider

1. 打开 **Settings → Models**。
2. 添加一个预设，或添加基于 OpenAI Chat Completions、Anthropic Messages 或 Gemini 的自定义端点。
3. 点击 provider 行，编辑 base URL、默认模型、wire 和密钥。原始 JSON 留在 Advanced。
4. 保存 API key，或让 `keyEnv` 指向环境变量。
5. 用 **Comonad: Open Chat**（`Cmd+Alt+C` / `Ctrl+Alt+C`）打开聊天。

远程 provider 也可以用 **Comonad: Configure Model Provider** 添加。
本地 provider 用 **Comonad Local: Open Model Settings** 添加。

provider 的 **Default model** 只在选中该 provider 且没有显式模型时使用。
它不会隐藏该 provider 的其他模型。

## 预设

| 预设 | Base URL | 密钥 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | 在 setup 流程中保存 |
| Anthropic | `https://api.anthropic.com` | 在 setup 流程中保存 |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| GLM（智谱） | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `GLM_API_KEY` |
| Kimi（月之暗面） | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` / `KIMI_API_KEY` |
| MiMo（小米） | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` |
| Qwen（DashScope） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| OpenCode Go | `https://opencode.ai` | `OPENCODE_API_KEY` |
| Custom | 任意兼容的 base URL | 在 setup 流程中保存 |

表格未覆盖的说明：

- Kimi 国际站 base 是 `https://api.moonshot.ai/v1`。两站 key 不通用。
- MiMo Token Plan 使用地区 base；在条目上覆盖 `base`。
- Qwen 也支持 workspace 地区 base。
- OpenRouter 的模型 ID 含 `/`，也可能含 `:` 后缀。
- GLM-5.3 与 GLM-5.4 始终思考。`/models` 不可用时使用内置 catalog。
- OpenAI 与 Anthropic 没有默认 `keyEnv`；setup 流程保存密钥。

provider 相关设置键见[设置](/zh/reference/settings#模型)。

## Wire

**wire** 是一种 API family：OpenAI Chat Completions、Anthropic Messages 或 Gemini。
同一个 origin 可以同时提供多种 wire。
模型 catalog 标明每个模型的 family，该 family 决定使用哪条 wire。

OpenCode Go 把 `claude-*` 走 Anthropic Messages API，把 `deepseek-*` 走 Chat Completions。
provider 未声明其 family 的模型会从菜单中隐藏，并以明确错误拒绝。

provider 条目上的 `"wire"` 可为自定义网关钉死一条 wire。
`"timeouts"` 覆盖 connect、idle 与 progress 时钟。
静默的流会以带阶段名的 `timeout` 失败。

窗口、输出上限和思考档位按字段合并：条目覆盖、端点列表、provider 内置表。
见[设置](/zh/reference/settings#模型事实从哪来)。

## 本地与远程引用

| 引用 | 请求在哪里发出 |
| --- | --- |
| `local/<provider>[:<model>]` | 你的电脑，经 Comonad Local Model Host |
| `remote/<provider>[:<model>]` | workspace 宿主 |
| 裸 `provider[:model]` | 远程宿主 |
| `auto` | 先选 key-ready 的本地 provider，再选 key-ready 的远程 provider |

没有 provider 时，`auto` 不可运行。

远程 provider 的密钥存在 workspace 扩展的 `SecretStorage`。
`keyEnv` 读取拥有该 provider 的宿主环境。
本地 provider 的密钥存在本地扩展的 `SecretStorage`。
远程扩展只发送 model ref、messages、tools 和 options。
本地宿主自己解析 provider、endpoint 和 key。

本地 provider 位于 `~/.comonad-local/settings.json`。
它们不会出现在远程的 `~/.comonad/settings.json`。
见[远程与容器](/zh/guide/remote)。

## 本地桥接

本地桥接是一份 lease。
使用会刷新它。
空闲窗口、笔记本休眠或本地 extension host 重启之后，下一次模型调用会重连。

如果 Models 页报告断开：

- 使用该页的 **Reconnect**，或
- 从命令面板运行 **Comonad: Reconnect Local Model Host**。

断开不会删除本地模型行。
它们保持可见并标记为 stale，重连后重新可用。

在 **Comonad Local: Model Settings** 中保存或删除、设置或遗忘密钥，或手改 `~/.comonad-local/settings.json`，都会通知已打开的远程窗口。
远程侧只重新读取本地 catalog。
通知无法送达时，60 秒刷新和 Models 页的 **Refresh** 仍是回退。

## 内置插件

Markdown math（KaTeX）随 Comonad 提供，首次运行默认安装。
在 **Settings → Plugins** 中禁用或卸载。
该决定会被记住。

PDF documents 保持可选。
从 **Settings → Plugins → Install… → PDF documents** 安装。

## 下一步

- [聊天](/zh/guide/chat) — 模型菜单与会话选择
- [远程与容器](/zh/guide/remote) — 哪个扩展拥有哪个宿主
- [设置](/zh/reference/settings) — `model`、`providers`、`modelRoutes`
