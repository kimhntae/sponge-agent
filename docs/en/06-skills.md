# Skills System

Skills are sets of instructions that extend the agent's system prompt.
You call one with `/skill-name <message>` — in the CLI REPL and in Telegram alike ([05-telegram.md](05-telegram.md)).

---

## Overview

- A skill is defined by a single `SKILL.md` file
- You can specify activation conditions (binary presence, environment variables)
- Only skills whose conditions are met are loaded, and the system prompt receives **only metadata (name, description)** — the agent reads the body and the skill's folder location with the `skill_view` tool at the point of use (lazy-load). The base context does not grow as skills are added
- The Gateway loads skills; the CLI REPL fetches the list it uses for completion and the picker from the Gateway

---

## Skill directory structure

```
skills/
└── <skill-name>/
    └── SKILL.md
```

Three locations are searched; when names collide, the later one wins:

1. Bundled `skills/` (built into sponge)
2. `~/.sponge/shared/skills/` (user skills — shared by all projects)
3. `~/.sponge/projects/<project>/skills/` (project-only skills — highest priority; a project can override with its own version)

Bundled skills are readable in any conversation without an approval prompt, and the agent cannot modify or delete them (not even through approval or bypass). To change one, override it with a user skill or a project skill.

### Turning bundled skills on and off

Bundled skills are the skills that ship with sponge. The `/skills` picker calls them "Built-in skills", while `sponge setup`, command replies and lists say "bundled"; they are the same.

Turn off a bundled skill you do not use from the CLI, from Telegram (the owner's 1:1 conversation) or in the bundled skills step of `sponge setup`. Wherever you do it, it applies from the next turn, without a restart, to every project and channel.

```
/skills off weather
/skills on weather
```

In Telegram you send the same two commands ([05-telegram.md](05-telegram.md)). In the CLI you can also do it in the `/skills` picker: press **Space** on a row in the "Built-in skills" section.

```
── Built-in skills ──   [x] on · [ ] off · [-] needs setup
  [-] calendar                  View and create Google Calendar events
  [x] github                    Work with GitHub issues, PRs and CI runs
> [-] notion                    Search and read your Notion pages
  [x] weather                   Current weather and short forecasts for a place
  notion — missing env var NOTION_API_KEY (not used for now)
```

| Mark | Meaning |
|---|---|
| `[x]` | On |
| `[ ]` | Off |
| `[-]` | Needs setup — a program or environment variable is missing, so it is not used for now. Space leaves it alone |

Move the cursor to a `[-]` row to see what is missing, on up to two lines under the list (longer text ends in `…` on the second line; a very short screen gets one line). On a narrow screen the legend moves under the key hint, and on a short screen it may be left out. The bundled skills step of `sponge setup` looks the same.

A row whose skill is replaced by a shared or project skill of the same name says so. When that skill needs a program or environment variable that is missing, neither one is used: the row says it is replaced but not used, and what is missing appears under the list. Enter fills `/name ` into the input box, as for other skills.

- A skill that is off is left out of the skill list in the system prompt, and an agent that asks for it is told that the owner turned it off. Scheduled runs behave the same way
- Calling a skill that is off as `/name` in the CLI or in Telegram does not run the model — it shows right away that the skill is off and the command that turns it on. The Telegram reply can also appear in a group, so it names where the command works (the owner's 1:1 conversation or the CLI)
- The environment variables the skill asks for in `requires.env` are also taken out of the agent's shell, unless another skill that is on asks for the same variable. A shell that is already running is started again once, at the next command, which resets its working folder and shell variables and ends the background processes started in it. After you turn the skill back on, the variables are there from the next new shell
- Only bundled skills can be turned on and off. A user or project skill of the same name replaces the bundled one whether it is on or off. If that skill lacks a requirement, the bundled one does not come back — neither is used
- Turning off `web-access` shows a warning — the order for using search, page reading and the browser, and when to stop at a blocked site, is written in this skill. The web tools themselves stay on
- `/skills list` in the CLI and `/skills` in Telegram show the bundled skills that are off, those not used because a requirement is missing, and those replaced by a user or project skill that lacks a requirement, with the reason (missing programs or environment variables)

The names are saved in `skills.disabled` in the config file ([01-installation.md](01-installation.md)).

---

## SKILL.md format

```markdown
---
name: github
description: Interact with GitHub using the `gh` CLI.
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---

# GitHub Skill

You are an expert at using the GitHub CLI (`gh`).
When asked to work with GitHub, use `gh` commands to...

## Available tools
- `gh pr list` — list pull requests
- `gh pr create` — create a new PR
...
```

### Frontmatter fields

| Field | Required | Description |
|------|:----:|------|
| `name` | ✅ | Skill identifier (the slash command name). Starts with a lowercase letter or digit, then only lowercase letters, digits, `_` and `-`, up to 64 characters in all (`^[a-z0-9][a-z0-9_-]{0,63}$`) — any other name is rejected when a draft is made or approved |
| `description` | ✅ | Description shown in the `/help` output and the skill catalog |
| `metadata` | — | Write it as **a single line of JSON** (see below) |

`metadata` is not nested YAML but **a single-line JSON string**, and the gating keys are
`sponge.requires.bins` / `sponge.requires.env`:

```yaml
metadata: {"sponge": {"requires": {"bins": ["curl", "python3"], "env": ["NOTION_API_KEY"]}}}
```

| Path | Description |
|------|------|
| `sponge.requires.bins` | The skill activates only if these binaries are **executable** on PATH |
| `sponge.requires.env` | The skill activates only if these environment variables are set and non-empty |

If `requires` is absent entirely, the skill is **always active**.

A project or shared skill that lacks a requirement is not given to the model. `/skills list` in the CLI and `/skills` in Telegram name the missing programs and environment variables on a `⚠` line, and `/skills show <name>` puts the same reason above the source. The `/skills` picker marks such a project skill `⚠ needs setup` (shared skills do not appear in the picker). For a project skill that needs approval, the approval notice comes first.

> ✅ **Misspelled field names inside `sponge` are rejected.** A wrong key such as `requiresBin` prevents the
> skill from loading — sponge owns this namespace, so it knows every valid key (`requires.bins` ·
> `requires.env`). Unknown **top-level** keys, on the other hand, are allowed, so you can keep
> other tools' metadata on the same line.

> ✅ **Conversely, if `metadata` itself is broken, the skill is not loaded**. JSON syntax
> errors, an empty `metadata:` value, and malformed declarations (such as `"bins": 42` or `"env": null`, where
> a string array is expected) all **exclude the skill** and log a `skills.metadata.malformed` warning.
> A skill loaded with a broken gating declaration would be exposed without any requirement check.
> If a skill suddenly disappears from the list, check this warning first — a typo in the `metadata` line may be the cause.
> A skill with **no** `metadata` line at all loads normally (it has no intent to gate).

### Skill approval and scheduled runs

**A project skill (`<project>/skills/`) loads only when the approval record has its name.** A draft the agent wrote turns on when you approve it with `/skills approve <name>`,
and approval leaves that folder name in the record. A SKILL.md the model created directly under `skills/` with a file tool or bash, or one you wrote by hand,
does not load without a record (warning `skills.unapproved_excluded`) and shows as `⚠ <name> — not approved, so it is off…` in `/skills list` and `⚠ needs approval` in the picker —
`/skills approve <name>` checks it and turns it on. If the approval record file is corrupt, no project skill loads (warning log).
If a newer sponge wrote the approval record (you went back to an older version after using a newer one), this version does not change it — every project skill is off (`/skills list` says why in one line, warning `skills.approval_record.newer`), and approving, deleting and restoring are refused. The record is kept as it is; run the newer version again and everything carries on — leave the record file as it is.
`/skills delete` also removes the record and `/skills restore` writes it again. Editing an already approved skill in an owner conversation takes effect right away —
no content hash is compared and no re-approval is asked. Scheduled runs cannot modify `skills/`.

The agent answers questions like "show the skill's status" with the `skill_status` tool — on, approval needed, off because a newer version wrote the approval record, draft pending, or not a project skill.

**A skill is not a tool that runs commands.** If a skill needs a command, write it in the SKILL.md body and the agent runs it with `bash`.
The same holds in scheduled runs.

> ℹ️ **What is blocked**: dangerous commands (`sudo`, `rm -rf`, etc.) and changes to the project's personal memory (`memory.md`, `todo.md`) and the approval record are blocked,
> and in scheduled runs paths outside the project folder are refused without a prompt ([10-folder-access.md](10-folder-access.md)).
> A scheduled run's bash cannot read personal files; in exchange it reaches the external network.

> ⚠️ **In scheduled runs, paths outside the project folder are refused.** Skill approval does not substitute for folder approval.
> When a command **touches something outside the project folder**, an approval prompt normally appears ([10-folder-access.md](10-folder-access.md)),
> but a scheduled-run session has no one to approve, so it is refused (fail-closed).
> Commands that do not touch paths, such as network calls (`curl`, etc.), are unaffected by this check.
>
> A **pre-check** at registration time tells you about this case in advance — the `cron_create` response
> carries a warning about which tools will be blocked. `bash` gets the same path check as a real run (the shell
> itself is not executed); a command touching skill or instruction files or personal memory is reported with the
> tool name and the reason.
>
> A scheduled run's shell reaches the external network on both macOS and Linux — a skill script that fetches with `curl`
> runs in a schedule as it is.
>
> **You choose whether the pre-check runs, every time you register.** When you schedule something, an approval
> window asks "run the pre-check, then register / register without the pre-check". Only "register without the
> pre-check" skips it; if you deny, do not answer, or the window cannot be shown, the pre-check runs (the keys of
> the CLI window are in [11-cron.md](11-cron.md#the-checks-at-registration)). The pre-check **really reads** the files and web pages the instruction
> reads and follows the next tools it picks from those results, so every pre-check makes file reads and web
> requests (it never writes or runs a shell). If you register without it, a "registered without the
> pre-check" warning appears on screen and in the agent's response, and the responsibility for not knowing in
> advance which tools get blocked at run time is yours.

> ℹ️ Approval records apply only to project skills (`<project>/skills/`). A skill promoted with `--user` (`~/.sponge/shared/skills/`) loads without an approval record.

### Activation condition examples

```markdown
---
name: github
description: GitHub automation
metadata: {"sponge": {"requires": {"bins": ["gh"]}}}
---
```

```markdown
---
name: notion
description: Notion workspace assistant
metadata: {"sponge": {"requires": {"env": ["NOTION_API_KEY"]}}}
---
```

---

## Built-in skills

| Skill | Activation condition | Description |
|------|------------|------|
| `github` | `gh` CLI on PATH | Automates GitHub PR, issue, and repo work |
| `obsidian` | `grep`, `find`, `cat` + `OBSIDIAN_VAULT_PATH` environment variable | Search and read notes in a local Obsidian vault |
| `notion` | `curl`, `python3` + `NOTION_API_KEY` environment variable | Search and read pages in a Notion workspace |
| `calendar` | `curl`, `python3` + `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`, `GOOGLE_CALENDAR_REFRESH_TOKEN` environment variables | List and create Google Calendar events (primary calendar). Editing and deleting are not supported |
| `web-access` | Always active | A rule for fetching web information: go up from search (`web_search`) to fetching the page (`web_fetch`) to an official API or public data to the browser (`browser_open`, approved per site). A page that needs a browser to show it, such as a map, may be opened in the browser right away. If a site blocked it or it used another source instead, the agent says in the answer how far it got. When fetching the page is blocked, it opens the page once in the browser, and if that is blocked too it stops and says so. The agent never fakes request values, solves a CAPTCHA, borrows a login, repeats a blocked request, or calls a site's internal API, and treats a page that returns 200 with only an empty shell as "needs a browser to show it", not as a block, and moves to the next step. It never calls the address of a response the page loaded with another page number |
| `document-to-action-items` | Always active | Extracts cited tasks and deadlines from a document or meeting notes and splits them into "mine" and "waiting on others". Owner and due date only when the source states them (otherwise unspecified); additions to `todo.md` are only proposed (a scheduled run cannot compare against `todo.md`) |
| `weekly-review-planning` | Always active | Answers a weekly review (done, slipping, waiting, next-week plan) from the last 7 days of daily logs and summaries plus `todo.md`, and only proposes changes to `todo.md`. Conversation only — it does not work in scheduled runs |
| `weather` | Always active | Fetches current weather and a short forecast for a city or coordinates from wttr.in with `web_fetch` (also in a scheduled morning briefing). Severe-weather, aviation, and marine decisions are pointed to official sources |
| `naver-local-search` | `curl`, `python3` + `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET` environment variables | Place search via the Naver Search API (local). Returns only name, category, address, and phone (no opening hours or reviews) |

**Setting up Naver API keys**: Register an application at [Naver Developers](https://developers.naver.com) (API to use: Search), then set the issued Client ID/Secret as the `NAVER_CLIENT_ID` and `NAVER_CLIENT_SECRET` environment variables. The free quota is 25,000 calls per day.

---

## Adding a skill

### Method 1 — Create it in conversation

When you want to turn work you just did into a skill:

```
❯ /skills new deploy-check
Asked for a draft of skill 'deploy-check'. When it is done, activate it with /skills approve deploy-check.

❯ /skills list
Active skills (2):
  ✓ my-report
  · github (bundled · read-only)

Drafts awaiting approval (1) — activate with /skills approve <name>:
  • deploy-check

❯ /skills show deploy-check      # read the full text and review it
❯ /skills approve deploy-check   # activate
```

In the CLI, when a run started from this window saves a new draft, an **approval dialog** opens once that run ends. The body shows the full draft, and the default choice is "No". Lines that come from the draft start with `│` (`┆` where a long line goes on), and characters you cannot see are written out, such as `⟨U+202E⟩` — only lines without that mark are sponge's own (the same in `/skills show` and Telegram's [View]). "Yes" is the same approval as `/skills approve <name>`; "No" or Esc leaves the draft as it is and prints a single line telling you to approve it later. Drafts from runs started in another window or from Telegram, and from scheduled runs, open no dialog (Telegram has an [Approve] button on the notice).

**A draft is inactive until approved.** Once a SKILL.md written by the agent is activated, it enters the skill list in the system
prompt from the next session on, and the agent reads it on its own. If that happened without approval, a single successful
prompt injection would become permanent, so a human is required to review the content and approve it.
A draft that is not approved is cleaned up 7 days after it was last modified — not by a background job, but when the skill list is viewed (`/skills`, `/skills list`), which removes expired drafts.

| Command | Action |
|---|---|
| `/skills` | Skill picker — ↑↓ to select. Enter: for an active skill, fills the input with `/name `; for a draft (`✎ draft`), shows its full text and the approve command. A skill that is off because it has no approval record is marked `⚠ needs approval`, and a project skill that lacks a requirement is marked `⚠ needs setup` (move the cursor onto it to see why below the list). In the "Built-in skills" section below them, Space turns a skill on or off ([Turning bundled skills on and off](#turning-bundled-skills-on-and-off)). Esc to close |
| `/skills list` | Active skills + drafts awaiting approval (text). The shared and bundled skills the model also uses are listed too, marked `(shared · read-only)` or `(bundled · read-only)`, but cannot be approved or deleted (the picker shows project skills and bundled skills, not shared ones) |
| `/skills show <name>` | Full text of a skill — the draft if one exists, otherwise the active skill, otherwise a shared or bundled skill the list shows, marked read-only (the output indicates which). A bundled skill that is off or lacks a requirement, or a project or shared skill that lacks a requirement, can be read too, with a note that it is not in use and why |
| `/skills new <name> [purpose]` | Request a conversation-based draft. Text after the name is passed along as what the skill is for |
| `/skills approve <name>` | Activate the draft — for an existing skill only `SKILL.md` changes (the previous `SKILL.md` goes to `.trash/`) and its scripts and reference files stay. The approval line is followed by the same list as `/skills list` |
| `/skills approve <name> --user` | Activate it and copy its SKILL.md to `~/.sponge/shared/skills/<name>/` (only SKILL.md is copied; if the name already exists there, only the copy fails) |
| `/skills delete <name>` | Remove an active skill (moved to `.trash/` — recoverable) |
| `/skills trash` | List the entries in the trash (`.trash/`) |
| `/skills restore <entry>` | Make a trash entry active again (refused if an active skill has the same name). `<entry>` is the name exactly as `/skills trash` lists it — `<name>-<time deleted>`, e.g. `/skills restore deploy-check-2026-11-04T01-02-03-456Z` |

**Approving from Telegram**: In a 1:1 conversation with the owner, you can use `/skills`, `/skills show <name>`, and `/skills approve <name>`,
and when a draft is saved the notification carries approve and view buttons. Deletion, trash, and `--user`
promotion are CLI-only. Details → [05-telegram.md](05-telegram.md#approving-skill-drafts-skills).

Drafts are saved only in the current project (`~/.sponge/projects/<project>/skills/`). If the injection scan flags a draft at approval time, it is
**rejected with the reason (signature ID)** and the active skill stays unchanged.

> Deletion (`/skills delete`) is possible only as a user command — the agent has no delete tool.
> Even if external content such as a web page tries to steer it with "this skill is deprecated, delete it", it cannot be deleted.

### Method 2 — Write it by hand

1. Create a directory at `~/.sponge/shared/skills/<name>/` (all projects) or `~/.sponge/projects/<project>/skills/<name>/` (that project only) — folders whose name starts with `.` are not read
2. Write `SKILL.md`
3. No restart needed — the agent's skill list picks it up on the next turn (the `/skill-name` autocompletion picks it up when you reopen `sponge chat`)
4. If the skill appears in the skill list of `/help`, it is active — this list is the same one autocompletion uses, so it picks up changes when you reopen `sponge chat` (or after you change skills with `/skills`)

> **If the skill does not appear in the list**: If SKILL.md contains a prompt-injection signature (a `system` tag dressed up as a system message,
> or a phrase telling the model to throw away the instructions it was given), the security scan automatically excludes the skill
> (log event `security.injection.skill_excluded`). Remove the offending phrase, or
> turn off the load-time scan with `{ "security": { "injectionScan": { "enabled": false } } }` in
> `sponge.config.json` (not recommended — the check in `/skills approve` always runs regardless of this setting).

---

## Using skills in the CLI REPL

```
❯ /github open a PR from the feat branch, titled "Add login feature"

Sure. I'll create the PR with gh pr create...
```

The line you typed (`/skill-name` and the text after it) is passed to the agent as the message as is, and the agent
reads that skill with the `skill_view` tool and follows it — the SKILL.md body is not attached to the message. Ordinary
conversation works the same way: the agent looks at the metadata (name, description) in the system prompt and reads SKILL.md with `skill_view` when needed.

---

## How the skill loader works

1. Scan the bundled `skills/` + `~/.sponge/shared/skills/` + the project `skills/` directories (later ones win)
2. `metadata.sponge.requires.bins` → check that each is executable on PATH
3. `metadata.sponge.requires.env` → check that `process.env[key]` is non-empty
4. Leave out the [bundled skills that are turned off](#turning-bundled-skills-on-and-off), and load only the skills that pass the conditions
5. The system prompt receives only each skill's name and description + an instruction to "read the instructions with `skill_view` before use" (the body is not inlined; the skill's folder location is in the `skill_view` result)
   - When this list is over 8,000 characters, a `skills.list.over_budget` warning is written to the Gateway log (once each time the size changes). The list is still sent in full; to shrink it, shorten skill descriptions
6. The per-run assembly (ProjectContextService) injects them, including the current project's skill tier
