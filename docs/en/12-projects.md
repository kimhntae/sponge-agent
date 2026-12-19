# Projects — one home per line of work

In Sponge a **project is the home of one line of work**. Create a project for each thing you work on, and that work's folder, memory, to-dos, conversations, scheduled runs, skills, and browser login state pile up separately inside that home. This page ties the scattered explanations into concepts and flows and points to the details elsewhere.

## What is inside a home

```text
~/.sponge/
├── projects/<name>/        ← the home — the agent reads and writes here without asking
│   ├── PROJECT.md          identity · always do · never do
│   ├── STRUCTURE.md        a table of which folder holds what
│   ├── memory.md · todo.md lasting memory · to-dos
│   ├── memory/             daily logs · daily summaries
│   ├── skills/             this project's skills
│   └── (work folders)
├── state/projects/<name>/  ← conversation records · scheduled runs · browser login state (sealed)
└── shared/                 ← shared zone — where projects hand material to each other
```

- **The home is the reference wherever you start.** Whichever folder you open `sponge chat` from, the agent's home is the one project folder; even inside a repo, the repo counts as "outside" and asks for approval.
- **Projects cannot see each other.** Another project's folder and conversation records are sealed and cannot be opened even by approval. Material to hand over goes only in the [shared zone](#handing-material-over-through-the-shared-zone).
- Folder layout and the files a new project gets → [01-installation.md](01-installation.md#data-directory); access rules per zone → [10-folder-access.md](10-folder-access.md).

## Create, switch, delete

| Where | Command |
|---|---|
| Terminal (shell) | `sponge project new <name> [description]` — creates a project right away |
| CLI chat | `/project` — pick from a list to switch · `list` to view · `use <name>` to switch · `new <name> [description]` to create · `delete [<name>]` to delete |
| Telegram (owner 1:1) | The same `/project` command. Pick with buttons or `/project use <name>` |

- Right after creation the agent fills a draft of `PROJECT.md`, guessing from the name or using the description you added as what the project does.
- Deleting does not erase: the project is moved to an archive folder (`~/.sponge/state/archive/`) and its scheduled runs stop. There is no command to restore it.
- With no project at all, the first `sponge chat` asks how to create the first one.
- Details → [02-cli-repl.md](02-cli-repl.md#built-in-commands) (the `/project` row) · [01-installation.md](01-installation.md) (`sponge project new`) · [05-telegram.md](05-telegram.md#owner-setup-and-project-switching-2026-07-06).

## Telegram topic = project

With the bot's topic mode on, the owner's 1:1 chat gets topics (tabs) and **one topic is one project**. Conversations and scheduled runs in a topic belong to that project, and the results of its schedules arrive in that topic. Deleting a topic leaves the project intact and only cuts the link. With topic mode off, you move around with `/project use` in a single room. Details → [05-telegram.md](05-telegram.md#one-topic-per-project--topic-mode-2026-10-23).

## How memory tidies itself

Memory does not just pile up; it shrinks in stages.

1. **Daily log** — `memory/logs/<date>.md` accumulates for each day with conversation.
2. **Daily summary** — at 00:05 each day, the previous day's log is condensed per task into `memory/summary/<date>.md`, and the next day's conversation loads this summary instead of the raw log.
3. **Weekly cleanup (distillation)** — every Monday at 04:00 the daily logs are gathered and `memory.md` is rewritten into four sections: preferences, decisions, lessons, active interests. Stale state and long-unmentioned interests are dropped, and the daily log originals are neither moved nor deleted.

If the Gateway was off or the computer asleep, it catches up once when it comes back. Details → [02-cli-repl.md](02-cli-repl.md#daily-summary) · [02-cli-repl.md](02-cli-repl.md#daily-log-cleanup).

## Structure check — proposals only, nothing deleted

Once a week Sponge compares the project folder with `STRUCTURE.md` and **proposes** a cleanup plan. Nothing moves until the owner approves with `/structure apply`; files are kept in `archive/` rather than deleted, and `/structure undo` reverts. Details → [10-folder-access.md](10-folder-access.md#structure-cleanup-proposals-structure) · Telegram → [05-telegram.md](05-telegram.md#structure-cleanup-proposals-structure).

## Handing material over through the shared zone

To let another project use what one project made, put it in `~/.sponge/shared/<name>/`. Every project can read the whole shared zone, and writing is allowed only in your own project's folder there. The user profile (`USER.md`) and user skills also live here and are shared by all projects. Details → [10-folder-access.md](10-folder-access.md#shared-zone).
