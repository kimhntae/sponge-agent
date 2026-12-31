# CLI REPL

An interactive interface for talking directly with the agent from the terminal.

The CLI is a pure client that connects to the Gateway over WebSocket.

## Running

```bash
sponge chat
```

`sponge chat` starts the Gateway automatically and connects the CLI in one step.

The first time you run it, two things come before the chat screen. With no settings yet, `[sponge] Setup is needed. Starting the setup wizard...` appears and the setup wizard opens; with no project yet, you pick your first project — `[1] Light` (same as Enter; a daily project, `daily`, is created for you) or `[2] Proper` (name the project, then fill in its settings in the chat). If the config file is broken, neither the wizard nor the Gateway starts: only `The config file is broken, so the setup wizard is not started …` is shown and it exits — fix or delete the file, then run it again. Full flow → [01-installation.md](01-installation.md#run)

To start the Gateway and the CLI separately during development:

```bash
pnpm gateway   # terminal 1: start only the Gateway
pnpm cli       # terminal 2: connect only the CLI
```

Production (after `pnpm build`):

```bash
node dist/entrypoints/gateway/index.js   # terminal 1
node dist/entrypoints/cli/index.js       # terminal 2
```

When the `❯ ` prompt appears, you are ready.

```
❯ Hi, can you introduce yourself?

Hi! I'm Sponge's AI agent.
I can carry on the conversation and help with all kinds of tasks.

❯ Do you remember our earlier conversation?

Yes, I do...
```

Responses are streamed as they are generated. Markdown in an answer (bold, italic, code, code blocks, headings, lists, numbered lists, links, horizontal rules, tables) is drawn with formatting, and looks the same while it streams. A table that fits the terminal width is drawn with aligned columns; one that does not becomes one list line per row.

Exit: `Ctrl+C`, `Ctrl+D`, or `/exit`. Typing just `exit` or `quit` (any case) without a slash also exits — you cannot send either word alone to the agent. A lone `q` is sent as an ordinary message. On exit, one line tells you whether the Gateway stopped too, and if it stayed up, why → [03-gateway.md](03-gateway.md#what-sponge-chat-tells-you)

### When the connection drops

If the connection to the Gateway drops, `Lost the gateway connection — reconnecting. Anything you type meanwhile is not delivered.` appears once and the CLI tries to reconnect at 1, 2, 4, 8, 16 and 30-second intervals. Once it is back, `Reconnected to the gateway.` appears and you can carry on. If it cannot reconnect within a minute, it shows `Could not reconnect to the gateway — please restart sponge chat.` and the CLI exits.

A message or a `/skills new` you send with `Enter` while there is no connection (including while the Gateway is starting) stays in the input box, with `Not connected to the gateway, so the message was not sent.` above it. It is not sent on its own; press `Enter` again once connected.

If it reconnects but cannot rejoin the conversation, you get `Reconnected, but could not rejoin the conversation — <cause>. Please restart sponge chat.`

If the drop happened while the agent was answering, that answer is closed on screen with `The gateway connection dropped, so this response's result never arrived. …` — the Gateway may still have finished it, so send it again if needed.

---

## Reading the status bar

A single line below the input box shows the current state. When the width is narrow, it is truncated from the right.

```
● daily · cc-sonnet · ↑175 ↓14.4k (14.6k total) · generating · 3s
```

| Item | Meaning |
|------|------|
| `●` | Running (absent when idle) |
| `daily` | The project the current session is bound to |
| `● BYPASS` | `/bypass on` has turned off the approval prompt for folders outside the project — shown the whole time it is on ([10-folder-access.md](10-folder-access.md#bypass--skip-asking-for-outside-access)) |
| `🔒 memory off` · `🔒 write off` | What is **blocked** in this session — see below |
| `⇄ telegram` | A Telegram chat is connected to this project |
| `⟳ schedule running` · `⟳ schedule in 3m` | One of your schedules is running now or runs within 10 minutes |
| `⟳ system job running` | sponge is tidying this project (distillation, structure review, …) or running a job that belongs to no project (pruning old records, …) in the background — another project's work is not shown |
| `cc-sonnet` | **The model the previous run actually used** (the selected model before the first run) |
| `⚠ gpt-5` | Warning that a **fallback model was used** because of a provider outage — see below |
| `↑` / `↓` | Cumulative input/output tokens for the session (per-model breakdown via `/usage`) |
| `generating` · `3s` | Current activity and elapsed time |

### The run face

One row right above the input box shows the sponge character's face, with what it is doing now.

| On its screen | Meaning |
|------|------|
| `• • •` (lighting up in turn) | Thinking, or waiting for the first words of the answer |
| `>_` (blinking) | Running a tool or writing the answer — for a tool, its name and input are beside the face |
| `!` | Waiting for you to answer the approval window |
| `✓` | The last run finished — with how long it took; it stays until you send the next message |
| `x x` | The last run stopped on an error — it stays until you send the next message |

A run you stopped yourself leaves no face. In a terminal with fewer than 256 colors (or with `NO_COLOR` set), or a window narrower than 40 columns, there is no face; only a run in progress is shown, as text. The character on the start screen follows the same color rule, and below 72 columns it gives way to a box.

The start screen's character moves a little until you send your first message — it blinks now and then, smiles and shows `HI` when this is the first chat on this computer, and shows an exclamation mark when there is a connection warning (a `⚠` line). Once you send something or open a window it stops on that face. In a short window it is still from the start.

### The `🔒` badge — session isolation

Nothing is shown in the usual session where the owner talks directly. A badge means
something is blocked in that session, and **two things are shown separately**:

| Badge | Meaning |
|------|------|
| `🔒 memory off` | The project's personal memory (`memory.md`, `todo.md`, daily logs) is **not read** |
| `🔒 write off` | File-modifying and command-executing tools are **blocked** — sessions where the input does not come from the current owner |
| `🔒 memory·write off` | Both |

"Why doesn't it remember yesterday's conversation?" and "Why is it refusing to edit files?" have **different causes**.
Scheduled-run (cron) sessions run without reading or writing memory (`memory.md`, `todo.md`, the daily log) or the user profile.

### 🪟 Several windows of one project

CLI windows of the same project share one session. What one window sends, answers and stops shows live in the others, and an approval dialog (`confirm`) appears in every window — **the first window to answer wins**, and the others close the dialog with a one-line notice. When one window runs `/clear` or `/resume`, the other windows follow to that conversation (with a one-line notice); a newly opened window draws the recent conversation at start and follows a run in progress. When your own Telegram 1:1 shows the same conversation, its turns show live too, marked `[telegram]` (the approval dialog stays in Telegram — see the [sessions guide](04-sessions.md)).

### 📬 Missed results

Scheduled (cron) results, security warnings and sponge's maintenance notices (structure cleanup proposals, a system job that keeps failing) are shown only in the **CLI window that has that project open**. Anything that arrives while no window is open
is kept, up to the 20 most recent per project, and shown on the start screen as `📬 N missed results` the next time you open `sponge chat` for that project
(if there are more than 20, `(M more before that)`). A notification that has been shown once does not appear again. Conversations held on Telegram and progress during scheduled runs
do not appear in the CLI window. Results of schedules created on Telegram go to Telegram while that chat is on the same project;
if the chat has moved to another project, they go into this inbox (Telegram gets a one-line notice only — see [Telegram](05-telegram.md)).
The first line of a result, `⏰ [daily] <schedule name>`, names the project the schedule belongs to.
If the schedule had attached files to the result, a terminal cannot receive them, so the end of that entry's text gets a `📎 <path> — a terminal cannot receive files, so it was not sent.` line with the path only.
If the inbox file is broken or cannot be read, a `⚠️` warning line comes first on the start screen — for a broken file that was moved aside it gives the number of notifications lost (when it can be counted) and where the file was moved, and is shown once. An unreadable file is left in place, so its warning shows once each time the Gateway starts (check the permissions of the state folder). The same line is added to the Telegram notice.

If a scheduled task runs **5 minutes or more late** because the computer was asleep or the Gateway was off, the second line of the result shows
the original scheduled time and the actual run time, as in `(10-08 22:18 scheduled · 10-09 00:01 ran — 1 hour 43 minutes late)`
(the same in CLI and Telegram). The agent is also told the original scheduled time, so an instruction like "today's summary" is handled relative to the date it was scheduled.
The `[MM-DD HH:mm · scheduled result]` at the start of each entry in the missed-results list is the time it arrived and its kind — `scheduled result`, `security alert` or `notice` (a maintenance notice from sponge). Security alerts are shown in the warning color.

### `⚠` warning — provider fallback

If `⚠` is placed before the model name and the color changes, it means **a model other than the intended one (the model picked with `/model`, or the default model) answered**.
The next candidate is used automatically when the intended model fails this time, or is skipped because it is in cooldown after an earlier billing limit, rate limit, authentication error, or similar.

The name shown then is not the model you picked with `/model` but **the model that actually produced the answer**.
If you think "the answer quality seems different than usual", check this indicator first.

Besides this indicator, the conversation gets a one-line notice once when another model starts answering and once when the intended model answers again → [09-troubleshooting.md](09-troubleshooting.md)

The warning is updated **per run** — it disappears automatically once the intended model answers again.
Nothing is shown normally.

---

## Slash commands

Input starting with `/` is not passed to the agent; the REPL handles it directly.

### Built-in commands

| Command | Action |
|--------|------|
| `/help` | Print available commands, input shortcuts, and the active skill list (the skill list is the same one `/` autocomplete uses — to also see drafts awaiting approval, use `/skills`) |
| `/clear` | Start a new conversation — resets the screen, token counter, and model display, and **also starts a new server session** so the agent does not remember the previous conversation. The previous record is kept as a file |
| `/resume` | Lists your conversations in this project (newest first, with the channel each started in and a first-line preview — including ones you had going in Telegram) and moves to the one you pick — the last 10 turns are redrawn on screen (turns from another channel carry a mark such as `[telegram]`) and the agent continues with that conversation's context. Refused while a run in that conversation is in progress or the context is being compacted. In the picker, move with ↑↓, switch with Enter, and close with Esc. Outside a terminal (a pipe, etc.) you get a text list headed `N conversations (newest first):` with a note that the picker opens only in an interactive terminal. The list always shows the conversation you are in, marked `(current)`; picking it does not move anything and says `This is already the current conversation`. |
| `/session` | Show the current session's `sessionKey` on one line |
| `/model` | Open the interactive model selection picker |
| `/project [list \| use <name> \| new <name> [description] \| delete [<name>]]` | Switch, view, create, or delete projects — with no argument it opens a list to pick a project with the arrow keys and Enter (this list only switches — the commands to create and delete are written under its title); `list` shows a table of name, description, last conversation, and number of schedules, fitted to the terminal width (the current project is marked `●`; it only shows, it does not switch). Switching continues this conversation with that project's history and files, and the screen changes to that project's recent conversation (it is cleared if there is none). `new` creates right away, moves into the new project like a switch (the screen is cleared), and the agent drafts the settings (the same flow as [05-telegram.md](05-telegram.md)). `delete` opens a list of the projects that can be deleted (a name skips the list) and deletes only after you answer yes to "Delete it?" (the dialog opens with "No" selected, so pressing Enter alone deletes nothing) — no or Esc deletes nothing. Deleting does not erase the project folder, conversation history, or scheduled tasks; it moves them to a single place, `~/.sponge/state/archive/<name>-<date>-<time>/` (UTC) (`home/`, `state/`, and `shared/`), and stops that project's schedules — you can `new` the same name again. A project with running tasks, one this channel is currently bound to, or one another CLI window has open cannot be deleted (close that window or switch to another project first, then delete). There is no command to restore it |
| `/skills [list \| show <name> \| approve <name> [--user] \| new <name> \| delete <name> \| trash \| restore <entry> \| on <name> \| off <name>]` | List, view, approve, create, delete, and restore skills, and turn bundled skills on and off (see [below](#skill-management-skills)) |
| `/abort` | Abort the currently running task |
| `/compact` | Summarize and compress the current context with AI. The same session is kept, so the compressed state persists after reconnecting. It also runs automatically when the context reaches 80% or an answer is cut off because the context filled up. If you run it while the agent is answering, it compacts after that answer finishes. A progress indicator is shown while compressing, and messages sent in the meantime are delivered in order after compression finishes. The conversation on screen is not cleared; a `[compact]` summary line is added below it. If the gateway connection drops or no answer arrives within two minutes, the CLI says no result arrived and releases input (the gateway may still have finished compacting). The summary is made by the current default model (a change made with `/model` counts from the next summary). With nothing to shrink you get `[compact] No compaction needed — <reason>` (for example `the context is already small enough`, or `There is no conversation to compact yet` for an empty session), and on failure `[compact] Context compaction failed: <cause>`. Once the context is 60% full, a warning line `⚠ Context low (N% remaining) · Run /compact to compact & continue` appears just above the status bar — dim red from 60%, red from 80% (when automatic compaction runs); the line follows the language setting |
| `/usage` | Show **how much** was used (cumulative per model) and **what** fills the context (per section) on a full screen — close with `esc` or `q` (see [below](#viewing-token-usage-and-context-composition-usage)) |
| `/context [<key> <value>\|clear]` | Temporary notes valid only in this session (see [below](#temporary-session-notes-context)) |
| `/grants [revoke <number>]` | List and revoke approvals for folders outside the project ([10-folder-access.md](10-folder-access.md)) |
| `/bypass [on \| off]` | Toggle opening folders outside the project in this session without an approval prompt — owner sessions only; with no argument, shows the current state ([10-folder-access.md](10-folder-access.md#bypass--skip-asking-for-outside-access)) |
| `/structure [apply [number,number] \| reject \| undo \| rename <number> <new path>]` | View the cleanup proposal produced by the weekly structure check, and apply, reject, or undo it ([10-folder-access.md](10-folder-access.md#structure-cleanup-proposals-structure)) |
| `/browser login <address> \| clear \| history` | Open a login window in the project browser to log in yourself, erase the login state, or show its visit history ([07-mcp-bash.md](07-mcp-bash.md#logged-in-window-browser-login)) |
| `/exit` | Exit the REPL |

### Viewing token usage and context composition (`/usage`)

`/usage` opens a **temporary full screen** that covers the conversation. Four chapters are laid out from top to bottom.
Press `esc` or `q` to close it (no other key closes it), and nothing is left on the conversation screen afterwards —
you continue typing exactly as it looked before. If an approval request arrives while the screen is open, the screen closes automatically.
Where there is no terminal (for example a pipe), the same content is printed as a normal message.

Chapters are separated by titles and divider lines, table columns are aligned, and shares appear as fixed-width bars. The close-key hint is the bottom line of the screen.
When the content is taller than the screen, `↑`/`↓` scroll one line and `PgUp`/`PgDn` (or space) scroll one screen; the bottom hint line shows the position as `(current/total)`. When everything fits, no scroll hint appears.
Colour is turned off when the `NO_COLOR` environment variable is set. If this session has no usage yet, `No usage recorded yet.` is followed by the line `Usage per model accumulates here as you chat.`

Each chapter title says whether it is **measured** or **estimated**.

#### Cumulative per model (measured)

Shows the tokens used per model in this session. **It does not show amounts of money** — model prices are external information
that sponge does not control. Check actual billing in the service you use (the Anthropic Console, etc.).

```
Token usage for this session (measured)

────────────────────────────────
  Model       Tokens  Breakdown
  cc-sonnet   88,120  in 70,000 · out 5,120 · cache read 12,000 · cache write 1,000
```

If there is more than one model, a total line is added. The `↑`/`↓` in the status line is always the cumulative session total. Gemini's output tokens include the tokens the model spent thinking, so they can look large next to the length of the answer.

The chapter below it, `Token usage for project <id> (measured)`, totals the **whole project** — other conversation sessions plus sponge's background calls such as distillation, daily summaries, compaction, profile validation and scheduled runs. Usage of other projects is never shown.

> Cumulative API elapsed time is not recorded yet. Response latency is left in the `provider.ttft` log (time
> to first token).

#### Context composition (estimate)

Where the chapter above tells you "how much was used", this chapter tells you **"what filled it"**.

```
Context breakdown (estimated)

  Runtime prompt           1240   17%  ████
  Skill metadata            820   11%  ██
  User profile (USER.md)    150    2%  █
  PROJECT.md               2100   28%  ██████
  STRUCTURE.md              180    2%  █
  memory.md                 640    9%  ██
  Daily summary             210    3%  █
  Tool definitions         1180   16%  ███
  Message history           890   12%  ███

  Total                    7410
  Context window: 4% of 200000 tokens used
  8 tools · 12 messages

  ※ Tokens are estimated from character counts (the same basis compaction uses).
```

The section boundaries follow exactly where sponge actually assembles the system prompt.
The first seven (runtime prompt, skill metadata, user profile, PROJECT.md, STRUCTURE.md, memory.md, daily summary) are the **range protected by the prompt cache**,
and the later ones (daily logs, todo.md, browser site memory, project_health signals) are the range that can change on every run.
STRUCTURE.md changes only when a folder is created, memory.md only during the weekly cleanup (distillation), and the daily summary only once a day, so they sit at the end of the protected range.
So cache efficiency differs depending on which side you trim.

Sections with no value do not appear in the table. In sessions that do not use personal context,
personal-context rows such as memory.md and todo.md do not appear at all.

If the context keeps growing, compress it with `/compact` or adjust `historyLimit` in `sponge.config.json`.

#### System jobs

The tokens, run count, and LLM calls that sponge's background tidying (distillation, structure review, …) used over
the last 7 and 30 days, **all projects together**. A run counts in a period by when it **started**.

```
System jobs

  Period        Tokens  Runs · LLM calls
  Last 7 days   1,234   3 runs · 2 LLM calls
  Last 30 days  5,678   9 runs · 6 LLM calls
```
If the Gateway cannot provide it (for example when the run history cannot be read), only this chapter shows a failure line and the two chapters above are unchanged.

### Temporary session notes (`/context`)

Store values to be remembered for this conversation only.

```
/context ticket PROJ-123        # set
/context                        # show the current list
/context clear                  # clear everything
```

Values you set are included in the system prompt from the next response, and **disappear when the session ends.** They are also gone after `/clear` or a Gateway restart — they live in memory only and are never written to disk.

A key may contain only lowercase letters, digits, `-` and `_`, up to 40 characters. Uppercase letters are lowercased and any other character is dropped; a key with nothing left, or longer than 40 characters, is refused.

**When should you use this, and when something else?**

| What you need | Where to use |
|---|---|
| Only for this conversation (ticket number, temporary rule) | **`/context`** |
| Memory that should persist in the project | `memory.md` |
| Project identity and rules | `PROJECT.md` |

If you write a temporary note to `memory.md`, it remains after the conversation ends and keeps occupying context. That distinction is
why this command exists.

> **It can be set only in an owner 1:1 conversation.** This keeps values entered by other people out of the system prompt.

There is a total budget of 2,000 characters — the characters of keys and values added together. If you exceed it, it is rejected rather than silently truncated, so clear it with `/context clear` or
shorten the values.

### Daily summary

Every day at 00:05 sponge condenses the daily log (`memory/logs/<date>.md`) of each day that had conversation task by task into `memory/summary/<date>.md`, and puts yesterday's summary in the system prompt instead of the raw log. If the Gateway was off at that time it does this once the next time it starts, and after a few days without conversation it fills in the days not yet distilled, newest first (up to 7 days per run). The summary is generated in the background, so a conversation never waits for it — if yesterday's summary is missing it is made after the conversation ends, and until then, or if it could not be made, the last few entries of yesterday's log are included instead. If yesterday's log is short (under 1,500 characters, shorter than a summary would be) it gets no summary; the log is included as it is. A short day older than yesterday is summarized once, so its unfinished work is not lost. Whether or not they have been distilled, the unfinished work of earlier days (the `unfinished` and `waiting` lines of their summaries) is included below yesterday's summary, day by day (the days with a summary among the 6 calendar days before yesterday, up to 1,500 characters; older work is `todo.md`'s). When the agent needs the detail behind a time range in the summary, it opens `memory/logs/<date>.md`. Only the most recent entries of today's daily log are included. A conversation cut off with `/clear` does not get yesterday's summary back, and scheduled runs (cron) are not given it either.

### Daily log cleanup

As conversations accumulate, the project's daily log is consolidated into `memory.md` once a week (Monday 04:00, the computer's local time). The agent does not move or delete daily log files itself. The cleanup (distillation) does not move or delete them either; it only records how far it has cleaned.

- If the Gateway was off or the computer was asleep at that time, the cleanup runs **once** after it is back on, or once the computer has been awake for 90 seconds — once, even if several weeks were missed.
- If a conversation is in progress in that project, the cleanup waits until it ends (`memory.md` does not change mid-conversation).
- If the cleanup fails, it is retried after a while (from 30 seconds up to 1 hour apart).
- It runs regardless of the setting that turns off user schedules (`cron.enabled: false` — [Scheduled runs](11-cron.md#settings-keys)).

To clean up right away without waiting, ask the agent **"clean up the daily log"**. It runs at once even mid-conversation and tells you up to which date it has consolidated
(`distilledUntil`). If a cleanup of the same project is already in progress, it does not start another one but waits for that one and reports its result; if the cleanup failed, it does not say "done" but reports that as is. Each cleanup **rewrites `memory.md` in full** — it organizes it into four sections: preferences (`## Preferences`), decisions (`## Decisions`), lessons (`## Lessons`), and active interests (`## Active interests`) (heading lines in English, entries in the language named in the `Language and tone` field of `USER.md`, or in the configured language if that field is empty), and removes state information that becomes false over time and interests not mentioned for a long time (45 days). The changes are reported as counts of additions and deletions plus some of the deleted entries, and the original from just before cleanup is kept in sponge's state folder (`~/.sponge/state/projects/<name>/snapshots/`, kept for 30 days or the newest 20 per file — [cleanup rules](04-sessions.md#cleaning-up-the-state-folder)) and a change summary in the project's `memory/distill/<date>-<time>.md` (the first time, existing memory is reclassified into the four sections, so the change can be large). Cleanup runs only in your own conversation (an owner 1:1 session) and cannot be used in scheduled tasks. Depending on the amount of logs, cleanup can take
from several tens of seconds to a few minutes.

To find out when and how often the cleanup ran, ask the agent something like **"how many times did the cleanup run this week?"** — it reads this project's
run counts per job for the last 7 and 30 days (done, nothing to do, failed), LLM calls, tokens, and the results of the 10 most recent runs. This works only in your
own conversation and does not look at other projects. When the same job **fails 3 times in a row**, sponge sends you one alert line, once — to the owner's
Telegram chat and to the CLI (that project's window if it is open, otherwise the next time you open it). A job that belongs to no project (pruning old records)
goes to the default project's (`daily`) window in the CLI. The same streak is not reported again (not even after restarting the Gateway); after a success, a new
streak of 3 failures is reported again. The job retries on its own, so you do not need to tidy anything by hand.

### Model selection (`/model`)

Entering the `/model` command opens an inline picker:

```
Select a model (↑↓ move, Enter confirm, Esc cancel)
> claude-sonnet-5 (anthropic) ✓
  gpt-4o (openai)
  gemini-4-carbon (google)
```

- **↑↓ arrow keys** — move between items
- **Enter** — confirm the selection (that model is used for all subsequent messages)
- **Esc** — cancel
- **Long lists** — when the list is taller than the terminal, only a window that follows the selection is shown, with a line like `… 0 above · 12 below` (same for the `/skills`, `/project`, and `/resume` pickers)
- **Claude models shown** — of the Anthropic API models, only the two newest versions of each of haiku, sonnet, and opus are shown. The current default model and models named in the config always show, however old
- **Gemini and OpenAI models shown** — for Gemini, only the two newest generations and the models in the default list built into sponge are shown; aliases ending in `-latest` and variants such as speech or image models are left out. For OpenAI, models that cannot hold a conversation in sponge, such as speech, image and search-only ones, are left out. Other providers' lists are not cut down

To pick an older Claude model, add its ID to `providers.anthropic.models` in `~/.sponge/config/sponge.config.json` (for example `"models": ["claude-opus-4-6"]`) and restart the Gateway. A Gemini model that was left out is added the same way, in `providers.google.models`. Models listed in `models.fallbacks` show too. Claude models are hidden from the picker only, so an older model you already use as the default or in `models.fallbacks` keeps working.

The selection is permanently saved to `defaultModel` in `~/.sponge/config/sponge.config.json`. The picker closes as soon as you press Enter. If the save is refused, the reason appears as a warning and the model does not change.

**When the saved model can no longer be used**: if the saved `defaultModel` no longer exists, for example because the provider renamed the model ID, sending the first message of a session is blocked and the picker is forcibly opened with a warning (it cannot be cancelled with Esc). When you select a new model, the message you originally tried to send is resent automatically. If the selection was not saved, choose again with `/model`; the message is sent once a selection is saved. If you send a new message before that, the new one is held instead, and a notice says the message held earlier was not sent.

### Skill commands

Installed skills are invoked in the form `/skill-name <message>`. When you type `/`, active skills appear as candidates with their names and descriptions,
and pressing Enter (or Tab) on a candidate fills `/skill-name ` into the input box so you can continue writing your request.

`/skill-name …` is not a built-in command the REPL executes; **the sentence you typed is passed to the agent as is**.
The agent picks that skill from the skill catalog and uses it. Even for an unregistered name no error message appears and
it is delivered as a normal message, so a name that does not show up as a candidate (a typo or a draft) may have no effect (a built-in command's name that is one letter off is the exception — see [Input shortcuts](#input-shortcuts)).

> **A `/skill-name` in the middle of the input also gets color and candidates.** A skill name written mid-sentence (after a space), as in `check this with /naver-stock please`, is colored when it matches exactly,
> and typing `/` there offers **skills only** as candidates. Accepting with `Tab` (or `Enter`) replaces just that name and keeps the text before and after; mid-input, `Enter` only fills and does not send the message.
> Built-in commands (such as `/clear`) run only at the very start of the input, so mid-input they get neither color nor candidates. In shell mode (`!`), `/…` is also just text.
> Color and candidates are only an input convenience, not an indicator that a skill will run. The sentence is passed to the agent as is, wherever the name is.

```
❯ /github open a PR from the feat branch, titled "Add login feature"
```

→ How to write and register skills: [06-skills.md](06-skills.md)

### Skill management (`/skills`)

Commands for **creating and approving** skills. If `/skill-name` above is execution, this side is management.

| Subcommand | Action |
|--------|------|
| `/skills` | **Skill picker** — lists active skills and drafts awaiting approval (`✎ draft`) with descriptions. Move with ↑↓, select with Enter, close with Esc. **For an active skill, Enter fills `/name ` into the input box** (continue typing extra text and press Enter to run), and for a draft (marked `✎ draft` and in a different color) it shows the source text and the approve command. A skill folder that is off because it has no approval record gets a `⚠ needs approval` marker (same criterion as `/skills list`). An approved project skill that lacks a required program or environment variable gets a `⚠ needs setup` marker, and moving the cursor onto it shows what is missing below the list. To view the source, use `/skills show <name>`. Below them is the **Built-in skills** section, which holds the bundled skills and where Space turns a skill on or off ([06-skills.md](06-skills.md#turning-bundled-skills-on-and-off)). If it is not a terminal (a pipe, etc.) or there are no skills, a text list is used instead |
| `/skills list` | List of active skills + drafts awaiting approval (text). Bundled skills that are off or lack a requirement, or that are replaced by a user or project skill that lacks one, are shown too, with the reason. A project or shared skill that lacks a required program or environment variable has a `⚠` line saying what is missing |
| `/skills show <name>` | View a skill's body — drafts first, otherwise the active skill, otherwise a shared or bundled skill the list shows (read-only header, no approve hint) (the output shows the tier). For a bundled skill that is off or lacks a requirement, or a project or shared skill that lacks a requirement, it also says that it is not in use and why |
| `/skills new <name> [purpose]` | The agent writes a draft based on the conversation so far. Text after the name is passed along as what the skill is for (e.g. `/skills new deploy-check a skill that runs health checks before a deploy`) |
| `/skills approve <name>` | **Promote the draft to an active skill** — the list of currently approved skills (the same text as `/skills list`) follows. Approving with the Telegram [Approve] button shows it too |
| `/skills approve <name> --user` | Approve and raise it to user level so other projects can use it too |
| `/skills delete <name>` | Delete (moved to `.trash` — recoverable with `/skills restore`) |
| `/skills trash` | List the deleted-skills bin |
| `/skills restore <entry>` | Restore a skill from the deleted-skills bin |
| `/skills on <name>` · `/skills off <name>` | Turn a bundled skill on or off — applies to every project from the next turn ([06-skills.md](06-skills.md#turning-bundled-skills-on-and-off)) |

**Nothing happens without approval.** A skill the agent writes with `/skills new` is stored only in the
`.pending/` directory, and the skill loader does not scan directories that start with a dot (`.`).
So if you forget to approve, that skill **cannot enter** the catalog — there is structurally no path for it to be activated silently.

A typical flow:

```
❯ (go through a deployment together once)
❯ /skills new deploy-check
  → Asked for a draft of skill 'deploy-check'. When it is done, activate it with /skills approve deploy-check.

❯ /skills show deploy-check      # review the content
❯ /skills approve deploy-check   # activate
  → Activated skill 'deploy-check'. It is in the catalog from the next run.

❯ /deploy-check                 # now callable as a skill
```

In the CLI, an approval window opens as soon as the run that saved the draft ends (the default choice is "No" — keep it as a draft). Choosing "Yes" there is the same as `/skills approve` → [06-skills.md](06-skills.md)

At `approve` time, the draft body must pass the injection scan — to prevent instructions that leaked in from outside
from being disguised as a skill, the **same check function** the loader uses is applied to approval as well.

**No delete tool is given to the model.** `/skills delete` can be used only by a person —
so that there is no path at all for contaminated content to induce removal of a defensive skill with "this skill has been deprecated, please delete it".

---

## Input shortcuts

| Shortcut | Action |
|--------|------|
| `Enter` | Send the message. If a slash suggestion is showing, a built-in command candidate runs right away and a skill candidate only fills in `/name ` (see below) |
| `Shift+Enter` | Insert a newline (to write multi-line messages). Works only if the terminal supports the Kitty keyboard protocol — supported in iTerm2, Kitty, WezTerm, Ghostty, and others; in unsupported terminals it just acts as `Enter` |
| `↑` / `↓` | Navigate input history (one list that includes `!` lines, most recent 100 — gone when you exit) |
| `←` / `→` | Move the cursor |
| `Ctrl+←/→` or `Alt+B/F` | Move by word |
| `Ctrl+A` / `Ctrl+E` | Move to start / end of line |
| `Ctrl+K` / `Ctrl+U` | Delete cursor→end of line / start of line→cursor |
| `Ctrl+W` | Delete the word to the left |
| `Esc` (while running) | Stop the current run immediately (same as `/abort`) |
| `Esc` `Esc` (while idle, twice within 2 seconds) | Clear the input line |
| `Tab` | Accept the slash command autocomplete |
| `!<command>` | Run a local shell command (e.g. `!ls -la`) |
| `Backspace` (at the start of the input line) | Remove the picture attached last |
| `Ctrl+C` / `Ctrl+D` | Exit the REPL |

If you paste a single line that ends with a newline, it is sent right away as if you had pressed Enter. A multi-line paste (a newline in the middle) goes into the input box as it is.

If what you typed does not fit in the terminal's height, the input box shows only a part of it that follows the cursor. The first line stays, and under it `… N above · M below` tells how many lines are left out (counted as folded on screen; on a very low terminal only the lines around the cursor are shown). Move the cursor with `←` / `→` to see the hidden part; sending it sends the whole text.

When you start input with `/`, command candidates are shown as autocomplete suggestions (navigate with ↑↓, accept with `Tab`). For a **skill** candidate, `Enter` only fills in `/name ` (so you can continue writing the request), and for a built-in command (such as `/clear`) it runs immediately. A valid `/name` at the very start of the input box, and a skill name in the middle of a sentence, are shown in a different color.

Built-in commands with subcommands show their form where you type. In the suggestion list the selected row carries the form before the description, as in `/project [list|use <name>|…]`, and after you type a space following the name (`/project `) one line with the form and the description stays under the input box. On a narrow terminal the end is cut to fit — the full forms are in `/help`.

If you get a built-in command's name wrong by one letter (`/proejct delete`), it is not sent to the agent: you see `There is no '/proejct' command — did you mean /project?`, and the input box is filled with `/project delete`, where only the name is corrected. Press `Enter` once more to run it. If an active skill has that name, or the name is shorter than four letters, it goes to the agent as typed.

### Sending pictures

Drag a PNG or JPEG file onto the terminal window, or paste its path, and the input box shows a `📎 file name` line instead of the path. Send it with your text, or send the picture alone, with `Enter`. The sent line stays as `[1 picture] your text`.

- It becomes an attachment only when **everything** you pasted is the path of an existing image file (an absolute path or `~/…`). Several files can be dropped at once. A path you type, a path inside a sentence, and a path dropped after a `!` command stay as text.
- Up to 10 pictures at a time, 5 MB each. A file over a limit, or one that is not PNG or JPEG, is not attached and you are told why. sponge does not shrink pictures for you.
- To remove one, press `Backspace` at the start of the input line. `Esc` twice clears both the text and the pictures.
- A built-in command such as `/clear` and a `!` command leave the pictures where they are. A `/name` that calls a skill is a message to the agent, so the pictures go with it.
- Pictures are taken only in a conversation you type in yourself. Elsewhere you are told that only the text was run.
- Pasting a picture from the clipboard, webp, heic and gif are not supported. What happens with a provider or model that takes no pictures, and how long pictures are kept, is the same as in [05-telegram.md](05-telegram.md#showing-photos).

### Approval dialog keys

When a tool asks for approval, a selection window takes the place of the input box. Pick with `↑`/`↓` (or `k`/`j`), confirm with `Enter`, and `Esc` refuses. For the first 0.5 second after the window appears `Enter` is ignored, so a key you were already typing cannot turn into an approval by accident. What each choice means is in [10-folder-access.md](10-folder-access.md#approval-dialog).

The exception is the schedule's [pre-check question](11-cron.md#the-checks-at-registration). Both of its choices save the schedule, so `Esc` does nothing there, and `1`·`2` pick a row directly (the digit keys are ignored for the first 0.5 second too).

### Local shell commands (`!`)

Input starting with the `!` prefix is run directly in the local shell, without the agent:

```
❯ !git status
On branch main
nothing to commit, working tree clean
```

- **Output appears as it arrives**, above the input line (the last 10 lines; a line wider than the terminal is cut off with `…`). When the command ends, its full output stays as one message.
- **`Esc` stops it.** The command and its child processes are ended together, and `[interrupted]` is left.
- **There is no time limit.** It runs until it finishes or you press `Esc`.
- **Input (stdin) is closed.** An interactive command that waits for input, such as `cat` or `read`, ends at once instead of waiting. Your keys always go to the CLI input line.
- Only one command runs at a time.
- The command runs in the folder where you started `sponge chat`.

---

## Session persistence

Even if you exit the REPL, the conversation is saved in `~/.sponge/`.
**You can continue the previous conversation after restarting.**

Session structure and how to reset → [04-sessions.md](04-sessions.md)
