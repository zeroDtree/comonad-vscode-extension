# Chat

Comonad ships its own chat. Open it with **Comonad: Open Chat** (`Cmd+Alt+C` / `Ctrl+Alt+C`); it
lives in the Secondary Side Bar on the right. The same sessions are available from the `@comonad`
participant in VS Code's built-in chat view.

## Sessions

The title bar has four controls: **Recent Chats**, **Select Messages**, **Settings** and **New Session**.

- A chat enters history after its first sent message.
- **Recent chats** searches titles and message text; the matching line is shown under the title.
- The list shows this workspace's chats by default. Its **This workspace** button switches to
  **All workspaces**, so chats from another folder never mix into the current one by accident.
- `Cmd+N` (`Ctrl+Alt+N` outside the chat) starts a clean session and focuses the composer.
- Right-click a session in the **Comonad** Activity Bar view to rename, delete or fork it.
- Forks are numbered (`Title (fork 1)`, …) and start with a fresh checkpoint identity.

## Composer

Type a prompt, a slash command, or `@` to open the reference picker. Typing `/` at the start of a
prompt opens the command picker — the same list, keys and filters as the `@` picker, with each
command's description and argument hint. `Enter` sends; `Shift+Enter` adds a line.

A pick goes into the prompt itself as a **pill**: the `@query` you typed becomes the pick's notation
at that spot, so the reference sits in the sentence that talks about it. A pill is one unit —
Backspace or Delete removes it whole, the caret never lands inside it, and copying it gives the
notation. Undo brings a removed pill back with the text around it.

Paste or drop images to attach them (up to six per message, 4 MiB each, 12 MiB total). A text paste
of 20,000 characters or more becomes a **Pasted text** chip above the input and travels as a text
attachment (a single paste keeps up to 200,000 characters), so the composer stays small and typing
stays fast; removing the chip drops the block. After the message is sent, its **Pasted text** chip
opens the stored block in a read-only tab. A paste is never a pick: its text stays text, `@` signs
included, and it never becomes a pill. A shorter paste stays inline as text.

The model pill opens one menu with three controls:

| Control | What it does |
| --- | --- |
| **Reasoning** | Thinking effort: Auto, Off, and the rungs the model's catalogue entry declares |
| **Context window** | Auto is the model's own window; a fixed size overrides it for this chat |
| **Model** | The model for new turns; local and remote catalogues are merged |

Model rows are grouped as **Local** and **Remote**; each row carries a `local`/`remote` badge and
the provider's **Default model** carries a `default` badge. The model id remains the stored ref.
The search field filters by display name, model id, provider and scope, so typing `local` finds the
local models. With no providers configured, the menu only offers setup rows — add a remote provider
with **Comonad: Configure Model Provider** or a local one with **Comonad Local: Open Model
Settings**. A remote setup row opened here writes its provider and model to the workspace file (when
the folder is trusted), matching the rest of the composer.

A provider's local or remote **Default model** is used only when that provider is selected without
an explicit model; it does not restrict the provider's other models.

**Max** asks for the deepest thinking the model's catalogue entry accepts. Both the rungs and
their names come from that entry, not from a fixed list: `minimal` and `xhigh` are real rungs, a
model that declares no ladder offers only **Auto** (and **Off**, where it can be turned off), and
a pick the model cannot reach is trimmed to the nearest rung it can — the menu then reads the pick
as `Max → High`. A signed thinking block is replayed on the next request, so a tool loop keeps the
reasoning it already paid for.

**Context window** offers the model's declared window and the fixed sizes below it; a model whose
window is not a round number gets its own row (`200K`). A pick above the declared window is kept —
it is a deliberate override — but the menu says `256K — above the model's 128K`. The window only
sets the budget for compaction; it is never sent to the endpoint.

Below the input:

| Control | What it does |
| --- | --- |
| **Mode** | What the agent may do at all — see [Safety](/guide/safety) |
| **Tool approval** | What happens to a call no rule matched |
| **Sandbox** | The OS-enforced read and write range |
| **Tool cards** | How a tool card starts: collapsed (default), preview or open |

Every pick in the chat composer is saved to the active chat's **Session** scope, not to a
settings file. The Model, Reasoning and Context window menus, the Mode, Tool approval and Sandbox
pills, and the plan card's **Build** all follow this rule. A new chat starts from the current
User/Workspace values; a fork copies its source chat's Session values. Use **Settings → Scope →
Session → Reset chat** to clear every override for the active chat.

**Context** is set under **Agent**; set it while the Session scope is selected to change it for this
chat, or in User/Workspace to change the default for new chats. **Display** is under **UI** and
**Network** under **Policies** (or with **Comonad: Toggle Network**).

**Tool cards** is the `comonad.toolCard` setting. Its three modes:

| Mode | Card starts as |
| --- | --- |
| `collapsed` | Header only (the default) |
| `preview` | Folded, with the first five output lines |
| `open` | Open, with the command and full output |

Changing the mode redraws the transcript and resets per-card toggles. A click still toggles one card.
**Auto-collapse thinking & tool calls** (Settings → UI) makes the process fold away when a reply
finishes, while **Hide process** in a turn footer does the same for one turn; once folded, a small
**› Process** anchor above the answer opens it again.

## Transcript

A **turn** is one prompt plus every step the agent took for it: thoughts, text and tool calls, in
order. A live turn and the same turn after a reload use the same renderer, so a refresh never changes
its shape.

- **Thinking** is folded into a *Thought* line; it reads *Thinking…* while the model is still
  reasoning and settles on a duration.
- **Tool cards** show the model's one-line description as the title, the utilities the command used
  (`ls, echo, find, sort`), the duration, and a preview or the full command and output. A hover `…`
  menu copies the command/arguments or the output. Failed calls are outlined in the error color.
- **Step timers** climb live and settle on the duration the extension measured.
- **Turn footer** shows *Worked for 12s · 3 tools*, or *Working…* / *Stopped*, plus copy, fork and
  regenerate actions. A finished turn with thoughts or tool calls also offers **Hide process**;
  **Show process** in that same footer button, or the **› Process** anchor above the answer, brings
  them back. **Settings → UI → Auto-collapse thinking & tool calls** makes hiding the default once a
  reply finishes.
- **The Task Graph** is a pill beside the model picker whenever the chat has a graph: accepted/total
  plus a status dot. Clicking it opens the Agent-Map-style **Task Graph** modal — the chat/orchestrator
  as the root card, one card per task with its state (a rejected node names the rejection code, e.g.
  `stopped`), duration and token total, and a chip for every worker/verifier child with its own
  duration and tokens. A child chip opens that read-only session; **← Back** returns to the map.
  Every live card carries **Stop**, the header carries **Stop all (n)**, and an interrupted card
  carries **Resume**; the same Stop sits on a delegation card and in the child overlay. A user stop
  interrupts: the transcript and its writes stay, and Resume continues the same session.
  The pill and the map follow `orchestrator/changed` while the turn runs.
- A `write_plan` call renders a **Plan ready** card; an `edit_plan` call renders a **Plan updated**
  card. Both carry **Preview** and **Build plan**. Build plan switches the chat to Edit or
  Execute, archives the research task graph and sends a new implementation turn; the build turn starts
  with a fresh graph and the plan file as its handoff.
- **A delegation opens its conversations.** A `delegate`/`resume` card carries the task's state
  plus an **Open** link named for the worker's role (for example **Open coder**) and **Verify** for
  the active verifier; both links follow the task as it moves from running to verifying. The
  read-only overlay lists the task's worker and verifier sessions as chips, marks which one is
  finished or working, and switches between them. It shows the child's prompt, steps and tool
  results and follows the run as it works; **← Back** returns to the parent chat unchanged.
- **Display** (Settings → UI) switches the whole transcript: **Rendered** folds thoughts and draws tool cards,
  **Token** shows assistant text plus a call count, **Raw** shows the full record as plain text.

### Editing and regenerating

A long prompt folds to the **Long prompt height** set in Settings → UI (10 lines by default);
**Show more** opens the rest. A user prompt carries a **pencil**. It turns the bubble into the
composer itself; sending replaces that prompt and every later turn. The prompt comes back with its
pills where you wrote them. A pill you keep reuses the stored snapshot — the file is not read
again — while a pill you delete
drops that reference from the resent message, and the text around the pills stays yours to change.
Picks cannot be added from the editor: the notation is not parsed, so `@src/auth.ts` typed there
is just text — use the composer's `@` picker for a new message. A prompt stored before pills
existed has no offsets to restore them from: its references show as a read-only chip row in the
editor and are kept as they are, a file, folder or symbol pick as a locked chip and an image or PDF
among them with no chip but with the message. If the agent wrote files at or after that turn, the
editor offers **Restore files too**. **Regenerate** on the newest turn does the same for its reply.

### Deleting messages

The title bar's **Select Messages** control, the **Comonad: Select Messages to Delete** command, or
the trash on a prompt starts a selection. Click the first turn you want gone: it and every later turn
are highlighted, and the bar above the composer counts them. **Delete…** asks for confirmation in a
modal with the exact number of turns and messages; **Cancel**, `Esc` or dismissing the dialog leaves
the chat unchanged.

Deletion follows SillyTavern's rule: the selected turn is removed too, together with every later
message — replies, tool calls and their results, fold markers and quiet cards. The cut always falls
on a user prompt, so a tool call can never be left without its result. A summary that covered a
removed message is dropped; a summary of a kept prefix stays.

Files the agent wrote are **not** restored: they remain in the Changes panel for Keep/Undo. Child
sessions, the Task Graph, usage totals and the audit trail are kept as well. Deletion is one-way;
fork the chat first if you want a copy. It is refused while a turn is running or paused, or while any
task is queued, running or verifying. Compaction never deletes messages; only this explicit action
cuts the transcript.

### Generation types

The ▾ beside **Send** offers six generation types:

| Type | Effect |
| --- | --- |
| Normal | Answer the box |
| Continue | Carry the last message on as one message |
| Impersonate | Write your next message into the composer |
| Swipe | Add another version of the last reply |
| Regenerate | Run the last prompt again |
| Quiet | Generate without writing to the transcript; the reply, its thinking, read-only tool calls and tool images are kept as a copyable card at the place it was asked, dismissable on its own and kept across reloads |

Replies with several versions show `‹ n/m ›` in the turn footer.

## References

`@` opens the picker; it does not make anything a reference. Typing `@` in the composer lists
**Files**, **Folders**, **Symbols** and **Current selection**. Only the item you pick becomes a
reference: it is written where you typed it, as a pill in the prompt, and the pill shows the pick
as notation:

```text
@src/auth.ts              source info only (path and line count)
@src/auth.ts:9-13         lines 9–13
@src/lib/                 folder overview
@symbol:src/auth.ts:AuthService
```

A pill is part of the text: Backspace or Delete takes it whole, the caret never lands inside it, and
copying it gives the notation. A message carries at most 20 references; picking the same item twice
makes two pills and still one reference.

Nothing else counts. `@src/auth.ts` typed by hand stays prose and reads no file. `@scope/pkg`, an
email address, or a `@` inside a pasted log is prose too: a terminal paste that mentions
`@cordisjs/plugin-timer` adds no reference and no error note. A message may be references only, with
an empty input.

Two settings under **Settings → UI → Context search** decide what the `@` picker and a folder
overview leave out. **Skip `.gitignore` files in `@` search** (on by default) hides paths matched by
the workspace's `.gitignore`; **Skip `.comonad` in `@` search** (on by default) hides the workspace's
`.comonad` even when it is gitignored. Both affect automatic discovery only: an explicit `@path`,
Current selection and the agent's file tools still work, and fixed build/VCS folders
(`node_modules`, `.git`, `dist`, …) are always hidden. An editor you already have open stays
referenceable even when its path would be ignored.

Matching ignores case and full-width/half-width differences. A Chinese name also matches by pinyin —
the full reading (`guangyi`) or its initials (`gy`) — always after literal matches. A full-width `＠`,
`／` or Chinese punctuation typed by an IME is treated like its ASCII form.

With the chat showing in the window's side bar, select code in an editor and press `Cmd+L` (`Ctrl+L`)
to add the selection as a pill at the caret. The chord follows that side bar: switching it to
another agent's chat releases `Cmd+L`, a collapsed side bar keeps it once Comonad has been used, and
an open Comonad chat panel keeps it regardless.

References are resolved when the turn runs, with numbered lines, sandbox read scope and deny rules
applied. A missing or denied reference turns its pill red and adds one short line to the prompt
naming it and the reason — the turn still runs, and no absolute path is sent. A reference the
context budget drops keeps its pill, struck through, and is not sent to the model. A pill is
dimmed while its file is still being read.

The notation is display only: the composer sends the pick itself — kind, path and, for a file, the
line range — and nothing reads that notation back. The model gets the prompt body first, your
prose with each pick's notation where you wrote it, and the resolved references after it.

A bare `@src/auth.ts` adds **source information only**: the path and a line/size count, never the
body. Use `@src/auth.ts:9-13`, **Current selection**, or `@symbol:…` when you want the contents in
the prompt; in Agent mode the model can also open the file with its read tool. A whole-file pick is
for saying *which* file you mean, not for pasting it. The contents themselves are always an
attachment, never spliced into the sentence.

Resolved references are **part of that user message**: they are kept with the prompt, survive a
reload, and are reused by swipe, regenerate, continue and edit. They are a snapshot — a later turn
does not re-read the file. Ask the agent to use `read_file` when you want the current contents.

A referenced file can be an image or a PDF too. Images become image content; PDFs become page-marked
text when the optional **PDF documents** plugin is installed (see [Images and PDFs](#images-and-pdfs)).

A sent prompt keeps its pills inline. A file or symbol pill opens in the editor with its line
range selected; a folder pill stays read-only, and a pick that resolved to a PDF reads as its pill
alone. An image pick keeps its pill and adds its thumbnail under the message. A prompt stored
before pills existed has no offsets to paint, so its references fall back to a chip row under the
body. The `@` text in a body — old or new — is plain text: it is not parsed and not clickable, and
only pills and stored chips open anything. A pill still in the composer is clickable the same way:
clicking it opens its target — a skill pill opens that skill's `SKILL.md` — and only a folder pill
merely places the caret.

## Summary and full history

When a chat is compacted, a summary card heads the transcript. The original turns are still in the
chat record and sit folded under **Show original messages**; **Load older messages** pages further
back through the canonical transcript. **Rebuild** or `/summarize --rebuild` rewrites the summary from
the full history. Compaction never deletes chat messages or moves restore points.

## Images and PDFs

`read_file` reads PNG, JPEG, WebP and GIF images and sends them to the model (up to 4 MiB each).
Prompts and tool results show thumbnails in the transcript. Image bytes live in a content-addressed
store; the session keeps only the reference. A model that refuses images is remembered for that chat,
and the request is retried as text.

The composer accepts PDFs from the `@` picker, by drag or by paste. `comonad-plugin-pdf` extracts
their text page by page, up to 20 pages per PDF and 40 across a message. Scanned PDFs have no
extractable text and say so; OCR is not part of the plugin. Install it from **Settings → Plugins →
Install… → PDF documents**. Without it, a PDF reference gets an installation hint instead of being
decoded as text.

## Next

- [Safety](/guide/safety) — modes, approvals, rules and the sandbox
- [Checkpoints and review](/guide/checkpoints) — what happens to files a turn writes
- [Commands](/reference/commands) — every slash command
