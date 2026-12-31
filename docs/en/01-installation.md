# Installation and Environment Setup

## Requirements

| Item | Version |
|------|------|
| macOS (on a Mac) | **≥ 15.2** — on older versions [the file tools do not work](09-troubleshooting.md#the-file-tools-say-they-need-macos-152-or-later) |
| Node.js | **≥ 22.12.0** |
| pnpm | 10.23.0 (only when running from a repository checkout) |

```bash
sw_vers -productVersion   # Mac: check for 15.2 or later
node --version   # check for v22.12.0 or later
pnpm --version   # check for 10.x (repository checkout only)
```

If your version is too old:

```bash
nvm install 22 && nvm use 22
# or
fnm install 22 && fnm use 22
```

On Linux, the bash tool's shell isolation (bubblewrap) has been verified on a real Linux environment. Gateway service registration (systemd) is implemented but has not yet been tested on a real Linux environment; please report any problems.

---

## Install and run

```bash
npm i -g sponge-agent
```

This installs the `sponge` command globally. Verify with `which sponge`, then continue with "Run" below.

### From a source checkout (development)

To run from a cloned repository instead, install dependencies and register the global `sponge` command:

```bash
pnpm install
```

To use the `sponge` command from any directory, run this once:

```bash
pnpm link --global
```

Verify after registering:

```bash
which sponge   # ~/.local/share/pnpm/sponge or ~/Library/pnpm/sponge
```

> Without global registration, you can run the same thing **inside the project directory** with `pnpm chat` / `pnpm run setup` (`pnpm setup` is pnpm's own command and does not open the wizard).

### Run

Start the Gateway automatically, check settings, and connect the CLI in one step:

```bash
sponge chat
```

On first run, the setup wizard opens automatically when no usable provider environment variable is set and the settings are not complete. The environment variables are the provider API keys and `CLAUDE_CODE_PROVIDER=1`; the key of a provider you turned off with `enabled: false` in the settings file does not count. A provider key stored with [`sponge secret`](#stored-secrets-sponge-secret) also counts the settings as complete (also while a locked keychain keeps it from being read). To run the wizard on its own:

```bash
sponge setup
sponge project new <name> [description]   # create a project right away
```

When there are no projects yet and you open `sponge chat` in a terminal for the first time, it asks how to create your first project:

```
[1] Light — start right away (a daily project is created for you)
[2] Proper — name the project, then fill in its settings in the chat
```

Only Enter (= 1), `1` and `2` are taken as answers. Any other input (such as a slash command typed ahead) is not taken as a choice; a notice is shown and the same question is asked again. If you choose `2`, it asks for a project name and creates it at once, and once the chat screen is up the agent starts writing the settings draft without any input from you (the same as `/project new`); if the name does not follow the rules, it starts light. A project name uses lowercase letters and digits, with a single `_` allowed only between characters (up to 64 characters, e.g. `my_blog`). `skills` cannot be used as a project name because it clashes with the user skills folder.

If the project list file (`state/projects.json`) cannot be read, it is not treated as having no projects: this question is skipped and only a one-line notice (with the file path) is shown. The file is left as it is, so fix it or restore a copy and open the chat again. In the same case Telegram's `/project`, `/structure` and `/project delete` say the list cannot be read instead of "no projects registered" or "unknown project", and a room's first message does not try to create the `daily` project but ends with the same notice (`sponge chat` shows it when it connects).

The wizard's first screen is **language selection** (`English`·`한국어` (Korean)). The default selection follows the operating system language (`한국어` if the OS is Korean, `English` otherwise), and your choice is saved to `language` in the settings file. If you run `sponge setup` again, the saved value is the default selection. This choice applies to the Telegram channel's guidance text, the `sponge chat` conversation screen (approval prompt, pickers, status bar, slash command responses), `sponge` command output (`--help`, `sponge gateway …`, `sponge project new`, first-project guidance), the rest of the setup wizard, the `/grants` table, the `/usage` screen, and error messages, and off-screen notices such as security warnings, scheduled-task notifications, and run failures — the wizard switches language starting from the screen right after you choose. If the settings file is missing or unreadable, the operating system language is used. The agent's replies also come in this language (unless you clearly ask for another language in the conversation). Title lines of project files and logs are always English, regardless of language.

When you enter an API key and move on, the wizard checks Anthropic, OpenAI, and Google keys with the provider. If the provider refuses the key, the same screen shows the reason and asks for it again — this also applies when you keep a saved key. If the network is unreachable or the provider's keys cannot be checked, the wizard shows a warning and moves on.

After the tool settings you choose the **bundled skills** (tools → bundled skills → channels). All are on by default, and only the ones you switch to `[ ]` are saved as off. Running `sponge setup` again keeps what you turned off in the CLI. A skill that is missing a program or an environment variable shows `[-]` (move the cursor to it to see the reason under the list), and Space leaves it alone — this is judged from the shell running setup, which can differ from the environment of an always-on service. What the marks mean and what turning a skill off does → [06-skills.md](06-skills.md#turning-bundled-skills-on-and-off)

At the end, the wizard asks for the **Gateway run mode** — session mode (only while `sponge chat` is open) or always-on mode (registered as an OS service). If Telegram is enabled and this machine can use an OS service, always-on mode is preselected (if a service is already registered, always-on mode is always the default). Pressing Enter on the confirmation screen saves your settings and applies the chosen mode, then shows the run mode, Gateway status, and the command to stop it. Details → [03-gateway.md](03-gateway.md#choosing-the-run-mode-in-setup)

If the wizard that `sponge chat` opened ends without saving your settings (no interactive terminal, cancelled, or an error), it says why and exits with code 1 — it does not ask about a first project or start the Gateway. Run it again and the wizard opens again.

In a terminal with at least 256 colors and 72 columns, the sponge character waves on the welcome screen, and the result screen shows its face smiling or crying depending on whether the run mode was applied. Any other terminal (including one with `NO_COLOR` set) shows the text alone; the content is the same.

All subcommands:

| Command | Description |
|--------|------|
| `sponge chat` | Check settings → auto-start the Gateway → connect the CLI (the default way to use it) |
| `sponge setup` | Run only the setup wizard (API key · model · tools · bundled skills · channels · Gateway run mode · where keys are kept) |
| `sponge project new <name> [description]` | Create a project right away — the description becomes what the project does (Identity); fill in the rest with the agent by entering it in `sponge chat` with `/project use <name>` |
| `sponge gateway status\|start\|stop\|restart` | Show, start, stop, or restart the Gateway ([03-gateway.md](03-gateway.md#management-commands)) |
| `sponge gateway install\|uninstall` | Register or remove the Gateway as an OS service — registering enables always-on mode ([03-gateway.md](03-gateway.md#running-continuously-os-service)) |
| `sponge secret set\|list\|rm` | Store, list, and remove API keys, the bot token, and search keys, entered with hidden input ([Stored secrets](#stored-secrets-sponge-secret)) |
| `sponge security audit` | Security audit — see below |
| `sponge doctor` | Check your own text for names of tools that do not exist, the config file for wrong entries, files that cannot be read, and problems the running Gateway reports — see below |
| `sponge --version` · `sponge -v` | Print the installed version on one line and exit — a release prints a version like `0.1.0`; a source checkout adds the commit |
| `sponge` | Print usage |

The `sponge` command runs `.ts` files directly with `tsx` internally, so source edits take effect immediately without a build (`dist/`).

#### `sponge security audit`

Checks file permissions, Gateway settings, config secrets, and hook files. It only reads — no flag makes it change a file.

```bash
sponge security audit                 # human-readable format
sponge security audit --how-to-fix    # also print how to fix each finding
sponge security audit --json          # machine-readable (always includes how to fix)
```

The exit code tells you the result, so you can use it as a gate in CI.

| Exit code | Meaning |
|---|---|
| `0` | Everything was checked and nothing is critical. There may be warnings or information |
| `1` | There is a critical finding — also when something could not be checked |
| `2` | Nothing critical was found, but something could not be checked — this does not mean it is safe |

Critical means **someone else can reach it now**: a config file other users can read or write (`fs.config-world-readable`, `fs.config-world-writable`) and the keys in it, a hook file the group or other users can write (`hook.world-writable`), and a Gateway open beyond this computer without a token (`gateway.non-loopback-bind`). Such a bind with a token is a warning.

A value in the config file shaped like an API key or a token is reported as `config.plain-secret`. In a config file only you can read and write (`sponge setup` saves it that way) it is a warning and does not change the exit code. When the file is open to other users it is critical. A key is named after the provider whose `providers.<provider>.apiKey` field holds it; when it is not known whose key it is, it is reported as just `api_key`. For provider, Telegram, and search keys, run `sponge setup` again: it moves them to the [secret store](#stored-secrets-sponge-secret) and removes them from the config file. While keys stay there, keep the file readable only by you (mode 600), and leave it out of backups and anything you share. If the file was open, run `chmod 600` on it first, and issue a new key if someone may already have read it.

[Stored secrets](#stored-secrets-sponge-secret) are checked from the list and the file alone (the keychain is not read). Values in the dedicated file give the warning `secrets.plain-file`; that file open to other users is critical, `secrets.file-permissions`; a stored key still left in the config file is the warning `secrets.config-unused`; a key in the config file that is not stored and does not look like a key (so `config.plain-secret` does not catch it) is the warning `secrets.config-plain`; a list or file that cannot be read is the warning `secrets.unreadable` (something that could not be checked).

When the group or other users can access the data folder (`~/.sponge`) or `config/`, `projects/` or `shared/` below it, each such folder gets the warning `fs.data-dir-permissions` (`state/` and `state/projects/` get `fs.state-dir-permissions` and `fs.sessions-dir-permissions`). sponge makes these folders accessible only to you (mode 700), and the Gateway narrows folders that were made wider before when it starts. It does not narrow a folder that is a symbolic link; run the suggested `chmod 700` yourself.

A missing file or folder is told apart from one that could not be checked. When it cannot be checked for any reason other than being absent (a permission problem, for example), a warning (`fs.path-unreadable`, or `hook.unreadable` for a hook file or the hooks folder) shows the error code and the path — that item's permissions were not audited, and the exit code is 2 unless there is a critical finding.

When the config file cannot be read or its content is broken (a JSON syntax error, or JSON that is not an object), the `config.unreadable` warning shows the reason and the path, and the command exits with code 2. The plain-text secrets and Gateway settings in the config are then not checked — fix the config file and run the audit again. One risk that the environment variables show by themselves is still reported: when `SPONGE_HOST` is an address outside loopback and there is no `SPONGE_GATEWAY_TOKEN` (an empty value counts as none), the critical `gateway.non-loopback-bind` is reported as well and the command exits with code 1. A `gateway.authToken` written in the config file does not count while the file cannot be read.

The report header and summary lines and the description and fix text of every finding follow your configured language (the `message` and `remediation` fields of `--json` output too). A finding's `checkId` and `severity` values and the exit code do not depend on the language.

#### `sponge doctor`

Checks in one go whether the config file, the project list, files kept read-only, or the running Gateway has a problem. If the scheduled instructions, skills or memory you wrote name a tool that sponge has removed, it also says what to use instead — such a schedule fails when it calls the missing tool. Run it when something seems wrong.

```bash
sponge doctor
```

- **Where it looks**: the shared skills (`shared/skills/`) and the `cron.jobs` schedules in the config file (`sponge.config.json`), which every project uses; and for each project, the scheduled instructions, the project skills' `SKILL.md`, and `memory.md`. Past records (daily logs, summaries, conversation records) are left out — they describe what already happened.
- **Output**: one line per hit — `project ("shared" for the shared sources) · file (or schedule name) · line · removed name → what to use instead`. With nothing found, one "No problems" line.
- **Config check**: when a `providers` or `channels.telegram` entry in `sponge.config.json` has a field of the wrong type (for example `apiKey` written as an unquoted number), it prints one line — `file · path — wrong value type; this entry is skipped`. The Gateway skips that entry (treats it as off) and logs the same place at start. The value itself is never printed. Fix it, then restart the Gateway. When the config file as a whole cannot be used (a JSON syntax error, or JSON that is not an object, such as `[]`), one line says so — `shared · config/sponge.config.json — could not read: <reason>`. The reason carries none of the file's text (a syntax error gives only its position).
- **Project list check**: when the project list file (`state/projects.json`) cannot be read — it is broken, has the wrong shape, or cannot be opened because of permissions or a folder problem — it shows the file path and a line saying that every project's distillation, retention cleanup and missed-notification keeping are stopped meanwhile. The file is never touched — fix it by hand or restore it from a backup, and the jobs resume on their own without restarting the Gateway.
- **Read-only file check**: when there are files kept read-only (the config file included) because a newer sponge wrote them, they have fields this version does not know, or they are an older version that could not be moved forward, it shows their paths in the same text as the notice at Gateway start. The files are never touched. [Troubleshooting](09-troubleshooting.md#a-notice-says-files-written-by-a-newer-sponge-are-kept-read-only) says what it means and what to do. If the state folder cannot be checked, a `could not read` line says so.
- **Browser line**: at the end it says in one line whether the project browser tools found a Chrome to use (`Chrome found — <path>`), or why they cannot be used (no Chrome, no screen, unsupported operating system). This line does not affect the result or the exit code.
- **Notices from the running Gateway**: when a Gateway is up, the problems it reports (failed writes to stores such as transcripts, session files and the last-run record of schedules; broken or unreadable files) are shown too, under `Problems the running Gateway reports:`. The project list and read-only file notices already shown above are not repeated. When the Gateway cannot be asked (it is down, or a different build), only one `ℹ️ Could not ask the running Gateway …` line appears and the exit code does not change.
- **It changes nothing** — it only reads. Edit the files yourself as shown. For a scheduled instruction, ask in a chat to update that schedule.
- Exit code 1 when anything was found, a file could not be read, a config entry has a wrong type, a file is kept read-only, or the running Gateway reports a problem, otherwise 0. The browser line does not change this.
- For tools it looks for names only — a sentence that describes a tool's behavior wrongly is not caught.

#### Running components on their own during development

You can run the Gateway and the CLI in separate terminals (for development and debugging):

```bash
pnpm gateway   # start only the Gateway server (terminal 1)
pnpm cli       # connect only the CLI REPL (terminal 2)
```

### Production mode (repository checkout only)

This works only in a clone of the repository — the package installed with npm carries neither the build config nor TypeScript, so use `sponge chat` and `sponge gateway` there.

```bash
pnpm build   # creates the dist/ directory

# Run the Gateway and CLI separately (sponge chat runs the source regardless of the build)
node dist/entrypoints/gateway/index.js   # Gateway server (terminal 1)
node dist/entrypoints/cli/index.js       # CLI REPL (terminal 2)
```

---

## Stored secrets (`sponge secret`)

Keeps API keys, the Telegram bot token, and search keys apart from the settings file instead of in it as plain text. On macOS the login keychain is the default.

```bash
sponge secret set provider.anthropic   # asks for the value with hidden input
sponge secret list                     # name, place, state, and where the value in use comes from (never the value)
sponge secret rm provider.anthropic    # shows what would stop, asks for confirmation, then removes
```

| Name | Value |
|---|---|
| `provider.<provider>` | Key of a provider that uses an API key — `anthropic`, `openai`, `google`, `openrouter`, `deepseek`, `groq`, `together`, `fireworks`, `minimax`, `kimi-coding` |
| `telegram.bot-token` | Telegram bot token |
| `search.brave` | Brave web search key |

- **The only way in is hidden input at a terminal.** A value is not accepted as a command-line argument, from a pipe, or from a script, and no command shows or exports it. A value is up to 1024 letters, digits, and symbols without spaces; spaces and line breaks around it are dropped.
- **Only the names above are accepted.** Values a skill uses (such as `NOTION_API_KEY`) are still passed as environment variables.
- **Do not paste keys into a conversation.** What you paste is sent to the model and stays in the conversation record. The agent is instructed not to store it and to point you to this command, but if you have already pasted a key, revoke it and issue a new one.

### Which value is used

The first one found in this order: **stored value → settings file → environment variable.** A provider or Telegram turned off with `enabled: false` stays off even when a value is stored. The Gateway does not move or delete keys in the settings file by itself — `sponge setup` is what moves them ([below](#when-sponge-setup-moves-the-keys)). If the same key is still in the file after it is stored, the startup log, `sponge gateway status`, and `sponge security audit` report an unused plain-text key. If a plain-text key that is not stored remains there, the startup log (`secrets.config_value_plain`) and `sponge security audit` report it.

Storing only the bot token connects Telegram, but the owner (`ownerId`) is registered through `sponge setup` ([05-telegram.md](05-telegram.md)).

### When `sponge setup` moves the keys

If there is at least one key to keep, the wizard asks **where to keep the keys** (the macOS keychain or a dedicated file; the keychain only on macOS) just before the final review. Saving stores the newly entered keys and the keys that were in the settings file (including those of a provider or Telegram you turned off) in that place, removes them from the settings file, and writes the choice to `secrets.store`. Values already stored move to the chosen place too. If you leave before saving, nothing changes.

- **A stored key is not asked for again.** It shows as `set — press Enter to keep it`. A key that cannot be read shows as `stored — cannot be read now`, and you can pass it as it is.
- **Removing a provider** keeps its stored value and writes `enabled: false`; picking it again later brings the value back. A key that was only in the settings file is deleted when you remove its provider. Emptying the search key field removes the stored value too.
- **What could not be moved** is named when setup ends: a value that cannot be read, a value with characters the store does not take, and a value changed in the settings file while the wizard was open stay where they are.
- If a value cannot be stored, the settings file is not changed. Values stored before it are already in use, and the screen names them.
- If the list of stored values (`state/secrets.json`) cannot be read, the wizard does not start.

### When a running Gateway picks it up

| What you stored | Takes effect |
|---|---|
| A new key for a provider already in use | From the next request |
| The first key for a provider | After `sponge gateway restart` |
| Telegram token | Reconnects with the new token within 30 seconds |
| Search key | Noticed within 30 seconds; used by conversations opened after that |

### Where values are kept

`secrets.store` at the top level of the settings file decides where newly entered values go: `"keychain"` (the default on macOS) or `"file"` (the default elsewhere).

```json
{ "secrets": { "store": "file" } }
```

- **Keychain**: the item's service name is `sponge-agent:<real path of the data folder>`. Each data folder has its own items, so if you move the folder or copy it to another computer, enter the values again. Deleting the data folder leaves the keychain items behind, so remove them with `sponge secret rm` first.
- **Dedicated file**: `~/.sponge/state/secret-values.json`, readable only by you (mode 600). **It is not encrypted** — the Gateway startup log and `sponge security audit` say so.
- After changing the place, enter a value again with `sponge secret set`, or choose the new place in `sponge setup`, to move it.

### When a value cannot be read

The Gateway starts even if the keychain is locked or the file is broken. A value in the settings file or environment is used if there is one; otherwise only the feature that needs the value stops. `sponge gateway status`, the `sponge chat` startup notice, and a Telegram notice to the owner name it. Once you unlock the keychain it resumes without a restart. If the list of stored values (`state/secrets.json`) is broken, fix the file and restart the Gateway. If a value is reported as listed but empty, enter it again with `sponge secret set`.

**If you go back to an older version**, it cannot read stored values (keys moved by `sponge setup` included). Put the keys back in the settings file or environment variables.

---

## Environment variables

### API keys (at least one required)

| Variable | Description |
|------|------|
| `ANTHROPIC_API_KEY` | Anthropic API key (to use Claude models) |
| `OPENAI_API_KEY` | OpenAI API key (to use GPT models) |
| `GOOGLE_API_KEY` | Google API key (to use Gemini models) |
| `OPENROUTER_API_KEY` | OpenRouter API key (gateway; models are `openrouter:<model>`) |
| `DEEPSEEK_API_KEY` | DeepSeek API key |
| `GROQ_API_KEY` | Groq API key (models are `groq:<model>`) |
| `TOGETHER_API_KEY` | Together AI API key (models are `together:<model>`) |
| `FIREWORKS_API_KEY` | Fireworks AI API key (models are `fireworks:<model>`) |
| `MINIMAX_API_KEY` | MiniMax API key (models keep their `MiniMax-…` names) |
| `KIMI_API_KEY` | Kimi Coding API key (models are `kimi-coding:<model>`) |
| `CLAUDE_CODE_PROVIDER=1` | Enable the Claude Code CLI provider (no API key needed, requires the `claude` CLI to be installed) |

If there are no API keys at all, a warning is left at startup (not in your terminal: in `gateway-boot.log` in session mode, in `daemon.log` in always-on mode → [09-troubleshooting.md](09-troubleshooting.md)). You must set at least one for the agent to respond.
If Claude Code is installed and logged in, `CLAUDE_CODE_PROVIDER=1` alone is enough, with no API key.

```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
# or
export OPENAI_API_KEY=sk-...
# or
export GOOGLE_API_KEY=AIza...
# or (no API key needed if the claude CLI is installed)
export CLAUDE_CODE_PROVIDER=1
```

To make it permanent:

```bash
echo 'export ANTHROPIC_API_KEY=sk-ant-api03-...' >> ~/.zshrc
source ~/.zshrc
```

### Optional

| Variable | Default | Description |
|------|--------|------|
| `TELEGRAM_BOT_TOKEN` | (config `channels.telegram.botToken`) | Fallback used when neither a stored value nor the settings file has a bot token. When set, the Telegram bot is activated when the Gateway starts |
| `PORT` | `3000` | Gateway WebSocket server port |
| `SPONGE_DATA_DIR` | `~/.sponge` | Storage path for session, profile, and settings data |
| `SPONGE_HOST` | (config `gateway.host`, otherwise `127.0.0.1`) | Gateway bind host |
| `SPONGE_GATEWAY_TOKEN` | (config `gateway.authToken`) | Auth token for remote connections. **Loopback connections are trusted without a token**, so it is only needed when connecting from outside |
| `SPONGE_WORKING_DIR` | (the Gateway's cwd) | Working directory for the Gateway. When `sponge chat` starts a detached gateway, it **injects its own cwd** — you rarely need to set this yourself |
| `SPONGE_DEBUG_TRANSCRIPT` | (none) | If `1`, enables transcript debug logging |
| `BRAVE_API_KEY` | (config `tools.web.search.brave.apiKey`) | Brave web search key. Fallback used when neither a stored value nor the settings file has a key |

> API keys, the Telegram bot token, and search keys are taken in this order: **a value stored with [`sponge secret`](#stored-secrets-sponge-secret) → the settings file (`~/.sponge/config/sponge.config.json`) → the environment variable.**
> The environment variable is used only when neither of the first two has the value.
> Turning Telegram off in `sponge setup` records `enabled: false` in `channels.telegram`, so Telegram stays off even if `TELEGRAM_BOT_TOKEN` is exported in the shell.
> For `SPONGE_HOST` and `SPONGE_GATEWAY_TOKEN`, **environment variables take precedence over the settings file** (the `gateway` section is the fallback).
>
> **A Gateway registered in always-on mode (OS service) receives almost none of the shell's environment variables** — the service definition carries only `SPONGE_DATA_DIR`, `PORT`, and `PATH`. In always-on mode, store API keys and the Telegram bot token with `sponge setup` or `sponge secret`, and put `gateway.host` and `gateway.authToken` in the settings file. Use `providers.claudecode.enabled: true` instead of `CLAUDE_CODE_PROVIDER=1`.

---

## Data directory

Point `SPONGE_DATA_DIR` at a **folder dedicated to sponge**. When it starts, the Gateway narrows this folder and the sponge folders below it to owner-only access (mode 700), so pointing it at your home folder or a folder shared with others cuts off access for other users and groups.

On first run, `~/.sponge/` (or `SPONGE_DATA_DIR`) is created automatically:

```
~/.sponge/
├── config/                    ← settings
│   ├── sponge.config.json     ← global settings: API keys, default model, channels, historyLimit, etc.
│   └── tool-policy.yaml       ← tool policy (optional)
├── state/                     ← state written by sponge — you will rarely need to edit it
│   ├── projects.json          ← project registry + chat room bindings
│   ├── profiles.json          ← model cooldown/availability state
│   ├── secrets.json           ← names and places of values stored with sponge setup / sponge secret (no values)
│   ├── secret-values.json     ← the values, when kept in the dedicated file (not encrypted)
│   ├── system-jobs.json       ← last result of global system jobs (such as the state folder cleanup)
│   ├── system-jobs-runs.jsonl ← run history of global system jobs
│   ├── cache/model-cache.json ← cache of the live model list
│   ├── projects/<name>/       ← per-project state
│   │   ├── project.json       ← project settings + permanent approval records
│   │   ├── sessions.json      ← which conversation each seat (session key) is showing
│   │   ├── sessions/*.jsonl   ← per-session conversation transcripts
│   │   ├── conversations.json ← conversation list — statistics, name tags, closing time
│   │   ├── cron.json          ← scheduled tasks
│   │   ├── browser/           ← the project browser's Chrome profile — where the login lives (the agent cannot read it)
│   │   ├── browser-sites.json ← what the browser remembers about each site it read
│   │   ├── browser-visits.jsonl ← the browser's visit history (`/browser history`)
│   │   ├── browser-steps/     ← step log of the screens shown to the model (date folders, deleted after 7 days — the agent cannot read it)
│   │   ├── turn-pictures/     ← photos you sent on Telegram (date folders — deleted by the daily cleanup once they are more than 7 days old, and the agent's file tools cannot read them)
│   │   ├── received-files/    ← files you sent on Telegram (date folders — deleted the same way, and the agent opens them only with `received_file`, in the conversation that received them)
│   │   └── …                  ← other state files — schedule run records, missed notices, system job records, copies taken before an overwrite, broken files moved aside (`*.corrupt-*`), etc.
│   └── archive/<name>-<date>-<time>/ ← where a deleted project is moved as a whole (`home/`, `state/`, `shared/`) — there is no restore command; take it back from here by hand if you need it
├── logs/
│   ├── gateway.log            ← gateway structured log (rotated every 10MB, 2 backups)
│   ├── gateway-boot.log       ← session-mode startup output
│   ├── cli.log                ← `sponge chat` window structured log (all windows append to one file; `sponge` command warnings go here too)
│   └── daemon.log             ← always-on-mode startup output
├── run/gateway.pid            ← detached gateway PID (used by `sponge gateway stop`)
├── shared/                    ← shared area — where projects exchange material
│   ├── USER.md                ← user profile (read by every project)
│   ├── <name>/                ← material that project has published (created when it first publishes)
│   └── skills/                ← user skills (`~/.sponge/shared/skills/<name>/SKILL.md`)
└── projects/<name>/           ← project folder — PROJECT.md, STRUCTURE.md, todo.md, memory.md, skills/, and work folders. Screenshots the user asked to keep and responses the browser saved pile up in `browser/screenshots/` and `browser/responses/`
```

A new project gets `PROJECT.md` (three headings, `## Identity` · `## Always` · `## Never` — identity, what to always do, what never to do),
`STRUCTURE.md` (a table of which folders this project has and what each holds), and `memory.md` and `todo.md` containing only a title.
The title lines of these files are in English regardless of the language setting; the content below them can be written in whatever language you use. The agent keeps work files not directly under the project folder
but inside the folders listed in `STRUCTURE.md`.

The agent reads and writes the **project folder** (`projects/<name>/`) and the **shared area** (`shared/` — it can read all of it, but write only to its own project's
folder). The agent can neither read nor modify `config/`, `state/`, `logs/`, or `run/` → [10-folder-access.md](10-folder-access.md)

> Agent identity (`agents.list`) is also written in this file → [08-agent-identity.md](08-agent-identity.md)

---

## Settings file (`~/.sponge/config/sponge.config.json`)

The setup wizard creates it, but you can also edit it by hand. Top-level keys:

| Key | Required | Description |
|----|:----:|------|
| `version` | ✅ | Schema version — currently `1` |
| `providers` | ✅ | Per-provider API keys — `{apiKey}` for `anthropic`/`openai`/`google`/`openrouter`/`deepseek`/`groq`/`together`/`fireworks`/`minimax`/`kimi-coding`, `{enabled: true}` for `claudecode`, and `{enabled: true}` for local model servers (`ollama`, `lmstudio`, `vllm` — see "Local model servers" below). `openrouter`, `deepseek`, `groq`, `together`, `fireworks`, `minimax`, and `kimi-coding` list only the recommended models sponge has set, so add any other model with `"models": ["<model id>"]`. **At least one must be present** for setup to count as complete. A provider whose key is [stored](#stored-secrets-sponge-secret) has the section `{}` |
| `defaultModel` | ✅ | Default model ID (the `/model` picker and the setup wizard write here) — the order that decides the default model → [Choosing the model](#choosing-the-model) |
| `models` | — | `fallbacks[]` → [Choosing the model](#choosing-the-model) |
| `modelAliases` | — | `{"<alias>": "provider:model"}` — pins an alias to a specific model or adds a new one → [Choosing the model](#choosing-the-model) |
| `channels` | ✅ | `cli: {enabled: true}` required, `telegram: {enabled, botToken, ownerId?, inlineButtons?}` optional (`botToken` may be omitted when `enabled` is `false` · other keys → [05-telegram.md](05-telegram.md)) |
| `language` | — | Display language — `"ko"` or `"en"`. Chosen in the wizard's first step; if absent, the operating system language is used |
| `historyLimit` | — | Number of user turns kept before each LLM call (default **20**). An upper bound that prevents token accumulation. Only a positive integer is accepted; otherwise a warning is logged and the default is used. A scheduled run sends at most the last 5 runs of its schedule, or fewer when this value is smaller |
| `tools` | — | `web.fetch.*`, `web.search.*` — web tool settings such as the Brave search key ([07-mcp-bash.md](07-mcp-bash.md#web-tools-web_fetch--web_search)) |
| `skills` | — | `disabled` — array of the names of bundled skills that are off. `/skills on\|off` writes here, and a change applies from the next turn without a restart → [06-skills.md](06-skills.md#turning-bundled-skills-on-and-off) |
| `projects` | — | `maintenanceModel` — the model that distillation, the daily summary, and the structure review share (`defaultModel` if unset). The provider is always the default model's; this value changes only the model name |
| `security` | — | `injectionScan.{enabled}` — **enabled** if unset (fail-secure) |
| `cron` | — | User schedule settings → [11-cron.md](11-cron.md#settings-keys) |
| `gateway` | — | `host`, `authToken` — the Gateway bind host and remote connection token (the `SPONGE_HOST` and `SPONGE_GATEWAY_TOKEN` environment variables win — see [Environment variables](#optional) above) |
| `sandbox` | — | `denyRead` — extra read-deny paths for the bash kernel sandbox → [07-mcp-bash.md](07-mcp-bash.md#filesystem-sandbox-macos-and-linux) |

```json
{
  "version": 1,
  "providers": { "anthropic": { "apiKey": "sk-ant-api03-..." } },
  "defaultModel": "claude-sonnet-5",
  "channels": { "cli": { "enabled": true } },
  "historyLimit": 20
}
```

Keys not in the schema are preserved too (`additionalProperties: true`).
Write the default model in `defaultModel` and aliases in `modelAliases`. The path boundary and the bash sandbox cannot be turned off, and outside folders are opened by approval ([10-folder-access.md](10-folder-access.md)).

### Choosing the model

The **default model** used for each request is `defaultModel` — saved there when you pick with `/model` or finish the setup wizard. When `defaultModel` is missing or not in the model list, the first model in the model list is used (the list is grouped by provider, and within a provider sorted roughly cheapest first). However, if the model list has never been fetched from the provider of `defaultModel` (no network, a timeout, etc.), the saved model is used as is even when it is not in the list — if no such model exists, the model call fails. The first `models.fallbacks` entry does not become the default model (fallbacks only set the order to switch to when a call fails).

`models.fallbacks[]` takes strings (`"provider:model"`, a model ID, or an alias name) or `{provider, model}` objects. If the shape is wrong, the Gateway log gets a `model-selection.invalid` warning (with the offending field path) and the whole `models` section is ignored.

When a model call fails, the next candidate is tried. The candidates put the model in use for this run first (a model picked with `/model` stays first even during a cooldown; the default model moves back when it is in cooldown), then `models.fallbacks` in the order written, then the rest of the model list in list order, **up to 3**. The attempt order can change with cooldowns (models in cooldown move back → [09-troubleshooting.md](09-troubleshooting.md)). A `models.fallbacks` entry that is not in the model list (a model of a provider with no API key, or a typo) is left out of the candidates, and the Gateway logs a `model-selection.fallback-unavailable` warning (listing the entries left out) once at startup.

**Aliases** — `opus`, `sonnet`, and `haiku` are built-in aliases, so you can put just the name in `models.fallbacks`. Each points to the newest model of its family in the last live model list fetched (or to the default built into sponge when no list has been fetched), is fixed when the Gateway starts, and does not change until it restarts. To pin an alias to a specific version or add a new one, write it in `modelAliases`:

```json
{
  "modelAliases": {
    "sonnet": "anthropic:claude-sonnet-5-6",
    "fast": "claude-haiku-5-5"
  },
  "models": { "fallbacks": ["fast"] }
}
```

When the same alias appears in several places, `modelAliases` in the settings file wins, then the live list, then the built-in default.

### Local model servers (Ollama, LM Studio, vLLM)

You can use a model server running on your machine (or your network) without an API key. Start the server first, then enable it in the settings file.

```json
{
  "providers": {
    "ollama": { "enabled": true }
  }
}
```

| Server | provider id | Default address |
|--------|-------------|-----------------|
| Ollama | `ollama` | `http://127.0.0.1:11434/v1` |
| LM Studio | `lmstudio` | `http://127.0.0.1:1234/v1` |
| vLLM | `vllm` | `http://127.0.0.1:8000/v1` |

- **`baseUrl`** — set this if the server is at another address or port. It must start with `http://` or `https://`; otherwise it is ignored and a warning is logged at startup. Example: `{ "enabled": true, "baseUrl": "http://192.168.0.20:11434/v1" }`
- **`contextWindow`** — the model's context window in tokens (an integer). It decides when conversation compaction kicks in, and defaults to **8192** if omitted. It is not detected from the server.
- **Model list** — fetched from the server's `/v1/models` and shown in `/model`. If the server is off, the Gateway still starts and the list is simply empty. After starting the server or pulling a new model, just reopen the `/model` picker — the local server list is fetched again (no Gateway restart needed). Remote provider lists are also fetched again when you open the picker — a list fetched less than 5 minutes ago is shown as is, and a provider whose list does not arrive in full within 5 seconds keeps its previous list. When there is no previous list (a first install, `sponge setup`), the default list built into sponge is shown, so a newly released model can be missing. Even if you never open the picker, they are refreshed once a day in the background. When you switch a provider on or off, the list is fetched again at the next Gateway start instead of waiting for that day. Add a model that is not listed with `"models": ["<model id>"]`.
- **Ollama `num_ctx`** — Ollama cannot set the context length per request, so the model's own default (`num_ctx`) applies. For long conversations, build the model with `PARAMETER num_ctx <tokens>` in its Modelfile and put the same value in `contextWindow`.
- Servers that require an API key are not supported, and sponge never sends your environment's `OPENAI_API_KEY` to a local server.
- You can also pick them under the "Local servers" group in the provider step of `sponge setup`, but the wizard only uses the default address — edit the settings file for any other address.
