# Comonad Local Model Host

This is the local companion extension for Comonad. It runs on the machine that
shows the VS Code window (`extensionKind: ui`) and owns local model providers.

- Provider configuration: `~/.comonad-local/settings.json`
- API keys: this extension's VS Code `SecretStorage`
- Model HTTP/SSE: sent from this machine
- Remote `comonad` calls it through `comonad.local.rpc` using `model.*` methods

Use **Comonad Local: Open Model Settings** to add, edit, probe and delete local
providers in a form, and **Set Model API Key** to store a key locally. The
**Default model** field is used when a provider is selected without an explicit
model; it does not hide the provider's other models. The remote model menu shows
these providers as `local/<provider>:<model>`; remote providers use
`remote/<provider>` or their legacy unscoped id.
