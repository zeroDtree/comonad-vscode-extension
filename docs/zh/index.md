<div align="center">

<img src="/icon.png" width="112" alt="Comonad">

# Comonad

### 面向 VS Code 的 coding agent。模型由你选，它能做什么由你定。

它用你配置的 provider 运行工具循环。
默认不配置任何 provider。

</div>

## Comonad 适合谁？

Comonad 是一个 VS Code 扩展。
模型 provider 由你添加。
Work mode、tool approval 与 sandbox mode 决定一轮能做什么。

如果你自备模型、要明确管理工具权限，或在远程窗口里希望本地 provider 的密钥留在自己电脑上，它适合你。

## 快速开始

### 1 · 安装

在 Extensions 视图中搜索 **Comonad Extension Pack**，或运行：

```sh
code --install-extension zeroDtree.comonad-extension-pack
```

#### VSIX

从 [latest release](https://github.com/zeroDtree/comonad-vscode-extension/releases/latest) 下载 `comonad.vsix` 和 `comonad-local.vsix`，然后：

```sh
code --install-extension comonad.vsix
code --install-extension comonad-local.vsix
```

#### 从源码运行

需要 Node.js 22 或更新、pnpm，以及 VS Code 1.137 或更新：

```sh
pnpm install
pnpm build
```

按 `F5` 启动 Extension Development Host。
要在本地构建可安装的 VSIX：

```sh
./scripts/reinstall.sh --build-only   # 写出 comonad-1.1.1.vsix
code --install-extension comonad-1.1.1.vsix
```

### 2 · 添加 provider

打开 **Settings → Models**。
添加一个 preset 或自定义 endpoint，然后保存 key。
见[模型](/zh/guide/models)。

### 3 · 打开聊天

运行 **Comonad: Open Chat**（`Cmd+Alt+C` / `Ctrl+Alt+C`）。
提一个问题，或描述你想做的改动。
审批提示会内联出现：**Allow once**、**Always allow** 或 **Deny**。
在输入框上方审查待处理文件：**Keep**、**Undo** 或 **Review**。

## 它如何组合

```mermaid
flowchart LR
  UI["VS Code 聊天<br/>面板 · participant"] --> Agent["Agent<br/>图 + 策略"]
  Agent --> Local["本地 ModelHost<br/>comonad-local · 你的电脑"]
  Agent --> Remote["远程 ModelHost<br/>comonad · 远程工作区"]
  Agent --> Tools["工具<br/>文件 · shell · web · VS Code"]
  Tools --> Sandbox["OS 沙箱<br/>sandbox-exec / bwrap"]
  Agent --> Journal["变更日志<br/>影子存储"]
  Journal --> Review["Keep / Undo / Review"]
```

## 它做什么

### 模型

添加主流 API 预设，或基于 OpenAI Chat Completions、Anthropic Messages、Gemini 的自定义端点。
见[模型](/zh/guide/models)。

### 本地与远程宿主

workspace 扩展可以调用远程宿主上的 provider。
**Comonad Local Model Host** 把本地 provider 的密钥和模型 HTTP 留在你的电脑上。
见[远程与容器](/zh/guide/remote)。

### 安全

**Work mode**、**Tool approval** 与 **Sandbox mode** 决定存在哪些工具、一次调用是否执行，以及读写范围。
没有 OS 沙箱时（包括 Windows），可写 shell 会被拒绝，除非进入文档写明的 sandbox mode 与网络组合。
见[安全](/zh/guide/safety)。

### 检查点与审查

文件工具的写入按文件记入日志。
shell 写入不进日志。
见[检查点与审查](/zh/guide/checkpoints)。

### 决策轨迹

`/audit <call_id>` 重建一次工具调用的决策路径。
见[决策轨迹](/zh/guide/audit)。

### 插件、Skills、编排

内核、工具、模型适配器与 UI 都是 Cordis 插件。
Skills 从 `SKILL.md` 目录加载。
编排器记录任务图，并把 ready 节点委派给叶子角色。
见[扩展](/zh/guide/extend)、[Skills](/zh/guide/skills)与[编排](/zh/guide/orchestration)。

## 文档

| 开始 | 内容 |
| --- | --- |
| [聊天](/zh/guide/chat) | 会话、输入区、转录、工具卡、`@` 引用 |
| [模型](/zh/guide/models) | Provider、wire、本地与远程引用 |
| [安全](/zh/guide/safety) | 模式、审批策略、规则、沙箱、密钥 |
| [决策轨迹](/zh/guide/audit) | `/audit <call_id>` 与每次工具调用背后的记录 |
| [上下文](/zh/guide/context) | 窗口预算、压缩、`/context` |
| [图](/zh/guide/graphs) | Mermaid 回合循环 |
| [编排](/zh/guide/orchestration) | 任务图、14 个角色、委派、验收 |
| [检查点与审查](/zh/guide/checkpoints) | 变更日志、Keep/Undo、恢复点 |
| [Skills](/zh/guide/skills) | `SKILL.md` 目录、加载阶段、`$name` 提及 |
| [扩展](/zh/guide/extend) | 插件、Hooks、Skills、Subagents、MCP |
| [远程与容器](/zh/guide/remote) | Remote SSH、WSL、Dev Containers |
| [命令](/zh/reference/commands) | 内置与自定义 slash 命令 |
| [工具](/zh/reference/tools) | 工具目录与 MCP |
| [设置](/zh/reference/settings) | 你最可能修改的设置 |
| [架构与开发](/zh/development) | 内核接缝、构建与测试 |

也可阅读 [English](/)。

## 许可证

Comonad Agent for VS Code 使用 **AGPL-3.0-only** 许可证。
见 [LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE)。
第三方组件列在
[THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md)。
