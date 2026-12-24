# Models

Comonad ships with no provider configured.
Add one in **Settings → Models** before the first chat.
A preset fills the base URL and the default key source; it does not create a provider until you add it.

The workspace extension owns **remote** providers.
**Comonad Local Model Host** owns **local** providers on the machine that shows the VS Code window.
The model menu merges both catalogues.

## Add a provider

1. Open **Settings → Models**.
2. Add a preset, or a custom endpoint on OpenAI Chat Completions, Anthropic Messages or Gemini.
3. Click the provider row to edit its base URL, default model, wire and key. Raw JSON stays under Advanced.
4. Save the API key, or point `keyEnv` at an environment variable.
5. Open the chat with **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`).

Remote providers are also added with **Comonad: Configure Model Provider**.
Local providers are added with **Comonad Local: Open Model Settings**.

A provider's **Default model** is used when that provider is selected without an explicit model.
It does not hide the provider's other models.

## Presets

| Preset | Base URL | Key |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | saved in the setup flow |
| Anthropic | `https://api.anthropic.com` | saved in the setup flow |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| GLM (Zhipu) | `https://open.bigmodel.cn/api/paas/v4` | `ZAI_API_KEY` / `ZHIPUAI_API_KEY` / `GLM_API_KEY` |
| Kimi (Moonshot) | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` / `KIMI_API_KEY` |
| MiMo (Xiaomi) | `https://api.xiaomimimo.com/v1` | `MIMO_API_KEY` |
| Qwen (DashScope) | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `DASHSCOPE_API_KEY` |
| OpenCode Go | `https://opencode.ai` | `OPENCODE_API_KEY` |
| Custom | any compatible base URL | saved in the setup flow |

Notes that the table does not carry:

- Kimi's international base is `https://api.moonshot.ai/v1`. Keys are site-specific.
- MiMo Token Plan uses a regional base; override `base` on the entry.
- Qwen also accepts a workspace-specific regional base.
- OpenRouter model ids contain slashes and may contain `:` suffixes.
- GLM-5.3 and GLM-5.4 always think. When `/models` cannot answer, the built-in catalog is used.
- OpenAI and Anthropic have no default `keyEnv`; the setup flow stores the key.

Settings keys for providers are listed in [Settings](/reference/settings#model).

## Wires

A **wire** is an API family: OpenAI Chat Completions, Anthropic Messages, or Gemini.
One origin may speak several wires.
The model catalog names each model's family, and that family selects the wire.

OpenCode Go sends `claude-*` through the Anthropic Messages API and `deepseek-*` through Chat Completions.
A model whose family the provider does not declare is hidden from the menu and refused with a clear error.

`"wire"` on a provider entry pins one wire for a custom gateway.
`"timeouts"` overrides the connect, idle and progress clocks.
A silent stream then fails with `timeout` naming the phase.

Window, output cap and thinking rungs are folded field by field: entry override, then the endpoint listing, then the provider's built-in table.
See [Settings](/reference/settings#where-a-model-s-facts-come-from).

## Local and remote refs

| Ref | Where the request runs |
| --- | --- |
| `local/<provider>[:<model>]` | Your computer, through Comonad Local Model Host |
| `remote/<provider>[:<model>]` | The workspace host |
| a bare `provider[:model]` | The remote host |
| `auto` | A key-ready local provider first, then a key-ready remote provider |

With no providers, `auto` is not runnable.

Remote provider keys live in the workspace extension's `SecretStorage`.
`keyEnv` reads the environment of the host that owns the provider.
Local provider keys live in the local extension's `SecretStorage`.
The remote extension sends model refs, messages, tools and options.
The local host resolves its own provider, endpoint and key.

Local providers live in `~/.comonad-local/settings.json`.
They do not appear in the remote `~/.comonad/settings.json`.
See [Remote and containers](/guide/remote).

## Local bridge

The local bridge is a lease.
Use refreshes it.
The next model call reconnects after idle windows, laptop sleep, or a local extension-host restart.

If the Models page reports a disconnect:

- **Reconnect** on that page, or
- **Comonad: Reconnect Local Model Host** from the command palette.

A disconnect does not delete local model rows.
They stay visible, marked stale, and become usable again after the reconnect.

Saving or deleting in **Comonad Local: Model Settings**, setting or forgetting a key, or hand-editing `~/.comonad-local/settings.json` notifies an open remote window.
The remote side re-reads only the local catalog.
The 60-second refresh and the Models **Refresh** button remain the fallback when a notification cannot be delivered.

## Bundled plugins

Markdown math (KaTeX) ships with Comonad and is installed by default on first run.
Disable or uninstall it in **Settings → Plugins**.
The decision is remembered.

PDF documents stays opt-in.
Install it from **Settings → Plugins → Install… → PDF documents**.

## Next

- [Chat](/guide/chat) — the model menu and session picks
- [Remote and containers](/guide/remote) — which extension owns which host
- [Settings](/reference/settings) — `model`, `providers`, `modelRoutes`
