# Comonad Agent for VS Code

本地优先、可审计的 VS Code coding agent——精确控制它能做什么。它用你配置的模型 provider 运行
工具循环——可选择预设（OpenAI、Anthropic、Google Gemini、DeepSeek 等），或使用基于 OpenAI Chat
Completions、Anthropic Messages、Gemini 的自定义端点。默认不配置任何 provider。它记录写过的每个文件，
并在任何内容离开沙箱前询问你。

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

## 为什么是 Comonad

- **本地优先。** 本地 provider 的密钥存在你电脑上 **Comonad Local Model Host** 扩展的
  `SecretStorage` 中，模型 HTTP 流量也从你的机器发出。Remote SSH、WSL 或 Dev Containers 窗口会以
  `local/...` 使用这些 provider；密钥不会穿过远程连接，也不需要隧道。会话、检查点与日志留在运行
  agent 的主机上。
- **精确控制。** **Work mode** 决定存在哪些工具能力：Chat、Read、Edit、Execute 或 Plan。
  **Tool approval** 决定一次调用是执行、询问还是拒绝。**Sandbox mode** 决定每次获准调用运行时的
  读写范围。逐工具规则和网络开关可以进一步收紧；Ask、Auto、Read only、Unrestricted 预设组合了常用设置。
- **Cordis 插件贯穿到底。** 内核、工具、模型适配器与 UI 都是同一个
  [Cordis](https://github.com/cordiverse/cordis) 上下文上的插件，以 `cordis.yml` 的行来配置。关掉
  一行、单独配置，或挂载你自己的插件；一个插件注册的一切——工具、命令、面板、策略钩子——都会随该行一起释放。
- **天然可审计。** 每次工具调用都带有可重建的决策轨迹（`/audit <call_id>`），每个文件写入都按文件记录，不会被静默覆盖。

## 安装

**从 Marketplace 安装**

```sh
code --install-extension zeroDtree.comonad
```

**从本地 VSIX 安装**

```sh
./scripts/reinstall.sh --build-only
code --install-extension comonad-1.0.2.vsix
code --install-extension comonad-local.vsix   # 本地 provider；可选
```

**从源码运行**

```sh
pnpm install
pnpm build
```

在 VS Code 中按 `F5` 启动 Extension Development Host。

然后配置模型：

- **远程 provider** 位于远程窗口的 `~/.comonad/settings.json`，用
  **Comonad: Configure Model Provider** 添加。
- **本地 provider** 位于你电脑上的 `~/.comonad-local/settings.json`，用
  **Comonad Local: Open Model Settings** 添加；key 和 HTTP 请求都留在本地。

模型菜单按 `local/...` 和 `remote/...` 分组；`auto` 优先本地 key-ready provider。Provider 的
**Default model** 只是默认模型，不是白名单。没有默认 provider；请在 **Settings → Models** 添加一个。
DeepSeek 条目可以直接从 `DEEPSEEK_API_KEY` 读取密钥。
用 **Comonad: Open Chat**（`Cmd+Alt+C` / `Ctrl+Alt+C`）打开聊天。

## 五分钟上手

1. 从右侧 Secondary Side Bar 打开聊天。
2. 提一个问题，或描述你想做的改动。
3. 审批提示会内联出现：**Allow once**、**Always allow** 或 **Deny**。
4. shell 与文件改动会显示成工具卡；点击卡片展开命令和输出。
5. 在输入框上方审查待处理文件：**Keep**、**Undo** 或 **Review**。

## 文档

| 开始 | 内容 |
| --- | --- |
| [聊天](/zh/guide/chat) | 会话、输入区、转录、工具卡、`@` 引用 |
| [安全](/zh/guide/safety) | 模式、审批策略、规则、沙箱、密钥 |
| [上下文](/zh/guide/context) | 窗口预算、压缩、`/context` |
| [检查点与审查](/zh/guide/checkpoints) | 变更日志、Keep/Undo、恢复点 |
| [Skill](/zh/guide/skills) | `SKILL.md` 目录、加载阶段、`$name` 提及 |
| [扩展](/zh/guide/extend) | 插件、Hooks、Skills、Subagents、MCP |
| [远程与容器](/zh/guide/remote) | Remote SSH、WSL、Dev Containers |
| [命令](/zh/reference/commands) | 内置与自定义 slash 命令 |
| [工具](/zh/reference/tools) | 工具目录与 MCP |
| [设置](/zh/reference/settings) | 你最可能修改的设置 |
| [架构与开发](/zh/development) | 内核接缝、构建与测试 |

Also available in [English](/).

## 许可证

Comonad Agent for VS Code 使用 **AGPL-3.0-only** 许可证。见
[LICENSE](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/LICENSE)。第三方组件列在
[THIRD_PARTY_NOTICES.md](https://github.com/zeroDtree/comonad-vscode-extension/blob/main/THIRD_PARTY_NOTICES.md)。
