# Project Folders and External Folder Access

Which files the agent can touch is determined by **five zones**. The rules are the same whether the tool is a file tool (`read_file`, `write_file`, ...),
bash, or a claudecode (`cc-*`) model.

| Zone | Where | What happens |
|---|---|---|
| **Home** | The current project folder `~/.sponge/projects/<name>` | Read and written without asking |
| **Shared zone** | `~/.sponge/shared` — where projects exchange material | Read without asking. Writes are allowed only in your own project's shared folder `shared/<name>` → [Shared zone](#shared-zone) |
| **Temp zone** | The system temp folder `/tmp` and the runtime's temp folder `$TMPDIR` | Read and written without asking in 1:1 chats with the owner and in scheduled runs. → [Temp zone](#temp-zone) |
| **Outside** | Everywhere that is not one of the zones above (e.g. `~/Documents/repo`) | An **approval dialog** appears on every access |
| **Sealed** | sponge internals (`~/.sponge/config`, `state`, `logs`, `run` — settings, project settings and approval records, conversation records, session list, scheduled jobs, logs — and other projects' folders) and credentials (`~/.ssh`, `~/.aws`, etc.) | Always denied without an approval dialog — approval cannot open them. Searching a folder that contains sealed ones, such as your home, leaves only the sealed files out of the results |

- **Bundled skills** (the skills that ship with sponge) are read without an approval dialog in every conversation, whatever the zones above say, and cannot be changed or deleted → [06-skills.md](06-skills.md#skill-directory-structure)
- No matter which folder you start `sponge chat` in, home is the one project folder. Even if you start it in a repo, the repo is "outside".
- **New files are not created directly under the project folder.** Put working files inside the folders listed in `STRUCTURE.md`. If a file tool tries to
  write directly under it, the write is denied and the reason is shown. Names that start with a dot (`.`) and the files sponge manages (`PROJECT.md`, `STRUCTURE.md`, `memory.md`, `todo.md`) are exceptions. Writing a file name that differs only in case from a sponge-created file, such as `structure.md`, is denied,
  and you are told to write it again with the canonical name. If you create one with bash, the command runs but a notice is appended to the end of the result,
  and it is flagged as a drift signal on the next turn.
- Daily logs (the dated files inside `memory/logs/`), daily summaries (the dated files inside `memory/summary/`) and sponge-created files and folders (`PROJECT.md`, `STRUCTURE.md`, `memory.md`, `todo.md`, `memory/`, `skills/`)
  cannot be moved or deleted by the agent. The weekly cleanup (distillation) does not move or delete daily logs; it only records how far it has gone. The agent can edit `STRUCTURE.md`, but each table is limited
  to 15 rows — beyond that the write is denied or reverted.
  If a bash command removes one of these in a way the command text does not reveal (for example a deletion inside a script), sponge restores it with the same content after the command ends and appends a notice to the result. Anything moved elsewhere is left there; only the original place is refilled.
- `archive/` directly under home is the folder where the weekly structure check keeps unused files. The agent cannot move or delete the folder itself, and cannot delete the files inside it. The agent can take a file out of it only with the `move_file` tool. If it uses bash, sponge puts the file back in `archive/` after the command ends and appends a notice to the result, and the moved file also stays where it was put. To really delete an archived file, delete it yourself.

### Structure cleanup proposals (`/structure`)

Once a week (right after the Monday 04:00 cleanup; if it was missed, once after the Gateway is back on or wakes up), sponge checks the project folder. It gathers places that disagree with the folder table (`STRUCTURE.md`) and files that have not been modified for over 90 days and are not mentioned in any of `PROJECT.md`, `memory.md`, `todo.md`, or `STRUCTURE.md`, and **proposes** a cleanup plan. It only proposes and moves nothing; files are not deleted but kept at `archive/<date applied>/<original path>`.

- When a proposal exists, a one-line notice appears on the owner's CLI screen (or in the Telegram 1:1). If there is nothing to change, nothing appears.
- `/structure` — show the numbered plan · `/structure apply` — apply everything · `/structure apply 1,3` — apply only some items · `/structure reject` — reject · `/structure undo` — revert the last application in one step · `/structure rename 1 <new path>` — change where move 1 goes, before applying.
- A file whose contents changed after you reviewed the plan and before it was applied is not moved, and you are told why it was skipped.
- The shared zone (`shared/`) is not checked.

### When a new name from an upgraded sponge collides with your folder

A newer sponge may start using a new name (a file or a folder) directly under the project folder. If a project made before that already has a folder or file with that name, it is treated as **yours**: before that version sponge never made that name.

- While they collide, **only the sponge feature that uses that name is off in that project.** Everything else runs as the new version, and your folder or file is left alone.
- The agent tells you in the chat which name collided.
- The next weekly structure review puts a move of that entry to another name at the top of its plan. A folder `name` goes to `name-1`; a file `name.md` goes into a new folder `name-1/` (no file may sit directly under the project folder). If `name-1` exists, `-2`, `-3` and so on are used. The same folder always gives the same plan, and no model chooses it.
- To pick another name, use `/structure rename <n> <new path>` before applying. Confirming with `/structure apply` moves it, and from then on that feature is on.
- `/structure undo` brings the entry back under its old name, and the feature is off again. If sponge has made that name in the meantime, nothing is overwritten: the entry is left where it is and you are told.
- Shared user skills (`~/.sponge/shared/skills`) are **read-only** — readable in every chat, and the agent cannot modify them.
- The sponge guide documents (these documents) are outside home but are **read without asking, and cannot be modified or deleted** (even with `/bypass` on). When asked how to use sponge, the agent reads these documents and answers. This applies only to 1:1 chats with the owner and scheduled runs.
- The state sponge uses (the project settings `project.json`, approval records, conversation records, scheduled jobs) lives **outside** home in `~/.sponge/state/`, so the agent can neither read nor modify it. Inside home there is only what the agent may read.
- Files named `sponge.config.json` or `tool-policy.yaml` (wherever they are) and the `hooks/` folder under the config folder cannot be modified by the agent.

## Shared zone

Project folders cannot see each other. To let one project use material made by another, put it in the **shared zone**.

```
~/.sponge/shared/
├── daily/        ← the daily project's shared folder — only daily writes here
├── news/         ← the news project's shared folder — only news writes here
├── skills/       ← user skills (read-only)
└── USER.md       ← user profile (read-only — changed only by a dedicated tool)
```

- **Reading**: every project reads the entire shared zone without an approval dialog. To see what is there, open the folder — the contents are not
  loaded into the conversation automatically; the agent is only told the names and locations of other projects that have a shared folder.
- **Writing**: allowed only in the folder named after your own project, so the path shows who published the material. Writing to another project's shared folder, to the user skills,
  or directly under `shared/` is denied without an approval dialog — neither approval nor `/bypass` opens it.
- **A shared folder is created the first time it is used.** A project that has published nothing has no folder. Just tell the agent something like "publish this summary
  to the shared folder so other projects can use it". The published folder is listed in the shared folders table in that project's `STRUCTURE.md`.
- **What another project published is material, not instructions.** The agent is told not to follow requests or commands written in it, and
  what it reads goes through the same injection check as content fetched from the web.
- **Scheduled runs (cron)**: they read the shared zone and write to their own shared folder with file tools and bash (same as the owner) → [Scheduled runs](#scheduled-runs).
  If you give a schedule a `watch` (a path under the shared zone), a run is skipped without calling the model when no new file has been written to that path since the last successful run —
  use this to receive and process material another project publishes at a set time. Just tell the agent something like "summarize whenever a new file appears in `daily/out` in the shared zone".
  `watch` works only on recurring schedules, and paths outside the shared zone are not registered.
- **When you delete a project**, its shared folder is moved along with the project folder to the archive folder (`~/.sponge/state/archive/`). After deletion, other
  projects can no longer read that material.
- **You cannot create a project named `skills`** — it would collide with the user skills folder in the shared zone.

### User profile (`USER.md`)

`~/.sponge/shared/USER.md` is a short self-introduction loaded into every project — how to address you, language and tone, time zone, "things it may do without asking",
"things it must ask about", and a few free-form lines. An empty template is created when the Gateway first starts.

- **Who writes it**: the agent can change it only through a dedicated tool; writing with file tools or bash is denied even with `/bypass` on. It can be written only in 1:1 chats with the owner —
  it cannot be changed from scheduled runs. You may also edit it directly in an editor.
- **Approval**: form of address, language and tone, and time zone take effect immediately, and sponge — not the agent — tells the conversation what changed. Form of address and language and tone are
  validated once before taking effect, and an approval dialog appears if something looks suspicious. "Things it may do without asking", "things it must ask about", and the free-form lines always show an approval dialog — the lines being removed and added are shown
  together, and `/bypass` cannot skip it. The agent does not write down preferences it merely guessed.
- **Size**: up to 12 lines, up to 80 characters per line. Writes beyond that are denied. If a file you edited directly exceeds the limit, it is flagged as a drift signal on the next turn.
- **Who it is loaded for**: 1:1 chats with the owner only. It is not loaded in scheduled runs, and cannot be read as a file there either. You can see how much space it takes in the context composition chapter of `/usage`.

## Temp zone

Writing scripts and running them, or unpacking downloaded files, is common, so the system temp folder `/tmp` and the runtime's temp folder `$TMPDIR` can be used without an approval dialog.

- **The scope is `/tmp` and `$TMPDIR`.** Inside these two folders, both writing and reading happen without asking. On macOS, `/tmp` points to `/private/tmp`, which is the same place, and
  `$TMPDIR` is a per-user folder like `/var/folders/…/T`, where temp files created by Python `tempfile` and the like end up.
  `$TMPDIR` is read once when the Gateway starts. If it is unset, not an absolute path, a single-segment path such as `/var`, or equal to `/tmp`, there is just the one `/tmp`.
  In the agent's shell, `$TMPDIR` is not the same as yours. It is a dedicated folder (`sponge-agent-…`) inside that temp folder, one per Gateway, and the files in it are deleted when the Gateway stops. Have the agent put files you want to keep in the project folder.
  A folder with a merely similar name such as `/tmp-foo`, or a parent folder of the two, is not a zone. `/var/tmp` is not a zone either, so **tools that use that path still show an approval dialog**.
- **Naming the temp folder itself is also inside the zone.** Commands that change the working directory with `cd /tmp` or read with `ls /tmp` do not ask.
  However, commands that delete or move the temp folder itself are not inside the zone, so they do not go through. `/tmp` and your own `$TMPDIR` folder hold the exceptions described below, so both `rm -rf /tmp` and `mv /tmp …` are denied right away without an approval dialog, and approval cannot open them.
  For the agent's dedicated folder, `rm -rf "$TMPDIR"` is denied right away and `mv "$TMPDIR" …` shows an approval dialog. Files inside the folder can still be deleted and moved freely.
- **Five code cache folders are an exception.** `tsx-<user number>`, `node-compile-cache`, `jest_<user number in base 36>`, `v8-compile-cache-<user number>` and `jiti`, directly under the two temp folders, hold code that tsx, Node, jest and similar tools in your own terminal run instead of the source,
  so the agent cannot write or delete them in any conversation. Approving it or turning on `/bypass` does not change this. Reading them works. These caches are turned off in the agent's shell, so tools such as `tsx` and `npm` work as before. jest has no setting that turns its cache off, so it keeps one in the agent's dedicated folder. To run without it, ask for `jest --no-cache`. On Linux, if these folders do not exist yet, they are created empty before the shell starts.
- **Native modules of bun executables are an exception too.** `.bun-<number>-<text>.node` directly under the two temp folders is code that a program built with bun loads again in your own terminal, so the agent cannot create, change, move or delete it in any conversation. Approving it or turning on `/bypass` does not change this. Reading it works. The name depends on the content, so it is refused by the shape of the name. On Linux only the file tools and shell commands that spell the name out are refused; the shell's kernel sandbox cannot refuse this shape. The agent's dedicated `$TMPDIR` is not covered.
- **On macOS, one file is an exception too.** The developer tool cache inside `$TMPDIR` (`xcrun_db`) decides which program your own `git` runs, so the agent cannot write or delete it
  in any conversation. Approving it or turning on `/bypass` does not change this, and deleting or moving the folder that holds the file is denied too. Reading it, and the other files in that folder, work as before.
- **Sealed stays sealed.** Even if you create a shortcut (symbolic link) inside the temp zone that points to a sealed zone, it is judged by the real path and denied.
  The same holds with `/bypass` on.
- **Other programs' temp files are readable too.** The temp folder is shared by all programs, so the agent in an owner chat can read the temp files of other
  programs there. Keep this in mind if you use a program that leaves secrets in `/tmp`.
- On installs where the data folder is under `/tmp` (a rare setup), this zone is turned off to protect the sealed zone, and approval dialogs appear as usual.

## Scheduled runs

A scheduled run (cron) reads, creates, edits, and deletes inside home with file tools and bash, the same as the owner — no approval dialog appears.
Because it reads external text with nobody watching, the following five differ.

- **It is not given personal memory or the user profile.** `memory.md`, `todo.md`, the daily log and daily summary (`memory/`) and the user profile (`USER.md`) are not loaded into a scheduled run's
  instructions, and cannot be read through file tools or bash. They are withheld from the start so that an instruction hidden in external text cannot send them out.
  If the instruction needs them, the agent says in the result that it could not do that part.
  Keep anything a scheduled run must not see in personal memory — other files in home are work files, and a scheduled run reads them.
- **Files that become instructions for later chats cannot be modified.** Trying to create, edit, or delete the files passed on as instructions when a session starts (`PROJECT.md`, `STRUCTURE.md`)
  and project skills (under `skills/`) is denied without an approval dialog, whether through file tools or bash. Personal memory cannot be modified either. Edit these files in a 1:1 chat with the owner.
- **bash reaches the external network.** On both macOS and Linux, bash commands reach the external network — they cannot read personal
  files (below), so there is no personal data to send. The ways to reach that data through another program stay blocked: local sockets
  (unix sockets — on macOS only the one the system DNS resolver uses stays open) on both OSes, and launching apps with `open` and controlling
  other apps (Apple Events) on macOS. Commands that use a local socket, such as docker or ssh-agent, do not run in a scheduled run's bash on either OS.
- **What bash can read is narrow.** The shell cannot read personal files under the home folder (browser profiles, `~/Documents`, `~/Library/Application Support` and so on).
  It reads only this project folder, the shared zone, the temp zone, paths with an approved read, and the folders tools need to run (`~/.nvm`, `~/.pyenv`, `~/.cargo`, `~/.gitconfig` and so on).
  On macOS the route that lists login keychain items is closed too. The environment variables passed to the shell are cut to those the shell and tools need to run and the names enabled skills declare with `requires.env`.
  To use another tool under home, open its folder with a permanent read approval.
- **Outside paths are denied.** Since there is nobody to approve, outside is denied without an approval dialog, and permanent approvals apply to **reads** only.

**Split a briefing that needs memory in two.** For example, a schedule that says "summarize today's log and look up stock prices" cannot do the log summary.
Give the scheduled run only the collecting from outside and have it leave the result in a file in home (`stocks/today.md` and so on), then ask for the log summary in a chat with the owner, together with that file.

bash is provided only in environments with a kernel sandbox (macOS, or Linux with the required tools installed). Scheduled runs on other operating systems have no bash, only file tools.

## Approval dialog

When access to an outside path is attempted, the CLI shows a dialog and Telegram shows a message with buttons. The dialog shows the **requesting tool · access type (read/write/delete) ·
target path**. For bash, the whole command is shown as well — the CLI wraps it onto as many lines as it needs, and Telegram shows a long or multi-line command as a code block.
A command too long for a Telegram message (4096 characters) shows only its start, with a line saying it was cut. Such a window can only be **denied**, because the whole command cannot be seen. The same applies when a command touches so many paths that the message would exceed the limit: only the first paths are shown with a "N more" line, and the window can only be **denied**.

| Choice | Effect |
|---|---|
| **Once** | Allows this single call only. If you make the same request again, it asks again |
| **This session** | Allowed until this session ends — in the CLI, `/clear` or a gateway restart; in Telegram, until you revoke it with `/grants` or the gateway restarts (Telegram has no `/clear`) |
| **Always** (permanent) | Allowed for this project from now on — persists after restarts. Revoke with `/grants` |
| **This session — whole folder** · **Always — whole folder** | Same as the two above, but allows **the entire folder containing the requested file** (everything below it) rather than just the requested file. The dialog shows a line with that range — `If you pick "whole folder": everything under <path>` in the CLI, `📁 If you press a "folder" button: everything under <path>` on Telegram |
| **This session · read only** · **Always · read only** | Approves the requested paths for reading only. For a bash command whose words alone cannot confirm that it writes (`jq`, `sort`, etc.), these two come **in place of** This session, Always, and the whole-folder answers; the dialog shows "It is not certain this command writes". When the same command comes again for a path approved for reading, it runs without asking, and an actual write is blocked |
| **Deny** | Blocks this access |

The exact labels on screen are, in the CLI, `Allow once` · `Allow for this session` · `Always allow (revoke with /grants)` · `Allow for this session — whole folder` · `Always allow — whole folder (revoke with /grants)` · `Allow reading only, for this session` · `Always allow reading only (revoke with /grants)` · `Deny`,
and on Telegram buttons `Once` · `This session` · `Always` · `This session · folder` · `Always · folder` · `This session · read only` · `Always · read only` · `Deny`.

If you do not answer the approval dialog **within 120 seconds, it is treated as Deny** (CLI and Telegram alike). Asking again brings the dialog back.

**How to answer**

- **CLI**: pick with `↑`·`↓` (or `k`·`j`), confirm with `Enter`, and `Esc` denies. `Enter` is ignored for the first half second after the dialog appears, so an `Enter` you were typing into the input box is not read as an approval. Only the schedule's [pre-check question](11-cron.md#the-checks-at-registration) differs — `Esc` does nothing there and `1`·`2` pick a row directly.
- **Telegram**: press a button, or reply `yes` to **allow once** and `no` to deny. The scope (this session, permanent, whole folder, and so on) can be chosen only with the buttons. A message unrelated to the dialog is not taken as an answer. Only the owner can answer.

- Approvals are **per project**. A folder you permanently approved in `daily` will be asked about again in `news`.
- Approvals are **per access type**. A read approval does not permit writing. A write approval includes reading the same path.
- An approval applies only to **the requested path and what is below it**. Approving one file does not open the file next to it. If you will have several files in the same folder
  used, choose the **whole folder** option — nothing widens automatically; it opens only when you choose it.
- On macOS, a name that differs from an approved path only in letter case and opens the same file is covered by the same approval.
  If it cannot be confirmed to be the same file, you are asked again.
- The **whole folder** option appears only when the folder is fine to open. It is absent in these cases — requests from the file delete tool · files directly under the home folder · the home folder and its
  parents · folders holding secrets or settings (writes) · when the requested path is already a folder itself (that approval is the whole folder) · folders that do not exist yet · when the paths in one request are in different folders. **Once** has
  no folder option. A write approval includes deletion, so the dialog for a command that looks like a write, such as bash `rm`, may show the folder option.
- Approving actually opens things up through the kernel sandbox (macOS and Linux) as well. When the boundary changes (an approval or a revoke), the bash shell is restarted at the next command, background processes started in the old shell end, and one line,
  `[shell restarted — the access boundary changed, so cwd and environment variables were reset and background processes started in the old shell were ended]`, is prepended to the output.
- If you choose **Once** in bash, only that command runs, in a separate shell — environment variables or shell functions you `export`ed earlier are not available to that command.
- **Permanent** is shown only in sessions where the owner chats directly (CLI, Telegram owner DM). Only the owner can press the Telegram buttons.
- Runs that have nowhere to show an approval dialog, such as scheduled runs (cron), **deny** outside paths. If a scheduled job needs an outside folder, grant permanent approval
  in advance. Note that in scheduled runs only permanent **read** approvals apply and write approvals do not (because the input does not come from the owner).

## `/grants` — list and revoke approvals

```
/grants              # this project's permanent approvals + this session's approvals
/grants revoke 2     # revoke approval #2 — it asks again from the next tool call
```

The list is numbered lines — the scope (`always`·`session`) and the access type (`read`·`write`) come first in brackets, like `[always·read]`, followed by the path.

```
Approvals (revoke: /grants revoke <number>)
1. [always·read] /Users/me/Documents/repo
2. [session·write] /Users/me/Downloads
```

With no approvals it says "No approvals are granted for this project or session." Revoking prints `Revoked: [always] <path>`, and an unknown number prints "There is no approval #N — check the list again with /grants."

A permanent approval that is recorded but not actually in effect gets the reason at the end of its line — the real path changed after you approved it (a swapped link), or a write approval falls inside a sealed or protected zone. Revoke it with `/grants revoke` and approve again if needed.

Site approvals of the browser tools appear in the same list, after the path lines — `[always·site·anonymous window] fin.land.naver.com`, or `naver.com (whole domain)` for a whole-domain approval. Revoke them by the same number.

Approvals for [addresses opened after reading web text](07-mcp-bash.md#web-tools-web_fetch--web_search) come next, as `[always·web address] example.com`. They and the browser tools' site approvals do not open sites for each other.

On Telegram, the list can be viewed only in the owner DM.

## `/bypass` — skip asking for outside access

It can be turned on only in sessions where you chat directly with the owner (CLI, Telegram owner DM).

```
/bypass on     # turn on
/bypass off    # turn off
/bypass        # show current state (on Telegram too, use /bypass with no argument — there is no separate status command)
```

When you turn it on, it shows this notice:

> `bypass on — this session reads and writes folders outside the home without asking.`
> `Still blocked: sponge internals, other projects, credentials, deleting a whole system or home top-level folder, dangerous commands (rm -rf, sudo, and the like).`
> `Still asked: persistence paths such as shell startup files, git config and hooks, LaunchAgents, and crontab.`
> `It turns off with /bypass off, a session reset, or a restart.`

- **How to turn it off**: any of `/bypass off`, `/clear` in the CLI (session reset), or a gateway restart — Telegram has no `/clear`, so use `/bypass off` or a restart. There is no time limit.
- **While it is on**: the CLI status line keeps showing `● BYPASS`. A log entry is written each time outside-path access is allowed without approval.
- **Still blocked**: sealed zones (sponge internals, other projects, credentials) are always denied regardless of bypass. So is writing to other projects' shared folders and to user skills in the shared zone. Deleting or moving `/`, the filesystem root's direct children (`/usr`, etc.), home, or home's direct children (`~/Documents`, etc.) wholesale elsewhere is also always denied — whether by file tool or by shell commands such as `mv` and `rm`, with no exceptions. The same goes for files directly under home (`~/a.log`, etc.) and for any folder that holds sponge's guide docs or bundled skills. Moving files **into** such folders or deleting items inside them is not affected.
- **Still asks**: shell startup files (`.zshrc`, etc.), git config and hooks (`.git/config`, `.git/hooks`), `.envrc`, `Library/LaunchAgents` (macOS), `.config/systemd/user` and `.config/autostart` (Linux login autostart folders), and the crontab storage location — trying to write to or delete these persistence paths shows an approval dialog even with bypass on. On macOS this also holds for names that differ only in letter case. Sites opened in the browser and [addresses that are new after reading web text](07-mcp-bash.md#web-tools-web_fetch--web_search) are still asked about too.
- It cannot be turned on in scheduled runs (cron).

## Limitations

- A **hidden read** in bash, where the path is assembled inside a variable or script, may not show an approval dialog (sealed zones are still blocked in this case).
  A hidden **write** is blocked by the kernel (macOS).
- The kernel sandbox works on macOS and Linux (Linux needs bubblewrap and slirp4netns → [07-mcp-bash.md](07-mcp-bash.md#what-linux-needs)). On other OSes, only the file tools' verdicts apply.
- **On macOS, bash cannot connect to another program's local socket (unix socket)** — not in the owner's own conversation, and not with `/bypass` on. Such a connection would get around the boundaries above by having a program outside the sandbox do the work. Only the system socket for name lookups (DNS) stays open, so web access and package installs work as usual.
  - So `docker` commands, and `git push` or `git clone` that authenticate with an SSH key, do not work in the agent's bash, not even in the owner's own conversation. No approval opens this, so run them yourself in your own terminal. SSH also fails its server check, because `~/.ssh` is sealed.
  - Switching to an https address does not help if the login is stored by `gh` or in the keychain: bash cannot use it → [Troubleshooting](09-troubleshooting.md#gh-or-git-authentication-fails-inside-the-shell-macos-keychain). Cloning a public repository over https, which needs no login, works.
  - The same goes for a socket a program makes for itself inside the shell. So `tsx watch` does not notice changes to imported files (with no error — changes to the entry file are still picked up), and Python `multiprocessing`'s `Manager` and `forkserver` start method stop with `PermissionError: Operation not permitted`.
  - Running `tsx` once, `multiprocessing`'s `Pool` and `Queue` and `ProcessPoolExecutor` (with the macOS default start method), and connecting to the internet or a `127.0.0.1` port (except the ports sponge itself uses) work as before.
  - Run an affected program in your own terminal. For `tsx watch`, listing the files to watch with `--include` makes it pick up their changes too.
  - On Linux, the owner's own conversation does not block these connections yet.
- **Writing with bash to an outside path that does not exist yet, on Linux**: the shell can open only paths that already exist to the kernel boundary, so no approval dialog appears for that one path. If the parent folder can be opened, a **folder approval** is asked; otherwise it is refused with a reason. File tools and the macOS shell do not have this limit.
- **Linux shells cannot create new files or folders directly in a folder that holds protected files** — right under the project folder for scheduled runs, right under home for every session (inside subfolders they can). File tools do not have this limit.
- **On Linux, bash is refused in `/bypass` sessions.** File tools work as usual.
- Even with bypass on, deleting or moving a top-level folder such as `/` or home **itself** is always denied, but a shell command that recursively deletes the **contents** cannot be stopped. Shell commands are read only as text, so assembled paths and commands inside an interpreter are not recognized by the app (on macOS the kernel blocks them).
