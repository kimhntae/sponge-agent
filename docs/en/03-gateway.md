# Gateway mode (WebSocket server)

A server that external clients (the CLI REPL, the Telegram bot, automation scripts, and so on) connect to over WebSocket to reach the agent.

## Running

In normal use, `sponge chat` starts the Gateway automatically.

To start only the Gateway on its own during development:

```bash
# Development mode
pnpm gateway

# Production (after pnpm build)
node dist/entrypoints/gateway/index.js
```

The default port is `3000`. To change it:

```bash
PORT=8080 sponge chat
# Or, when running standalone during development
PORT=8080 pnpm gateway
```

`sponge chat` always connects to `ws://localhost:<PORT>` on the same machine, whatever the settings. If you changed `PORT`, give the shell that runs `sponge chat` the same value.

### Run modes — session mode and always-on mode

There are two ways the Gateway can run, and there is no config key for it. **If an OS service is registered for this data folder and port it is always-on mode; otherwise it is session mode.** There is one service per account, so a service registered for a different data folder (`SPONGE_DATA_DIR`) or port (`PORT`) is ignored and the Gateway starts in session mode. If a service for another data folder is registered, `sponge gateway status` shows one line with that folder, the definition file and the `sponge gateway install --force` command.

| | Session mode (default) | Always-on mode |
|---|---|---|
| Registration | Not needed | `sponge gateway install` |
| Started by | `sponge chat` / `sponge gateway start` start it as an independent process | The OS service (starts automatically at login) |
| Shuts down when | It exits on its own once no CLI is connected and there is nothing left to do — it stays up while there are user schedules, a Telegram channel, running tasks, or a system job in progress | Only when the user stops it (`sponge gateway stop`, `uninstall`) |

A Gateway started by `sponge chat` is a **detached, independent process**, so it stays alive after you close the CLI (this is by design, so that several `sponge chat` instances can share one Gateway).

A session-mode Gateway stays up without any CLI connection for five reasons: always-on mode, a Telegram channel, N user schedules, N running tasks, N system jobs in progress (work sponge does on its own, such as distillation and structure review). The weekly distillation and structure review are not a reason just by being registered. At the moment the last reason goes away (a task ends, a schedule is deleted or completes, a system job finishes) and no CLI is connected, the Gateway shuts down. A Gateway that no CLI ever attached to (started with `sponge gateway start` and left alone, or whose launching CLI died before attaching) gets the same check once, 60 seconds after startup. A status query (`status`) alone does not count as attached. If a reason to stay exists it stays up; otherwise it shuts down then.

On a terminal with 256 colors or more and at least 72 columns, `sponge gateway status` draws the sponge character with the name, the state, why it stays up and how to stop (or start) it beside it (a line too wide for that goes below) — its usual face while the Gateway runs, and while it is off a sleeping face in session mode or a switched-off face in always-on mode. When it is not clear whether the Gateway is up (no answer, another build, another program on the port), and on any other terminal (pipes and `NO_COLOR` included), only the text is printed.

To keep it running at all times, switch to always-on mode with `sponge gateway install`.
When you create your first schedule in session mode, you get this notice: "`This schedule runs only while the Gateway is up. After a restart of the computer it stays stopped until you open sponge chat again — to keep it running, use sponge gateway install.`"

Every minute the Gateway checks whether a system job — the daily summary at 00:05, the weekly maintenance (the Monday 04:00 distillation and structure review), and the state folder cleanup at 04:30 daily — was missed, and if so runs it once — right after startup and after waking from sleep take the same path. They run regardless of `cron.enabled: false` (which turns off user schedules — [Scheduled runs](11-cron.md#settings-keys)), and a job that uses the model waits while a conversation is going on in that project. The last success of a per-project job is kept in `~/.sponge/state/projects/<name>/system-jobs.json`, and the run history (LLM calls, tokens) in `system-jobs-runs.jsonl` in the same folder (a global job such as the state folder cleanup uses the files of the same name directly under `~/.sponge/state/`). `sponge gateway status` shows the current state, one line per job:

```
  System job distill: 3 projects · last success 10-20 04:01 · next 10-27 04:00 · running · failing: daily (3 in a row)
```

The number of projects, the most recent success, the earliest next run, whether it is running now, and the projects failing in a row (only when there are any).
### Choosing the run mode in setup

`sponge setup` asks for the run mode after channel setup. The preselected value is chosen like this: if a service is already registered, always-on mode; otherwise always-on mode if you enabled Telegram, and session mode in every other case.

If a configuration already exists, `sponge setup` starts from it — providers, default model, tools, bundled skills, and Telegram appear already selected, and API keys, bot tokens, and search keys are shown without revealing the value, as `set — press Enter to keep it`. Enter keeps the value; typing a new value replaces it. If you did not change the Telegram token and the owner is already saved, the owner confirmation step is skipped. Settings the wizard does not handle (the Telegram `inlineButtons`, providers turned off with `enabled: false`, and other tool and channel settings) are not erased when you run it again. [Stored keys](01-installation.md#stored-secrets-sponge-secret) appear the same way, and keys still in the settings file are [moved](01-installation.md#when-sponge-setup-moves-the-keys) to the secret store when you save.

| You choose | Current state | What setup does |
|---|---|---|
| Always-on mode | No service | Stops a running Gateway if there is one, registers the service, and checks that the Gateway responds |
| Always-on mode | Service registered · Gateway off | Registers the service again and checks for a response |
| Always-on mode | Service registered · Gateway running | Asks **Restart / Leave as is** |
| Session mode | Service registered | Unregisters the service — the service Gateway stops, and schedules and Telegram stop with it |
| Session mode | No service · Gateway off | Does nothing. `sponge chat` will start the Gateway |
| Session mode | No service · Gateway running | Asks **Restart / Leave as is** |

- The Telegram owner confirmation step uses the same bot token, so if a Gateway is running, setup stops it for the duration of the confirmation and starts it again when you leave the step (confirmed, back, or cancelled). In a setup that has gone through this step, this question is not asked and the Gateway is restarted.
- Choosing **Restart** applies the new settings immediately (running tasks are interrupted). In always-on mode the service definition is also rewritten. Choosing **Leave as is** keeps the Gateway running with the old settings; apply them later with `sponge gateway restart`.
- In environments where a service cannot be registered (not macOS or Linux, or no access to a systemd user session), always-on mode is greyed out and cannot be selected.
- Nothing changes until you press Enter on the confirmation screen. After you press Enter, Ctrl+C is not accepted until saving and applying finish (if the save is refused, it is accepted again). The progress screen says "up to about a minute", because when it waits for the session Gateway it just launched to answer, it can take up to 60 seconds, as described under "`answering`" below.

When it finishes, the result screen shows the **actual state after applying**.

```
✓ Settings saved
  Run mode   always-on mode (OS service)
  Gateway    running (pid 4821) · answering
  To stop    sponge gateway stop   (unregister: sponge gateway uninstall)
  Log        ~/.sponge/logs/gateway.log
  Boot log   ~/.sponge/logs/daemon.log
```

"`answering`" means the Gateway answered a status query within 15 seconds (up to 60 seconds while the session Gateway it just launched is still alive). If applying fails, you get `✗ Could not apply the run mode — <cause>` with the command to retry, and `sponge setup` exits with code 1. **The settings are still saved** in that case — you do not need to rerun the wizard, just run the command it shows.

If there is something to report about starting the Gateway, it is added below the result screen: a line saying the config file is corrupt, and a line saying the boot log could not be written for a session-mode start. If applying session mode fails because there is no answer, the last few lines of the boot log and its path appear below the `<cause>`; if the boot log could not be written, that reason appears instead.

### What `sponge chat` tells you

One line at startup:

- `[sponge] Connected to the Gateway (session mode|always-on mode)` — attached to a Gateway that was already running
- `[sponge] Started the Gateway (session mode)` — started a new one
- `[sponge] Started the Gateway service (always-on mode)` — in always-on mode the Gateway was off, so the service was started and then attached

One line at exit: if the Gateway shut down with it, `[sponge] The Gateway has stopped.`; if no reason to stay remains but a CLI in another window may still be attached, `[sponge] The Gateway has no reason left to stay up — it stops soon unless another CLI is attached.`; if reasons remain, it shows the pid, the **remaining reasons** (Telegram channel · N schedules · N running tasks · N system jobs in progress), and a note about `sponge gateway stop`.

### Where notices arrive

Notices the Gateway sends outside a conversation — scheduled results, security alerts, structure cleanup proposals, and repeated system job failures — go to **the CLI windows that have that project open**. Anything that arrives while no window is open is kept and shown the next time you open `sponge chat` on that project. Results of schedules created in Telegram go to Telegram (to the CLI inbox if that chat has since moved to another project). How many are kept and how they are shown → [02-cli-repl.md](02-cli-repl.md#-missed-results)

### How it decides whether a Gateway is running

`sponge chat`, `sponge gateway start|restart|status|stop`, and `sponge project new` all use the same criteria. An open port alone does not make something a Gateway. The Gateway for this data directory counts as running only when **the process in the pid file is alive, it answers a status query (`status`), and the pid it reports equals the pid in the pid file**.

| State | Meaning | `sponge chat` / `gateway start` |
|---|---|---|
| Running | All three conditions above hold | Attaches / "already running" |
| Off | No pid file, no response, no open port | Starts it according to the run mode |
| Starting or hung | The pid file's process exists but does not respond | Neither kills it nor starts a new one; waits up to 15 seconds. If it never answers, it suggests `sponge gateway restart` and fails |
| Different Gateway | The Gateway answering on this port does not belong to this data directory | **Refuses** with exit code 1 |
| Different program | No response, but the port is open | Does not start; exit code 1 |
| Different version | It answers, but its protocol does not match this CLI's, its build differs, or the CLI cannot interpret the reply | **Does not attach.** If nothing is in progress (no running tasks, no other connections, and the pid file's process is alive) it restarts the Gateway once with the current version; otherwise it only explains and exits with code 1 |

If a different Gateway answers on the same port, you see this. Attaching would put you in a conversation with a different project and session, so it does not attach:

```
[sponge] Another Gateway (pid 4821) is answering on port 3000 — it is not this data directory's Gateway.
  Stop that Gateway (kill 4821) or use another port (PORT=<number>).
```

When another program is using the port, you get "`[sponge] Port 3000 is in use by a program that is not a Gateway.`" along with a hint to check with `lsof -i :3000`. In these two cases `sponge gateway status` reports "`not running`" and a `⚠` line, and the exit code is 0. When the pid file cannot be read (`EPERM`/`EACCES`), as inside the shell of a sponge conversation, it reports "`cannot tell`" with the path and error code instead of saying "not running", and the exit code is 1. `sponge gateway start`, `stop`, `restart`, `install`, `sponge setup`, `sponge chat`, and `sponge project new` give the same notice when the pid file cannot be read, and exit with code 1 without starting or stopping anything. If an existing config file cannot be read either, `sponge setup` shows the config file notice before it gets to the pid file. `sponge project new` uses the same criteria: if a Gateway is running it creates the project through that Gateway, and if none is running it first starts one, as `sponge chat` does, and then creates it. A project is always created by the Gateway, so in a refused state like the above, or when the Gateway cannot be started, nothing is created: it prints a notice and exits with code 1. In session mode, a Gateway started this way goes down on its own when no client attaches. When there is no pid file and sponge tries to start a Gateway but cannot write the boot log (`EPERM`) because the shell is sealed, it says "The Gateway cannot be started from this shell — run this from a terminal outside the conversation" instead of pointing at a log. If the first-project flow is refused with this notice, `sponge chat` does not follow, so the notice appears once, and the exit code is 1.

A Gateway of a different version is handled like this. `sponge chat`, `gateway start`, and `project new` share the same decision:

- **Idle** — if no task is running and no other connection is attached, it shows "`[sponge] The Gateway of a different version (pid N) has nothing in progress — restarting it at the current version.`", restarts once the same way as `sponge gateway restart`, and carries on. If the version still differs after the restart (for example, the service definition points at a different install), it explains and stops — update it with `sponge gateway install`.
- **Busy or undecidable** — if a task is running or another connection is attached, if what is in progress cannot be known, or if it cannot be confirmed that this is the Gateway of this data directory, it leaves the Gateway alone and explains why. After the work finishes, align it with `sponge gateway restart`.
- `sponge gateway status` only shows the same decision; its exit code is 0.
- Whether the version is the same is judged by the protocol number and the build identity (`build` in [`status`](gateway-rpc.md#status)). In a source checkout, it is a different version when you received a commit that changed the files that run (code, runtime resources, guide documents, dependency declarations) — for example, a bug fix you received with `git pull` — or edited those files without committing; commits that only change other files leave the version the same. In a release, the package version is the identity. If the CLI or the Gateway cannot read its own identity, only the protocol number decides, so apply a code change yourself with `sponge gateway restart` in that case (for example, when an always-on Gateway cannot read git for a checkout that points into a protected folder). The failed read is recorded as a `build.identity_unreadable` warning — in `~/.sponge/logs/cli.log` for the CLI and `~/.sponge/logs/gateway.log` for the Gateway. When the Gateway could not read its own identity, `sponge gateway status` also says so in one line, with the likely cause (the service cannot read the `.git` inside a protected folder).

### When the Gateway cannot start

A Gateway that cannot get its port writes the cause to `gateway.log` and exits by itself with code 1. It does not touch the pid file of a Gateway that is already running. In always-on mode the OS service retries at intervals, so it recovers on its own once the port is free.

Output from a session-mode start (including configuration errors that occur before the logger exists) is recorded in `~/.sponge/logs/gateway-boot.log`. The file is rewritten at every start and has permissions 0600 (readable and writable only by you). If startup fails, the command waits up to 60 seconds while the child process it just launched is still alive (a busy machine can take more than 15 seconds to start), returns as soon as the child ends, and shows the last few lines of the boot log (at most 5 lines, 300 characters per line) and both log paths:

```
[sponge] The Gateway failed to start. Check the log: ~/.sponge/logs/gateway.log
  Boot log: ~/.sponge/logs/gateway-boot.log
```

If it still does not answer after the wait and this start left nothing in either log, the command does not point at the empty logs. It says the start appears slow because the machine is busy and shows the load at that moment (load average over 1, 5 and 15 minutes, and the CPU count). Run it again a little later.

The boot log contents are shown as-is, without masking. Even if the boot log cannot be opened (the directory is blocked or there is a permissions problem), the Gateway still starts and only a single line saying it could not be written is shown (`sponge setup` does the same when it restarts a session-mode Gateway).

### Management commands

```bash
sponge gateway status     # whether it is running, pid, run mode, remaining reasons, log paths
sponge gateway start      # start if off (in always-on mode, starts the service)
sponge gateway stop       # stop
sponge gateway restart    # stop, then start again
sponge gateway install    # stop a running Gateway first, then register and start the OS service (switch to always-on mode)
sponge gateway uninstall  # stop and remove the service registration (back to session mode)
```

If the Gateway's count of failed writes to its own log file is above 0 (the disk is full or permissions block writes, so the log stopped), `status` shows one warning line, "Log file writes failed N time(s)", with the log path. A failed log write does not stop a run and cannot itself be logged, so this line is the only sign. Failed writes to other stores (transcripts, session files, model profile state, the last-run record of schedules, system job state, the missed-notice inbox) and a broken or unreadable conversation list, rollback candidates or structure review record also show as one warning line each in `status` (and in the `sponge chat` connect notice and `sponge doctor`); which file it was is in `gateway.log`. The first time a write fails, the owner is also told once.

If a channel's inbound polling (Telegram, for example) is `restarting` or `failed`, the `status` output and the `sponge chat` connect notice each show one warning line per channel with the channel name and the log path. Both read the same value `health` reports.

In always-on mode, if the installed service definition file differs from what this version's `sponge gateway install` would write, `status` shows one warning line telling you to run `sponge gateway install` again, with the definition file path. It appears even when the Gateway is not running. Values that depend on the environment you installed from — the node path, PATH, the data folder — are not compared.

`stop` reads the `gateway.pid` file, sends SIGTERM, and **returns only after confirming the process has actually ended** (up to 7 seconds). That is why `sponge gateway stop && sponge gateway start`, or `sponge chat` right after `stop`, is not refused. If the process is already dead, or its PID has been reused by another program and is not a Gateway, no signal is sent; it just cleans up the stale pid file and tells you — you do not need to hunt for the PID and `kill -9` it, and an unrelated program will not be shut down. When you `stop` in always-on mode, it tells you "`Always-on mode — it starts again at the next login.`" An unknown subcommand exits with code 1.

### Running continuously (OS service)

To keep the Gateway (Telegram polling and cron) alive across reboots and crashes, register it as an OS service (= always-on mode). Run this **in your own terminal** (doing it through the agent's bash requires approval to write to `LaunchAgents`).

```bash
sponge gateway install     # register and start right away
sponge gateway status      # registration and run state, pid
sponge gateway uninstall   # stop and remove
```

| OS | Method | Starts |
|----|------|-----------|
| macOS | launchd LaunchAgent (`~/Library/LaunchAgents/com.sponge.gateway.plist`) | **At login** (does not start before login) |
| Linux | systemd user unit (`~/.config/systemd/user/sponge-gateway.service`) | At login — starting at boot needs `loginctl enable-linger $USER` once |
| Windows | Not supported | — |

> Linux service registration (systemd) has not been verified in this version — [Installation and Environment Setup](01-installation.md#requirements)

- **Restart conditions**: the OS revives the Gateway only after an abnormal exit (a crash or `kill -9`). `sponge gateway stop` is an intentional exit, so it is not revived — to bring the service back, use `sponge gateway start` (or wait for the next login).
- **`restart` right after a start on macOS**: launchd only respawns the service at 60-second intervals. If you run `sponge gateway restart` within 60 seconds of the previous start, sponge prints one notice, waits out that interval, and finishes normally (exit code 0) once the Gateway responds. A `sponge gateway stop` during that wait takes down the not-yet-started service so it does not come back.
- **Config errors are not revived**: if the Gateway refuses to start because the config file is corrupt or `tool-policy.yaml` is invalid, it exits with code 78. Starting it again fails the same way until the file is fixed, so Linux (systemd) does not restart it, and macOS (launchd), which cannot stop on an exit code, retries only once a minute (a Gateway that crashes after running for a while is revived at once). After fixing the file, bring it up right away with `sponge gateway restart`.
- **No idle shutdown**: a Gateway started by the service never exits on its own, regardless of CLI connections or schedules. This is because the service definition contains a marker (`SPONGE_GATEWAY_SERVICE=1`).
- **Install order**: `install` first stops a Gateway that is already running, then registers. If the stop cannot be confirmed, it does not register.
- **Another data folder's registration is left alone**: there is one service per account. If the registered service is a Gateway for another data folder (`SPONGE_DATA_DIR`), `install` and `uninstall` change nothing — they name that service's data folder, port and definition file and exit with code 1 (nothing is stopped). To change it anyway, add `--force` (`sponge gateway install --force`). Choosing always-on mode in `sponge setup` stops with the same notice. Reinstalling from the same data folder with only `PORT` changed overwrites the registration.
- **Response check**: after registering, it waits and checks that the Gateway actually responds. If there is no response it ends with exit code 1 and tells you the `daemon.log` path and how to undo the registration (`sponge gateway uninstall`) (the service registration itself stays in place). The same applies when you choose always-on mode in `sponge setup`.
- **macOS protected folders**: if sponge lives under `~/Documents`, `~/Desktop`, or `~/Downloads`, the node started by the service can hang on an invisible permission prompt and stop responding. If the response check above fails and the install location is under one of those, this is listed as a likely cause — move sponge outside the protected folders (for example `~/sponge`) and install again, or add node under System Settings → Privacy & Security → Full Disk Access.
- **Environment variables**: only `SPONGE_DATA_DIR`, `PORT`, and `PATH` are copied from your shell at install time into the service definition. A relative `SPONGE_DATA_DIR` is written as an absolute path, resolved against the folder you ran the command in. **API keys in your shell are not passed on** — values stored with [`sponge secret`](01-installation.md#stored-secrets-sponge-secret) or the keys in `~/.sponge/config/sponge.config.json` saved by `sponge setup` are used (a key you only exported in your shell is invisible to the service).
- **Logs**: boot failures go to `~/.sponge/logs/daemon.log`; normal structured logs go to the existing `gateway.log`.
- **Updating**: if the node path (nvm and so on), the install location, or `PORT` changes, run `sponge gateway install` again (idempotent — it overwrites and restarts). Do the same when `sponge gateway status` says the definition differs after you update sponge: until you register again, the service starts from the old definition and misses the protections the new version adds to how the service starts. If the service does not come up, look at `daemon.log` first.
- `sponge chat` attaches directly if this data directory's Gateway responds, and in always-on mode, if it is off, starts the service and then attaches. It does not restart the service unnecessarily.

---

## Security — when exposing it externally

With the default (binding to `127.0.0.1`, loopback), **only processes on the same machine** can connect, so no authentication is needed.
This is how the CLI connects.

Even when the Gateway is exposed, `sponge chat` is **same-machine only** — it always connects to `ws://localhost:<PORT>`. Web pages in a browser cannot attach, whatever the binding — so that a web page in another tab cannot attach to the Gateway, every connection that sends an `Origin` header (a browser) is refused. To use it remotely you have to build your own client that sends the token below ([Building your own client](#building-your-own-client)).

To make the Gateway reachable from other machines (for example, binding to `0.0.0.0` or deploying on a remote server), you must set the bind host (`SPONGE_HOST` or
`gateway.host`) together with an **auth token**:

```bash
export SPONGE_HOST=0.0.0.0
export SPONGE_GATEWAY_TOKEN=<a long random string>
# Or in sponge.config.json: { "gateway": { "host": "0.0.0.0", "authToken": "..." } }
```

- **Loopback connections** are always trusted, whether or not a token is set.
- **Remote (non-loopback) connections** are authenticated only if the `authToken` in the `connect` handshake matches the configured token. If no token is set or it does not match, every method except `system.ping` is rejected with `connection not authenticated` — so opening it without a token does not make it usable remotely, and anyone who knows the token can read and write conversation sessions and settings (including API keys). Make the token long and random, and keep it from leaking. An unauthenticated remote connection stays open for `system.ping` only: it receives no events the Gateway pushes (such as scheduled-job activity) and does not keep the Gateway resident.
- The decision is based on the **socket's remote address**. If you put the Gateway behind a reverse proxy running on the same machine, every connection looks like loopback and is trusted without authentication, so when using a proxy you must block access on the proxy side.

You can run a security check that includes these settings with `sponge security audit`.

---

## Building your own client

The CLI REPL and the Telegram bot already connect to the Gateway using this protocol, so for ordinary use
you do not need anything below. Refer to it only when writing automation scripts or building a custom client.

→ Full RPC protocol (handshake, per-method payloads, error codes): [gateway-rpc.md](gateway-rpc.md)
