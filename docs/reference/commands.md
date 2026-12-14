# Commands

Type a slash command in the composer, or run the matching command from the palette. `/help` lists the
commands currently registered, including plugin commands.

Typing `/` at the start of a prompt opens a picker with every command, its description and its
argument hint (for custom commands, the frontmatter's `argument-hint`). Keep typing to filter;
`↑`/`↓` move, `Tab` completes the name, and `Enter` runs an exact name or completes a partial one. A
space closes the picker and begins the command's arguments. Only a `/` at the start of the prompt is
a command — elsewhere it is ordinary text.

## Core commands

| Command | Purpose |
| --- | --- |
| `/help` | List commands |
| `/review [focus]` | Review pending changes without editing |
| `/summarize [notes] [--rebuild]` | Extend the model-context summary; `--rebuild` rewrites it from the full chat (`/compress`, `/compact`) |
| `/clear`, `/new` | Start a fresh session |
| `/fork` | Fork this session and keep exploring |
| `/context` | Window, budget breakdown and the last request's usage |
| `/status` | Work mode, approval policies, sandbox mode, model, workspace and usage |
| `/cost` | Token usage for today and the session |
| `/permissions` | Capabilities and the full policy: rules, approval policies and sandbox mode |
| `/clean [--all] [--dry-run]` | Remove stale session scratch trees; `--all` ignores the retain window, `--dry-run` reports only |
| `/audit [call_id]` | Recent decision terminals, or one tool call's authorization path |
| `/model` | Switch the active model |
| `/continue` | Carry the last message on |
| `/impersonate` | Write your next message for you |
| `/swipe` | Generate another version of the last reply |
| `/regenerate` | Generate the last reply again |
| `/quiet [text]` | Generate a reply without adding it to the transcript; it is kept as a copyable card at the place it was asked, with its thinking, read-only tool calls and tool images, dismissable on its own and kept across reloads |
| `/init` | Create a `COMONAD.md` project instruction file |
| `/export` | Export the session as Markdown |
| `/resume` | Resume a suspended (waiting for approval) turn |
| `/skills [name]` | Browse skills: list the ones you can mention, or show one skill's metadata |

## Skills

`/skills` only browses: it lists the skills you can mention with their source and scope, and
`/skills <name>` shows one skill's metadata and file path without starting a turn. A skill runs only
through a `$name` mention in an ordinary message — `$demo summarize the notes` injects the skill's
instructions into that turn and runs it. One message may mention several skills, and a mention lasts
for its own turn only; a later turn needs the mention again. An unmatched `$name` stays literal with
a hint. A name that exists in more than one source answers with the candidates to mention by id,
and a skill with `user-invocable: false` cannot be mentioned — it is left to the model. Every
mentioned skill is audited with `via: "mention"`. Typing `$` in the composer opens skill completion.
See [Skills](/guide/skills).

## Custom commands

A custom command is a Markdown file under `.comonad/commands/*.md`. Optional frontmatter:

```markdown
---
description: Explain a file
argument-hint: <path>
allowed-tools: read_file
model: deepseek-flash
---

Read `$ARGUMENTS` and explain what it does.
```

- `$ARGUMENTS` is replaced with the command's arguments. Skill mentions are not scanned inside a
  command's arguments, so `$ARGUMENTS` and other `$` placeholders keep their meaning.
- `` !`shell` `` runs a shell command and inserts its output.
- `@` references use the same resolver as the composer (files, folders, symbols and line ranges).
- `allowed-tools` restricts the turn; `description` and `argument-hint` appear in `/help`.

## Next

- [Chat](/guide/chat) — the composer and generation menu
- [Safety](/guide/safety) — what a command's turn may do
