# 远程与容器

Comonad 现在由两个扩展组成：

- **comonad**（`extensionKind: ["workspace"]`）在工作区所在机器运行 Agent、工具、终端和 Session。
- **comonad-local**（`extensionKind: ["ui"]`）运行在你的电脑上，持有模型 API Key，并从本机发出模型 HTTP 请求。

在 Remote-SSH 窗口中，两个扩展宿主会同时存在。Agent 仍在远端，但模型请求通过 VS Code 的跨宿主命令通道交给 `comonad-local`；本地扩展从自己的 `SecretStorage` 读取密钥，并从你的电脑访问模型接口。

## 凭证

API Key 只保存在 `comonad-local` 的 VS Code `SecretStorage` 中，不会发送到远程工作区或 `~/.vscode-server`。Provider 配置仍然放在 Comonad 的 settings 中，因为 base URL、模型名等不是秘密。只要本地安装了 `comonad-local`，`http://127.0.0.1:3425/v1` 这样的本地地址在远程窗口中也可以使用。

第一次访问新的 endpoint 时，`comonad-local` 会在本地弹出确认；允许一次后会写入本地端点权限。

## 安装两个扩展

在远程窗口安装 `comonad`，在本地安装 `comonad-local`。`comonad-extension-pack` extension pack 可以一次安装两者，VS Code 会按各自的 `extensionKind` 放到正确一侧。使用 VSIX 时，把 `comonad-local-<version>.vsix` 装在本地，把 `comonad-<version>.vsix` 装在远程窗口。

## 没有本地扩展时的 fallback

如果 `comonad-local` 不可用，`modelHost=auto` 会回到原有的远程直连路径；此时 loopback provider 仍然指向远程机器。也可以显式设置 `modelHost=direct`，或继续使用 SSH 配置：

```text
Host devbox
  HostName devbox.example.com
  RemoteForward 11434 127.0.0.1:11434
```

然后在远程窗口使用 `http://127.0.0.1:11434/v1`。这个旧 fallback 保留给无法安装本地 UI 扩展的用户。

## 沙箱

Linux 使用 `bwrap`，macOS 使用 `sandbox-exec`。两者都不可用时 —— 服务器和 Windows 上很常见 —— `/status`、聊天和设置面板会显示 **no OS sandbox**；除非 sandbox mode 是 `danger-full-access` 且网络开启，shell 命令会被拒绝。请在远程安装 bubblewrap，或明确接受无约束命令。

## 其他内容仍在远程

Session、审计日志、checkpoint 和 tokenizer 文件位于远程扩展的 global storage；MCP server 和 hooks 在远程启动。多根工作区使用第一个文件夹作为工作目录；需要时用 `comonad.workingDirectory` 绑定其他文件夹。

## 下一步

- [安全](/zh/guide/safety) —— 沙箱与审批细节
- [设置](/zh/reference/settings) —— `workingDirectory`、`sandboxMode`、`providers`
