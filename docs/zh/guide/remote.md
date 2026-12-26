# 远程与容器

Comonad 支持 **两个模型宿主**：

- **comonad**（`workspace`）运行 Agent、工具、终端和 Session。
  也可以在远程 `~/.comonad/settings.json` 中配置 **远程 provider**。
- **comonad-local**（`ui`，可选）运行在你电脑上，负责 **本地 provider**、本地 API Key 和本地
  模型 HTTP 请求。
  配置位于本机 `~/.comonad-local/settings.json`。

两边的模型目录会合并到一个模型菜单。
模型引用带 scope：

```text
local/custom:qwen3              # 从你的电脑发出
remote/deepseek:deepseek-chat   # 从远程服务器发出
auto                            # 本地有 key-ready provider 时优先本地，否则远程
```

推荐安装 **Comonad Extension Pack**（`zeroDtree.comonad-extension-pack`）。
它会一次安装两者；VS Code 会按各自的 `extensionKind` 把它们放到正确的一侧。
你可以只安装远程 `comonad` 使用公网或远程 provider。
需要本地 `127.0.0.1` 模型，或希望 key 和网络请求留在本机时，再在本地安装 `comonad-local`。

provider 配置、wire 和模型菜单见[模型](/zh/guide/models)。

## 凭证

- 远程 provider 的 key 存在远程扩展的 `SecretStorage`；`keyEnv` 读取远程环境。
- 本地 provider 的 key 只存在 `comonad-local` 的 `SecretStorage`；`keyEnv` 读取本地环境。
- key 不会经过 `model.*` RPC 边界。
  远程只发送 model ref、messages、tools 和 options；本地宿主自己解析 provider、endpoint 和 key。

本地 provider 配置通过 **Comonad Local: Open Model Settings** 打开。
远程 Settings → Models 页面会只读显示已配置的本地 provider 和 key 状态，也可以调用同一个本地命令。
Provider 的 **Default model** 只在该 provider 没有显式模型时使用，不限制它的其他模型。

## 本地桥接

本地桥接是一份 lease。
使用会刷新它。
空闲窗口、笔记本休眠或本地 extension host 重启之后，下一次模型调用会重连。

如果 Models 页报告断开，使用该页的 **Reconnect**，或运行 **Comonad: Reconnect Local Model Host**。
断开不会删除本地模型行。
它们保持可见并标记为 stale，重连后重新可用。

保存或删除本地 provider、设置或遗忘密钥，或手改 `~/.comonad-local/settings.json`，都会通知已打开的远程窗口。
远程侧只重新读取本地 catalog。
通知无法送达时，60 秒刷新和 Models 页的 **Refresh** 仍是回退。

## 不需要隧道

本地配置的 provider 在本地 host 上解析，`http://127.0.0.1:3425/v1` 会指向你的电脑。
不需要 `RemoteForward`。
远程 provider 仍直接从远程服务器发出请求。
如果无法安装本地扩展，就把服务配置成 **远程 provider**，或为远程机器自己使用 SSH 转发。

## 沙箱

Linux 使用 `bwrap`，macOS 使用 `sandbox-exec`。
两者都不可用时——服务器和 Windows 上很常见——`/status`、聊天和设置面板会显示 **no OS sandbox**，
并且只能选择 No sandbox。哪些 shell 会被拒绝，见[安全](/zh/guide/safety#没有-os-沙箱)。

## 其他内容仍在远程

Session、审计日志、checkpoint 和 tokenizer 文件位于远程扩展的 global storage。
MCP server 和 hooks 在远程启动。
多根工作区使用第一个文件夹作为工作目录；需要时用 `workingDirectory` 绑定其他文件夹。
在 Comonad 的 **Settings** 面板改，或改 `~/.comonad/settings.json` 与
`<workspace>/.comonad/settings.json`。

## 下一步

- [模型](/zh/guide/models) — 预设、wire 与本地引用
- [安全](/zh/guide/safety) — 沙箱与审批细节
- [设置](/zh/reference/settings) — `workingDirectory`、`sandboxMode`、provider 设置
