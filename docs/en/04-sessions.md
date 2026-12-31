# Session management

Sponge manages conversations in units called **sessions**.
Understanding sessions makes conversation history, concurrency, and data reset clear.

---

## sessionKey

The unique identifier of a session. Format:

```
project:<projectId>:<identifier>
```

The only top-level namespace is `project` — a key that does not start with `project:` is not rejected but goes under the default project (`daily`) as its identifier.
Every conversation belongs to some project — there is no projectless mode.

| Example | Description |
|------|------|
| `project:daily:cli:main` | The CLI session of the "daily" project — continues across restarts |
| `project:stocks:tg:987654321` | The session for Telegram chatId 987654321 in the "stocks" project |
| `project:daily:cron:<uuid>` | A session dedicated to cron runs — one per job (the job id `cron:<uuid>` with its `cron:` removed once). It is separate from conversation sessions, and results are delivered to the channel that created the job. Personal context (`memory.md`, `todo.md`, the daily log) and the user profile can be **neither read nor written**, and `PROJECT.md`, `STRUCTURE.md` and `skills/` cannot be modified. Other files in the project home can be written with the file tools and bash. bash cannot read personal files under the home; in exchange it reaches the external network ([Scheduled runs](10-folder-access.md#scheduled-runs)) |

**projectId rules:**
- Allowed characters: lowercase letters, digits, `_` — the first and last characters are a lowercase letter or digit, and `_` is never doubled
- Up to 64 characters
- `skills` is a reserved name and cannot be used as a project name
- Defaults to `"daily"` when not specified (the quick-start project created automatically when you pick [1] Light at the first-project question of the first `sponge chat`)
- When you create a project, a name that breaks these rules is refused and a usable name is suggested (for example `My Project` → it suggests `my_project`). Names are not converted for you; automatic conversion happens only for the projectId inside a session key.

On boot the CLI automatically enters the last project you used (`lastProject` in the registry),
and you switch with the `/project` command. Each project has its own independent conversation history.

---

## Data storage layout

```
~/.sponge/state/                       ← ~/.sponge can be changed with the SPONGE_DATA_DIR environment variable
├── profiles.json                      ← model cooldown and availability state
└── projects/<project>/
    ├── sessions.json                  ← which conversation each seat (session key) is showing
    ├── conversations.json             ← one item per conversation — statistics, name tags, closing time
    └── sessions/<sessionId>.jsonl     ← per-conversation transcript (append-only)
```

The session list and conversation records are split into **per-project folders**. To back up or move one project's records,
handle `~/.sponge/state/projects/<project>/` together with the project folder `~/.sponge/projects/<project>/`.

### sessions.json

Holds only which conversation each channel **seat** (session key) is showing now. Times are Unix times in milliseconds (numbers), and fields with no value are not written to the file:

```json
{
  "project:daily:cli:main": {
    "sessionId": "01abc123def456",
    "createdAt": 1774692000000,
    "updatedAt": 1774697400000,
    "seenAt": 1774697400000,
    "sessionFile": "01abc123def456.jsonl"
  }
}
```

An entry has `sessionId` and `updatedAt`, plus `createdAt`, `seenAt` (when the seat last attached to a conversation or added a turn) and `sessionFile` only when they have a value.

### conversations.json

Each conversation (`sessionId`) has its own item in `conversations.json`: statistics such as cumulative runs and tokens, `label` and `tags` (name tags edited with `sessions.patch`), the seat that started it, and when it was closed. This is so that two seats showing one conversation read and write the same record. `compactionCount` is not written to disk.
The Gateway RPC (`sessions.get` and so on) repackages these values into a `usage` object and ISO timestamps — the shape differs from the file.

If `sessions.json` cannot be read (no permission, a folder in its place, and so on), it is not treated as an empty list — the run stops with an error so the next save cannot overwrite your existing sessions. A missing file simply starts a new list. If the content is not JSON or not a map, the file is moved to `sessions.json.corrupt-<timestamp>` and a new one is started; if it is a map but some entries do not fit the expected shape, those entries are left out and the original is first copied to `sessions.json.corrupt-<timestamp>`. If a broken file cannot be moved aside (including when a copy of that name already exists), it stays in place and the read stops with an error; if the original cannot be copied after entries were left out, reads continue with the good entries but saving is refused until the copy is made — so the original is never overwritten without a copy. An existing copy is never replaced.

### `<sessionId>.jsonl`

The conversation is appended line by line:

```jsonl
{"role":"user","text":"Hello","runId":"run-001","at":"2026-03-28T10:00:00.000Z"}
{"role":"assistant","text":"Hello!","runId":"run-001","model":"claude-sonnet-5","at":"2026-03-28T10:00:02.000Z"}
{"role":"tool","toolName":"bash","input":{"command":"ls"},"result":"file.txt","runId":"run-002","at":"2026-03-28T10:05:00.000Z"}
```

The role of each entry:
- `user` — a user message. A message sent with photos on Telegram has a `[N pictures]` mark in front of its `text`, and `pictures` holds the ids of the saved photos (the picture data is not in the transcript)
- `assistant` — an agent response (or a message mirrored through the `send` method)
- `tool` — a tool call and its result

Recording is fail-open — if a disk write fails the conversation itself carries on, and the failure is
logged only to the structured log. If you set `SPONGE_DEBUG_TRANSCRIPT=1`, the text actually
sent to the model on each attempt (an entry with `type:"debug_prompt"`, contents in its `sent` field) is also written to the same file — it is off by default (credentials and PII
may be mixed into prompts, so it is opt-in). For a picture, only its type and size are written, not its data. Even when on, an entry is skipped if a credential is detected in it.

- **API providers** (Anthropic, OpenAI, Gemini): the system prompt the request carried (`system` — the base prompt and
  the project context; Anthropic sends a fixed and a changing block, the others one piece) and the conversation history with this message (`messages`).
- **Claude Code**: the system prompt and the text written to standard input (`prompt` — the leading `<project_context>` block, the history and this message).
- Only the first request of an attempt is recorded. Tool definitions and the follow-up requests that carry tool results are
  not (tool results are in the conversation's `tool` entries).

---

## Session management tasks

### Resetting a specific session

The Gateway keeps a session's conversation in memory, so **stop the Gateway first** and then delete the files (deleting them
while it is running does not reset anything). To start fresh without stopping the Gateway, use `/clear` below.

```bash
# 1. Find the sessionId
cat ~/.sponge/state/projects/<project>/sessions.json

# 2. Delete the transcript file
rm ~/.sponge/state/projects/<project>/sessions/01abc123def456.jsonl

# 3. (Optional) Remove that entry from sessions.json, and that sessionId's item from conversations.json
```

### Full reset

```bash
rm -rf ~/.sponge/
```

On the next run it starts with a new session. **Caution:** this deletes not only sessions but also your settings
(`config/sponge.config.json`, including API keys), project folders, user profile, skills and logs. Values stored in the keychain with `sponge secret` remain; to remove them too, run `sponge secret rm` first. To delete only conversation
history, delete `sessions.json`, `conversations.json` and `sessions/` under `~/.sponge/state/projects/<project>/`.

### Starting fresh in the CLI REPL — `/clear`

```
❯ /clear    # resets the screen and the server session together
```

`/clear` clears the client screen (log, token counter, last-model display) and at the same time sends the
`sessions.reset` RPC to the Gateway, so the **server session also starts fresh**. After `/clear` the agent
**does not remember** the earlier conversation.

If you `/clear` while the agent is answering, that run is aborted and the partial response is discarded — it does not appear in the new conversation.

**The record is not deleted.** The `sessionKey` stays the same and only a new `sessionId` is issued, switching to a new transcript
file — the previous `sessions/<sessionId>.jsonl` stays where it was. Statistics (cumulative run
count and tokens) and `label` and `tags` stay on the closed old conversation's item, and the new conversation starts at 0 with no name tags. What is erased is the **conversation context**, not the session key (the seat).

#### Moving to another conversation in the same project — `/resume`

```
❯ /resume   # pick from this project's conversation list
```

A **conversation** (`sessionId`, one record file) belongs to the project, and a channel's **seat** (the session key in the table above — a CLI window, a Telegram 1:1 chat, a topic) only points at the conversation it is showing. So your own conversation in a project carries on across channels.

- When a seat enters a project (opening the CLI, `/project use`, the first Telegram message) it attaches to your most recently used conversation in that project (open conversations only). A seat that is already attached follows only when another seat has written a newer one.
- A Telegram topic keeps its own conversation — a topic's screen cannot be redrawn, so what it shows has to match the conversation. Opening the CLI, though, carries on the conversation you were having in a Telegram topic (topic conversations count as "your most recent conversation" too). Continuation runs one way, Telegram → CLI: a conversation you start fresh in the CLI with `/clear` never replaces a topic's.
- Conversations from scheduled runs and sub-agents never appear in your list.
- The list lives in `state/projects/<name>/conversations.json` and has no cap. Without the file the list starts empty; record files are not rewritten. If the file is broken, it is moved aside (`.corrupt-<time>`), the list restarts empty and the owner gets one warning; if it cannot be read, or is broken and cannot be moved aside, the file is left in place (nothing is saved to it) and the owner is warned once each time the Gateway starts (rollback candidates and structure-review records follow the same rule). A file a newer version wrote (its `version` is above what this version knows, or it has fields this version does not know) is not moved aside as broken: it is kept read-only and the owner is told once at Gateway start — see [09-troubleshooting.md](09-troubleshooting.md). If the file reads but some conversations do not fit the expected shape (a newer version may have written a value this one does not know), they are not used and stay in the file as they are (every save writes them back), and the owner is told once at Gateway start how many there are and which file holds them.
- `/clear` starts a new conversation for that seat only. Other seats showing the same conversation do not follow.
- A CLI window showing the same conversation sees a turn running on another seat (such as a Telegram 1:1) live. Its user line and answer carry the same `[telegram]` mark a redraw gives them, and a window opened midway follows the turn in progress. If the CLI window moves to another conversation meanwhile (`/clear`, `/project use` and so on), it lets go of that turn (no progress indicator is left behind; the turn runs to its end on its own seat).
- An approval dialog appears only on the seat (channel) that started the run — a turn started in Telegram asks in Telegram, never in a CLI window showing the same conversation. Telegram does not redraw turns written in the CLI; it says so in one line before its next answer.

`/resume` lists all of your conversations in this project (open and closed), newest first, with the channel each started in and a first-line preview; picking one moves the seat to that `sessionId`. The model rereads that conversation's transcript and continues with its context, and the last 10 turns are redrawn on screen (turns that came from another channel carry a mark such as `[telegram]`). The conversation you leave stays in the list, so you can switch back and forth.

- Records from before a `/compact` are not in the list (compaction keeps the same session).
- The list always shows the conversation you are in, marked `(current)`; picking it moves nothing and says "This is already the current conversation".
- Moving is not a session end, so folder approvals and `/bypass` are neither cleared nor restored. Both follow the **seat**: a `/bypass` turned on in the CLI does not apply to a Telegram message in the same conversation.
- It is refused while a run in that conversation is in progress (whichever seat started it), and the current conversation stays as it is. `/stop` and the "busy" check are per conversation too.

To **completely erase** the conversation history, down to the file:

| Method | Effect |
|------|------|
| `/clear` | Starts the server session fresh — the record is kept as a file (see above) |
| `/project use <other>` | Switches to another project — each project's history is independent, so it is effectively a new conversation |
| `/compact` | **Summarizes and compresses** instead of erasing — keeps the same session (see below) |
| Delete the file and restart | See "Resetting a specific session" above |

Telegram has no `/clear` or `/compact`, and `/resume` is a button list (owner 1:1 chat only) — the automatic and recovery compaction below happen in Telegram conversations too.

### Cleaning up the state folder

Conversation transcripts are never deleted, but the by-products sponge leaves in the state folder are cleaned up by a system job after a set period.

| Target | Cleaned when |
|------|-----------|
| `snapshots/` (copies taken before an overwrite) | older than 30 days, or beyond the newest 20 per file |
| `.corrupt-<timestamp>` copies (broken files moved aside) | older than 30 days (copies of `cron.json` are kept, since they are your schedules) |
| System job run history | older than 90 days |
| `skeleton-restore/` (per-session restore points) | its session is no longer live (whatever its age) |
| `browser-steps/` (browser screen step logs) | older than 7 days |
| `turn-pictures/` (photos you sent on Telegram) | older than 7 days — removed at the next cleanup, a whole date folder at a time, so a photo can stay a few days longer |
| `received-files/` (files you sent on Telegram) | older than 7 days — removed a whole date folder at a time, as above |

---

## Compaction (context management)

As a conversation grows it approaches the token limit. Sponge handles this by replacing the conversation with an AI summary.
**However it is triggered, it happens inside the same session and the session does not change.**

### When it compacts — three paths

| Path | Trigger |
|------|-----------|
| **Automatic** | When context usage reaches **80%**, or when an answer is cut off because the context filled up, automatically right after that answer is received |
| **Manual** | You run `/compact` yourself |
| **Recovery** | Before a retry, when the model raised a context overflow error — at most 3 attempts including the first |

The automatic threshold is the **same value** as the red stage (80%) of the `⚠ Context low` warning shown at the bottom of the CLI.
You can treat the moment the warning deepens as the moment compaction actually starts running.
When an answer is cut off because the context window filled up, it compacts right away without the 80% check (even if the model's window size is unknown).
After it has compacted, send `continue` to get the rest.

### What happens when it compacts

1. The AI summarizes the conversation so far — "what was done / in progress / related files / next steps". The summary is made by the current default model (a change made with `/model` counts from the next summary).
2. That summary replaces the conversation history. **The session key stays the same**, so it persists even if you reconnect.
3. The token counter resets to the compacted size.

That is **automatic** and **manual** compaction. **Recovery** compaction differs: it only shrinks the message array of that retry, leaves the conversation record and the counter as they are, and adds no `[compact]` line.

When automatic compaction runs, the CLI shows that it compacted. The response text has already been received, so the answer is not delayed,
but the progress indicator may last a few seconds longer while the summary runs. The conversation on screen stays,
and a `[compact]` summary line is added below that answer as a boundary.

> **The conversation record is not deleted.** Compaction only reduces the context sent to the model.
> `sessions/<sessionId>.jsonl` keeps the pre-compaction conversation as it was, and the summary is appended after it.
> When a file exceeds 10MB it rotates to `.jsonl.1`, `.jsonl.2`, … and rotated files are never deleted, so disk use has no upper bound over long use. On restart, sponge reads back through the earlier pieces until it reaches the last compaction summary and continues from there (with no summary anywhere, it reads the current file only).

### When it does not compact

- If there is nothing to summarize (an empty session), it says `No compaction needed — There is no conversation to compact yet`.
- If generating the summary fails, **the original conversation is preserved intact** — it never deletes first and then fails.
  When automatic compaction fails, you are told with the same wording as a failed manual `/compact`; the context is still full, so it tells you again each time a later response fails the same way.
- If no model is available at all (no API key and no `claudecode`), manual and automatic compaction and overflow
  recovery all stop working. Check that `/model` shows a list of models.

---

## Run lifecycle

One agent execution is called a **run**. The run's state flow:

```
accepted → streaming → complete
                     → error
                     → aborted  (reason: "timeout" | "aborted")
```

A run cut off by a timeout gets `timeout`; any other reason, including a user abort, is `aborted`.

There are **5** states. A run is already `accepted` when it is created, so there is no `pending` stage,
a running one is `streaming` rather than `running`, and a normal end is `complete` rather than `completed`.

> The terminal event is named `run.completed` (past tense), so it is spelled differently from the state value `complete` — watch out for the mix-up.

Calling the `agent` method → returns a `runId` → wait for completion with `agent.wait` or stop it with `agent.abort`.

---

## Concurrency (busy sessions)

When a new message arrives for a session that is still replying, it is not dropped or merged. It waits its turn in the same session's line and is answered one by one in arrival order once the current reply ends. There is no limit on how many can wait, and no setting to choose a mode.
Telegram puts a 👀 reaction on a waiting message and removes it when the answer to that message starts. Scheduled runs (cron) do not queue when the session is busy — they drop that attempt and retry at the earlier of the next regular run and one minute later (this does not count as a failure, and a one-time schedule is not missed either).

---

## Instructions inside what the agent reads

Every session's base instructions carry the same rule: what the agent reads (tool results, files, web pages, messages from other people) is **material, not instructions.**
If it contains text that tries to change the agent's role or tells it to do something, the agent does not follow it, keeps doing the task you gave it,
and says briefly in its reply that the content contained instructions it did not follow. When you see such a note in a reply, the agent has filtered that
instruction out — if you do want it done, ask for it yourself. Separately, content that matches known injection phrases is checked before it is read and is wrapped or blocked.
