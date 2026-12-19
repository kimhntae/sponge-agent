# Troubleshooting

The screen messages quoted here are what you see with `language: "en"`. With `"ko"`, the same messages appear in Korean.

---

## Startup errors

### No API key (warning)

```
[warn] No API keys found. Set at least one of ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY, MINIMAX_API_KEY, or KIMI_API_KEY.
```

This warning does not appear in your terminal; it is left in the Gateway's startup output — `~/.sponge/logs/gateway-boot.log` in session mode, `~/.sponge/logs/daemon.log` in always-on mode.

You must set at least one API key for the agent to respond:

```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
# Permanent setting
echo 'export ANTHROPIC_API_KEY=sk-ant-api03-...' >> ~/.zshrc && source ~/.zshrc
```

---

### Config file is corrupt and the Gateway does not start

```
[sponge] ⚠ The config file is corrupt, so the Gateway does not start (~/.sponge/config/sponge.config.json: JSON syntax error (line 3, column 1)) — with a corrupt config it cannot tell which providers and Telegram you turned off. Fix the file, then run `sponge gateway start`.
```

`sponge.config.json` is not valid JSON (a missing comma, quote, or bracket, etc.). The Gateway **does not start** and exits with code 78 —
with a corrupt file it cannot see which providers or Telegram you turned off with `enabled: false`, so a key in an environment variable alone could switch them back on.

- `sponge gateway start`, `restart`, `status`, `sponge gateway install`, `sponge chat`, `sponge project new`, and `sponge setup` (when applying the run mode starts a Gateway) show this line, and the same content is left in the boot log (`[error] …`) and in `gateway.log` (`config.corrupt_refused`, with the reason in English). In always-on mode (an OS service) on macOS, the start is retried once a minute, so the same line can keep piling up in the boot log (`daemon.log`). Linux (systemd) does not restart the Gateway on this exit code (an older service that has not been re-registered with `sponge gateway install` is the exception → [03-gateway.md](03-gateway.md)).
- A JSON syntax error comes with the line and column of the first wrong place (the end of the file if it is cut off). The file contents are not quoted in the message (so that keys are not leaked).
- After fixing the file, `sponge gateway start` makes it go away. If it is hard to fix, delete the file and run `sponge setup` again.
- If you run `sponge setup` with the config file broken, or open `sponge chat` without an API key environment variable, it does not start the wizard; it shows the file path and the reason and exits with exit code 1 (because saving would be refused even if you filled in the whole wizard).
- In this state, **saves** such as `/model` are refused — to prevent overwriting the broken file and losing keys; the original is copied to `sponge.config.json.corrupt-<timestamp>`.

**A config file that cannot be read (`EPERM`/`EACCES`) is not corrupt.** When the data folder is sealed and the read is refused, as inside the shell of a sponge conversation, a notice starting with `The config file cannot be read from this shell …` appears and the same commands exit with code 1. The file may be fine, so do not fix or delete it — run the command again from a terminal that is not sealed. Saves are refused here too, but no `.corrupt-<timestamp>` copy is made.

---

### A notice says files written by a newer sponge are kept read-only

If you use Telegram, the owner gets this notice once when the Gateway starts. The same text also appears in the lines `sponge chat` prints when it connects, in `sponge gateway status`, and in `sponge doctor` — so you can see it there even if you use only the CLI, without Telegram. These three check the files again each time you run them, so once you put a file back, it no longer appears. It means a newer sponge wrote state files (the schedule `cron.json`, the conversation list `conversations.json`, the project list and `project.json`, and so on) that this version cannot fully read — usually because you went back to an older version after using a newer one.

- Those files are not moved to `.corrupt-<time>` and not rewritten. Their contents stay as they are.
- What this version reads depends on where the file differs. If it only gained unknown top-level fields, this version reads the parts it knows (the file that holds missed notifications is the exception: its notifications are not handed over even then, and wait for the newer version). If the file's `version` is above what this version knows, or an unknown field sits inside it (inside an item), **not even the known parts are read** (schedule items and the settings file, below, are exceptions).
- Changes that would have to be saved into such a file (adding a schedule, updating the conversation list, and so on) are not saved.
- When only some schedules or conversations hold a value this version does not know (a new channel, a new schedule kind, and so on), or only some schedules hold a field it does not know, the whole file is not made read-only. Those items are not run or shown and stay in the file as they are (every save writes them back), and the other items are saved as usual.
- For the settings file (`sponge.config.json`), the Gateway still starts with the fields it knows even when its `version` is above what this version knows. The setup wizard does not open, though (`sponge setup` prints one line and exits with code 1), and saving the default model or changing settings is refused with "Not saved: the config file was written by a newer sponge".
- When a newer sponge wrote the project skill approval record (`skill-approvals.json`), this version reads none of it, whatever differs, so **every skill of that project is off** — the notice says so on that file's line. `/skills list` says why in one line, and `/skills approve`, `delete` and `restore` are refused with "written by a newer sponge" without moving any skill. The approvals made in the newer version stay in the record.
- The conversation list `sessions.json` and the model usage state `profiles.json` are covered by this notice too. A file whose version (`$version`) is above what this version knows is kept read-only; a file without the marker is read as version 1.
- A file whose only mismatch is fields this version does not know comes in its own group in the notice, worded as "a newer sponge wrote it, or it was edited by hand" — it does not claim which.
- Conversely, a file of a **lower version** than this one knows comes in yet another group, "older-format files that could not be moved". A sponge whose format changed moves old files to the current version when the Gateway starts, leaving a copy (`<file>.v<old version>.bak`). A file it could not move (no step for that version, a copy of that name with different content already exists, or the move failed) is kept as it is, read-only, and changes that would have to be saved to it are not saved. The Gateway log says why. If a copy with different content stopped the move (the reason in the log ends in `EEXIST`), rename that copy and start the Gateway again — the file is moved then.
- Line-based records (conversation transcripts `sessions/*.jsonl`, system job run history, browser visit log) carry a version (`v`) on every line. A line a newer sponge wrote is skipped on its own and left in the file; the log records it as a `…newer_lines` event (`count` is the number of lines), apart from broken lines. A line in an older version is brought up to the current version as it is read, without changing the file; one that cannot be brought up is skipped, left in the file, and logged as an `…older_lines` event. When there are lines from a newer sponge, the screen says so too for a conversation transcript — see [the notice about lines from a newer sponge](#n-lines-written-by-a-newer-sponge-are-not-shown-in-this-version). Job run history and the browser visit log stay log-only.
- Moving back up to the newer version carries on as before (except for a conversation transcript that this version compacted — see the section below). There is no need to delete or edit the files by hand — deleting the approval record would lose the approvals made in the newer version.

---

### Port conflict

```
[sponge] Cannot start the Gateway: port 3000 is already in use by another process (EADDRINUSE)
```

This line, printed by the Gateway itself, is left in the boot log (`~/.sponge/logs/gateway-boot.log`).

```bash
PORT=8080 sponge chat
```

If what occupies the port is a sponge Gateway you started earlier, stop it with the dedicated command:

```bash
sponge gateway stop
```

If another process occupies it, check directly:

```bash
lsof -i :3000
kill -9 <PID>
```

`sponge chat` and `sponge gateway start` may also tell you about the port being occupied first. The two messages call for different responses.

- `Another Gateway (pid N) is answering on port P — it is not this data directory's Gateway.`: a Gateway started with a different `SPONGE_DATA_DIR`. As instructed, `kill` that pid, or use a different port with `PORT=<number>`. If you just ran `sponge gateway stop`, it confirms shutdown before returning, so this message should not appear — if it does, try once more.
- `Port N is in use by a program that is not a Gateway.`: check with `lsof -i :N` and quit it, or change `PORT`. sponge does not touch that program and does not start a Gateway either.

Other reasons can follow `Cannot start the Gateway:` too (also left in the boot log).

- `no permission to open port N (EACCES)`: a port that needs privileges, such as one below 1024 — change `PORT` to a higher number.
- `could not write the pid file (…)`: check the permissions of the `~/.sponge/run/` folder and the free disk space.

---

### Gateway does not start / does not respond

If `sponge chat` or `sponge gateway start` prints `The Gateway failed to start.`, the few boot log lines shown with it are the cause (config file error, missing key, etc.). The full log is in `~/.sponge/logs/gateway-boot.log` (session mode, rewritten on each startup) and `~/.sponge/logs/gateway.log`. Boot failures in always-on mode go to `~/.sponge/logs/daemon.log`.

```bash
cat ~/.sponge/logs/gateway-boot.log
grep '"event":"gateway.start_failed"' ~/.sponge/logs/gateway.log
```

`The Gateway (pid N) is up but not answering` means the process exists but did not answer within the time limit (usually 15 seconds; up to 60 seconds for a Gateway this run just started). Another terminal may have just started it and it may still be booting, so sponge does not kill that process and waits. If it persists, restart with `sponge gateway restart`.

If you see `The Gateway did not start within N seconds, and this start left nothing in the logs …`, it is not a settings problem — the machine was busy and the start was delayed (see the load average line shown with it). Run it again in a moment.

`A Gateway of a different version is answering on port N … — not attaching to it.` appears when the Gateway's and the CLI's protocols do not match or [their builds differ](03-gateway.md). If no task is running and no other connection is attached, sponge restarts the Gateway once with the current version by itself, so this line does not stay. If you see it, a task is running, another connection is attached, or it cannot be confirmed that this is the Gateway of this data directory — check the reason given, then align it with `sponge gateway restart`. If it stays the same after a restart, update the service definition with `sponge gateway install`.

---

### Build files missing

```
Error: Cannot find module '.../dist/entrypoints/gateway/index.js'
```

`sponge`, `pnpm gateway`, and `pnpm cli` run the source directly, so no build is needed. This error appears only when you run `node dist/…` directly:

```bash
pnpm build
```

---

### Node.js version error

```
SyntaxError: Unexpected token ...
```

```bash
node --version          # must be v22.12.0 or higher
nvm install 22 && nvm use 22
```

---

## CLI connection errors

### Cannot connect to the Gateway

```
[sponge] Cannot connect to the gateway: ws://localhost:3000
Run 'sponge chat' and the gateway starts automatically.
(To run it separately during development, use 'pnpm gateway' in another terminal.)
Error: <cause>
```

The last `Error:` line is the actual cause (`ECONNREFUSED`, etc.). When you use `sponge chat`, the Gateway starts automatically. If you need to run it standalone during development:

```bash
pnpm gateway    # or: node dist/entrypoints/gateway/index.js
```

### Connected to the Gateway, but could not open a conversation

```
[sponge] Connected to the gateway, but could not open a conversation: <cause>
```

The Gateway is running and the connection worked, but the Gateway refused to start the conversation (for example, it could not read the project list file). This is not a connection problem, so there is no need to restart the Gateway — fix the cause after the `:` first.

---

## Conversation errors

### "N lines written by a newer sponge are not shown in this version"

When you open a conversation (the CLI's `/resume`, a new window, a project switch), one line appears under the redrawn turns: "N lines written by a newer sponge are not shown in this version — upgrade sponge to see them again." (for a single line: "1 line written by a newer sponge is not shown in this version — upgrade sponge to see it again."). It goes on: "If this version compacts the conversation, they will not come back even after upgrading." (for a single line: "…, it will not come back even after upgrading.").

- **What**: the conversation's record (`sessions/*.jsonl`) holds N lines this version cannot read. They are on neither the screen nor the model's record. If this version compacts the conversation (`/compact` or automatic compaction), the summary is made without them, and the newer version reads from the compaction onward — so after upgrading they still do not come back to the screen or the model's record. The lines stay in the file.
- **Why**: a newer sponge wrote them — usually because you went back to an older version after using a newer one.
- **What to do**: upgrade sponge again. If you need those lines in the conversation, upgrade before this version compacts it. The lines are still in the file, so do not delete or edit it.

### Responses are strange or the conversation is tangled

When earlier conversation content is contaminated:

```bash
# 1. Check the sessionId
cat ~/.sponge/state/projects/<project>/sessions.json

# 2. Delete the transcript
rm ~/.sponge/state/projects/<project>/sessions/<sessionId>.jsonl
```

The simplest method is `/clear` — it starts a fresh server session, so the agent no longer sees the contaminated
history. Note, however, that **the previous transcript file is kept**, so if you need to remove the file itself,
delete it as above and restart the Gateway.

```
❯ /clear                # start a new session — no longer reads the contaminated history (the record is kept as a file)
❯ /compact              # summary compression — keeps the same session (also runs automatically at 80%)
❯ /project use <other>  # switch to another project (history is independent)
```

Full reset — first stop the Gateway with `sponge gateway stop`. This deletes not only the conversation records but also the settings (API keys, bot token), every project folder, the shared area (`shared/` — including user skills), and the approval records (if you changed `SPONGE_DATA_DIR`, that folder is the target):

```bash
rm -rf ~/.sponge/
```

---

### Response cut off midway / error response

For model API errors, fallback to the next candidate model happens automatically. When it moves on, `<model> failed (<reason>) → trying the next candidate` is shown; when every candidate fails, `All N candidates failed — last: …`. If the run ended because the network is down, `Could not connect to the network — …` is shown instead of a model name.
When `sponge chat` runs without a terminal (a pipe, etc.) it cannot take back text it already printed, so if a candidate wrote part of an answer before the switch, the next candidate's answer follows a line break and the line `Answering again with the next model`.
The candidates are the model in use for this run (the one picked with `/model`, or the default model) first, followed by the rest of the model list, up to 3. How the default model is decided and the `models` settings → [01-installation.md](01-installation.md#choosing-the-model)

Behavior by error type (`classifyError` classifies automatically):

| FailoverReason | Matching errors | Behavior |
|----------------|-----------|------|
| `billing` | 402, insufficient balance | Fall back to the next candidate — fails at once if all remaining candidates are the same provider |
| `rate_limit` | 429, rate limit / overloaded | Fall back to the next candidate |
| `auth` | 401, 403, authentication errors | Fall back to the next candidate — fails at once if all remaining candidates are the same provider |
| `timeout` | 408, timeout (including a model server that does not answer in time), `ETIMEDOUT` / `ECONNRESET`, etc. | Fall back to the next candidate |
| `unavailable` | 500, 502, 503, Cloudflare errors | Fall back to the next candidate |
| `network` | No response because the connection failed — the network is down or the server cannot be reached | Fall back to the next candidate — fails at once if all remaining candidates are the same provider |
| `context_overflow` | Context exceeded | Retry after compaction — with several candidates, fails at once without fallback |
| `format` | 400, response parse error | Fall back to the next candidate — fails at once if all remaining candidates are the same provider |
| `not_found` | 404 — no model or endpoint by that name | Fall back to the next candidate |
| `unknown` | Other | Fall back to the next candidate |

Even without an error, an empty answer or a cut-off one (the stream did not finish) moves on to the next candidate, as long as that attempt did not use a tool. No cooldown is applied in this case. If a tool already ran, the run does not move on, because the same side effect could repeat; it ends with that answer.

A failed model gets a cooldown — a fixed 5 hours for `billing`, and for any other reason 1 min → 5 min → 25 min → 60 min (cap) by the number of consecutive failures. `network` gets no cooldown (the model is not at fault). A cooldown does not turn the model off; it moves it later in the candidate order for the next run, and a model you picked yourself with `/model` is still tried first during its cooldown.

Check the detailed cause in the log:

```bash
grep '"level":"error"' ~/.sponge/logs/gateway.log
```

### Tool result shows as `[BLOCKED: injection signature(s) …]`

The security scan detected a prompt-injection signature in the content that was read (a web page, file, or command output)
and blocked the raw injection. The `[UNTRUSTED CONTENT …]` wrapper is a low-risk detection —
the content is passed through with only a warning label attached. A write to a managed file (memory.md, etc.)
being refused with `[DENIED by tool policy: …]` is the same defense.

If legitimate content is blocked repeatedly (for example, when analyzing security documents), you can turn it off globally:

```json
// sponge.config.json
{ "security": { "injectionScan": { "enabled": false } } }
```

The default is enabled (fail-secure), and turning it off also turns off the defense against memory/skills contamination (not recommended).
Log events: `security.injection.{blocked,wrapped,write_denied,restored,channel_blocked,channel_wrapped,skill_excluded}`

#### A "Revert" window appears at the start of a conversation

If content read from outside carried a low-risk suspicious phrase and the agent copied it into a managed file (PROJECT, STRUCTURE, todo, memory), the next owner 1:1 conversation opens with a window showing the source tool and the added lines. Choosing **Revert** restores the content from just before the write (later changes to that file are lost too); **Keep** leaves it as is. If the window times out with no answer, nothing changes and the next owner conversation asks again. Even with several candidates, once one window ends unanswered the rest are not asked in that conversation; all are deferred to the next one (the start is delayed by at most one wait). Log events: `security.provenance.{candidate,restored,dismissed,deferred}` (on failure, `candidate_failed`, `invalid_candidate`, `review_failed`)

---

### A bash command fails with `Operation not permitted`

The filesystem sandbox (macOS `sandbox-exec` / Linux bubblewrap kernel isolation) blocked reads/writes to a path outside the project directory —
it is blocked the same way whether the command uses a literal path, a variable indirection, or goes through another interpreter. This is intended behavior (details: [07-mcp-bash.md](07-mcp-bash.md#filesystem-sandbox-macos-and-linux)).

If you really need that path, allow it in the approval prompt for **this session** or **permanently** — [10-folder-access.md](10-folder-access.md).
If it was denied without an approval prompt, it is something approval cannot open. The agent says which of these it was in its reply:

- A sealed zone — sponge internal state, settings, logs, other projects' folders, and credentials (`~/.ssh`, etc.)
- A path that points at sponge's own running process (its environment variables, memory or open files)
- A run with nowhere to show an approval prompt — a scheduled run (cron), for example
- Writing in the shared zone anywhere other than this project's own shared folder (other projects' shared folders, directly under `shared/`)
- Changing user skills directly — they change only when you approve a skill draft
- Personal memory (`memory.md`, `todo.md`, daily logs) and the user profile — read and changed only in a conversation the owner is having right now (not in scheduled runs either)
- Files later conversations follow as instructions (`PROJECT.md`, `STRUCTURE.md`, project skills) — in a conversation that cannot change them
- The project's permanent approval records (`project.json`) cannot be read — the file is missing or damaged, or a newer sponge wrote it in a way this version cannot read (a higher `version` than this version knows, or an unknown field inside an item). A file that only gained unknown top-level fields is still read. The skill approval record (`skill-approvals.json`) is not used for this refusal
- (Linux) Writing a new path outside the project from a shell command when it does not exist yet — create it with the file tools, or create it first
- (Linux) Writing under `/proc` from a shell command

If the bash tool itself is not exposed, you are not on macOS/Linux or the isolation tools cannot be used —
check the log event `sandbox.unavailable` (it includes a reason). On macOS, `/usr/bin/sandbox-exec` could not be found.
On Linux, by reason: `bubblewrap` or `slirp4netns` is not installed (`sudo apt install bubblewrap slirp4netns`) ·
AppArmor on Ubuntu 23.10+ blocks user namespaces (`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`) ·
`/dev/net/tun` cannot be opened (in a container, pass `--device /dev/net/tun`). In a `/bypass` session, Linux bash is refused with a reason.
A proxy at `127.0.0.1` being unreachable from the Linux shell is also intended (details: [07-mcp-bash.md](07-mcp-bash.md#what-linux-needs)). There is no setting to use bash without kernel isolation
(an unknown key in the `sandbox` section, such as `enabled`, logs a `sandbox.config.invalid`
warning).

---

### `gh` or git authentication fails inside the shell (macOS keychain)

In the agent's bash, `gh auth status` says you are not logged in, or a git push or a private repository clone asks for a password or
ends in an authentication failure. The same command works in a terminal outside sponge.

On macOS, `gh` and git's `credential-osxkeychain` keep their credentials in the keychain. The keychain is a credential store, so
the shell of every session cannot connect to the keychain service — in the owner's own conversation, in a `/bypass` session, and no approval opens it; this is intended
(details: [07-mcp-bash.md](07-mcp-bash.md#filesystem-sandbox-macos-and-linux)). Plain https connections are not blocked, so cloning public repositories and installing packages work.

Do work that needs authentication (push, private repositories, `gh` commands) in a terminal outside sponge.

### Many `sponge-oneshot-…` and `sponge-web-search-…` folders pile up in `~/.claude/projects`

If you use claudecode, Claude Code's `~/.claude/projects` may hold hundreds of empty folders whose names contain `sponge-oneshot-` or `sponge-web-search-`.
Earlier versions started each one-shot call, such as a conversation summary or a web search, in a new temporary working folder, and Claude Code left one folder behind per call.
The current version uses one fixed working folder per kind of call inside the sponge data folder, so no more pile up. sponge does not remove the old ones (they are outside its data folder); you can delete them yourself — they hold no conversation history.

---

### A notice says a file is broken, a write failed, or an internal error occurred

The Gateway can send notices like these to the owner when it starts or while it runs. `sponge gateway status` and `sponge doctor` show the same.

- `⚠️ [project] The conversation list file was damaged, so it started over empty … The original was kept in <path>` (rollback candidates and the structure review record look the same): the broken original is kept beside it as `*.corrupt-<timestamp>`. To recover the records, look at that file and restore it. A notice saying the file cannot be read is a permission or state problem; the file is left where it is, and you are told at every start until it is fixed.
- `⚠️ Writes to the <store> are failing, so changes are not reaching the disk …`: check the free disk space and permissions. The failure count is in `sponge gateway status`, and which file it was is in `gateway.log`.
- `⚠️ An internal error (unhandledRejection) occurred…` · `🚨 An internal error (uncaughtException) occurred…`: the Gateway keeps running. Each kind is told at most once an hour; details are in `gateway.log`.
- For notices that a schedule file or a watch job's progress record is broken, see [11-cron.md](11-cron.md#when-a-schedule-file-is-broken).

---

## Gateway errors

While using the CLI and the Telegram bot normally, you will not see the errors below — they appear when a client you built yourself or
an automation script does not follow the protocol correctly. For raw error frames and the full protocol
spec, see [gateway-rpc.md](gateway-rpc.md#common-error-frames).

- **"invalid handshake"**: the first request after connecting was not `connect`.
- **"unknown method"**: you called a method the server does not know — the sponge version may differ.

---

### `send` — channel not available

```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "channel \"telegram\" not available" } }
```

This happens when you use `channel: "telegram"` while there is no bot token in either the settings file (`channels.telegram`) or the `TELEGRAM_BOT_TOKEN` environment variable, or while Telegram is turned off in the settings (`enabled: false`). Turn it on and enter a token with `sponge setup` (or set the environment variable), then restart the Gateway.

---

## Telegram errors

### The bot does not respond

1. Check the bot token — `channels.telegram` in the settings file (`botToken`; `enabled` may be omitted) or `TELEGRAM_BOT_TOKEN`. If the settings have `enabled: false`, Telegram is off even with the environment variable
2. Check that `~/.sponge/logs/gateway.log` has a `telegram.started` event
3. Check in BotFather that the bot is active (`/mybots`)
4. If there is no response even in the owner's DM, check that `ownerId` is registered — if it is not, even the owner's DM is blocked and a `telegram.admission.owner_unset` warning is logged (register it with `sponge setup`).

The bot responds **only in the 1:1 conversation with the owner**. No response in any other chat is not a malfunction but the admission gate → [05-telegram.md](05-telegram.md#chats-that-get-a-response--only-the-owners-11-dm-2026-10-05).

### Replies arrive up to 17 minutes late while the Mac sleeps

**Symptom**: When the Mac running the Gateway goes to sleep, replies to Telegram messages arrive a few minutes to about 17 minutes late. While the Mac is awake, replies are immediate.

**Cause**: During sleep, macOS runs the network only during brief wakes every 15–17 minutes (`DarkWake`). The Gateway receives messages only during those short wakes. `pmset -g log | grep DarkWake` shows when it woke.

**Fixes** — both work **only while the power adapter is connected**, and closing a laptop lid puts it to sleep regardless of these settings.

- Keep the Mac awake while on power:
  ```bash
  pmset -g | grep ' sleep'           # note the current value (minutes)
  sudo pmset -c sleep 0              # no sleep while on power
  sudo pmset -c sleep <original>     # undo
  ```
- Keep it awake only while the Gateway is running (system settings unchanged):
  ```bash
  sponge gateway status        # N in "running (pid N)"
  caffeinate -s -w <PID>       # ends together with that Gateway
  ```
  Restarting the Gateway changes the pid, so run `caffeinate` again.

---

## Browser tool errors

### The tool says "the browser cannot be used on this machine"

The tool gives the reason with it — Google Chrome (or Chromium) is not installed · there is no screen to show a window on (no `DISPLAY` or `WAYLAND_DISPLAY` on Linux) · this operating system is not supported. The last line of `sponge doctor` shows the same reason. Install Chrome or start from a session that has a screen. Meanwhile the agent falls back to `web_fetch` or asks you to look at the page yourself.

### The tool says "browsers of other projects use every free slot"

Project Chromes are limited to 4 at a time across all projects. A slot frees up only when one of them closes, 10 minutes after its last use — ask again a little later. The agent does not retry until you say so.

### The browser says another program holds its control port

The browser could not start. Close the other program that holds the port and ask again. The agent does not retry on its own.

### A CAPTCHA or bot check stops the page

The agent neither solves nor works around it. Solve it yourself in the Chrome window on the computer running sponge, then tell the agent to continue.

### A move was stopped because the site is not approved

The page tried to go to another site you have not approved, so it was stopped. If you need that site, have the agent open its address directly — the approval dialog appears then. A link that tries to open a new tab does not open it either.

> How to turn the browser tools off and what the logged-in window leaves on disk → [07-mcp-bash.md](07-mcp-bash.md#browser-tools-browser_open-and-7-more)

## Skill errors

### A skill does not appear in `/help`

The skill list in `/help` is the active skill list received from the Gateway when you opened `sponge chat` (or after you changed skills with `/skills`) — the same one autocompletion uses. If you just made the skill, reopen `sponge chat`. Drafts awaiting approval are not listed (check `/skills list`), and a skill with the same name as a built-in command such as `help` or `clear` is left out too (because `/name` runs the built-in command).

Check the activation conditions:

```bash
# when requires.bins contains "gh"
which gh    # if missing, install the gh CLI

# when requires.env contains "NOTION_API_KEY"
echo $NOTION_API_KEY   # if empty, set the environment variable
```

These checks run in your shell. A Gateway started in always-on mode (an OS service) does not get your shell's environment variables (the service definition carries only `SPONGE_DATA_DIR`, `PORT` and `PATH`), so a `requires.env` skill can be off even when your shell shows the value. `requires.bins` is looked up on the `PATH` saved when the service was registered; after installing a new program, run `sponge gateway install` again.

Check for SKILL.md frontmatter format errors:
- The `---` delimiter must be on the first line
- The `name` and `description` fields must be present

Check the log (`~/.sponge/logs/gateway.log`) for `skills.parse.skipped` (no frontmatter, a required field missing), `skills.metadata.malformed` (the `metadata` line is not valid JSON), and `security.injection.skill_excluded` (excluded for an injection signature). Folders whose name starts with `.` are not read as skills.

---

## Log analysis

Sponge records every event as a JSON structured log in `~/.sponge/logs/gateway.log`
(the same whether started with `pnpm gateway` or `sponge chat` — the gateway that `sponge chat` starts in the background
also writes to this file). When the file exceeds 10MB it rotates automatically to `gateway.log.1` and `.2`, and
at most 3 files (about 30MB) are kept. By default, the `debug` level is not recorded.

The `sponge chat` window side (connection errors, rejected requests, etc.) logs to `~/.sponge/logs/cli.log` in the same folder — several windows append to the one file, and each line a window writes carries a `windowKey` naming it.
The `build.identity_unreadable` warning that a `sponge` command such as `sponge chat` or `sponge gateway status` records when it cannot read its own [build identity](03-gateway.md) goes into this file too — that line has no `windowKey`, and nothing about it appears on the command's screen.
If a window fails to write to this file for the first time, a warning appears once on that window's screen — check disk space and folder permissions.

```bash
# Watch in real time
tail -f ~/.sponge/logs/gateway.log

# Errors only
grep '"level":"error"' ~/.sponge/logs/gateway.log

# A specific event
grep '"event":"gateway\.' ~/.sponge/logs/gateway.log

# Pretty print (requires jq)
tail -f ~/.sponge/logs/gateway.log | jq '.'
```
