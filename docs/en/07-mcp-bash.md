# Tools — Bash · Files · Web · Skills · MCP

How to let the agent use external tools (file system, APIs, terminal commands, web search, and more).

> **Architecture note:** The CLI is a pure WS client. All tools are attached to the agent **on the Gateway (server) side**.
> After changing settings, restart the Gateway for them to take effect (`sponge gateway restart`).

## Tools at a glance

| Tool | Group | Registration condition |
|------|------|----------|
| `bash` | Bash | When OS kernel isolation can be applied (see [Filesystem sandbox](#filesystem-sandbox-macos-and-linux) below) |
| `web_fetch` · `web_search` | Web | On by default (turn off by setting `tools.web.fetch.enabled` / `tools.web.search.enabled` to `false`). `web_search` only when a search backend is available (see Web tools below) |
| `glob` · `grep` · `read_file` | File read | Always |
| `write_file` · `edit_file` | File write | Always |
| `delete_file` | File delete | Always |
| `move_file` | File move and rename | Always |
| `skill_view` | Skills | When `skillLoader` is injected |
| `skill_status` | Skills | When the project skill folder and its approval record can be read |
| `skill_create` · `skill_update` | Skills | Owner conversations (excluding scheduled runs) |

The table above is a representative list showing how the tool set is composed. The tools below are also exposed to the agent — details for each are in the linked documents.

| Tool | What it does |
|------|---------|
| `tool_output` | Reads the full original of a tool input or result that was cut, by the reference written on the cut line — one cut in the previous turns' history (a long result keeps its start and its end and loses the middle; tool lines of older turns go out as a trace of the name, input, result length and reference, and that result is read with this tool too), or a result over 8,000 characters from a tool called in this turn (for a tool without a size argument such as `maxChars` or `limit` the model gets 8,000 characters, the first 60% and the last 40%, and reads the omitted middle with `offset`; tools with one, like `web_fetch` and `read_file`, are not cut at 8,000). This conversation only |
| `picture_view` | Lists the photos the user sent earlier in this conversation, or opens one of them again (a photo is deleted by a cleanup some time after it is 7 days old, and then no longer opens) — only where the owner is typing (the 1:1 Telegram conversation and the CLI) ([05-telegram.md](05-telegram.md#showing-photos)) |
| `received_file` | Lists the files the user sent in this conversation, reads one (text, PNG, JPEG, PDF — the same way as `read_file`), or copies it to a given path (under the same rules and approval as writing a file; an existing file is never overwritten). A file is deleted by a cleanup some time after it is 7 days old — only where the owner is typing (the 1:1 Telegram conversation and the CLI) ([05-telegram.md](05-telegram.md#sending-files)) |
| `cron_create` · `cron_list` · `cron_update` · `cron_delete` | Create, list, edit, and delete schedules that send a message to itself later (once or on a cron cycle) — only in the owner's 1:1 conversation |
| `project_list` · `project_create` · `project_delete` | Lists, creates, and deletes projects — creating and deleting run only after you approve in the confirmation window, and the current conversation does not move to a new project (Telegram topic mode opens a new topic) — only in owner 1:1 conversations |
| `project_distill` | Distills the project's not-yet-organized daily logs into `memory.md` — only in owner conversations |
| `system_jobs_history` | Shows when and how often this project's background jobs (distillation, structure review, etc.) ran recently and how many tokens they used — only in the owner's 1:1 conversation |
| `user_profile_update` | Edits one line of the user profile (`USER.md`) — only in the owner's 1:1 conversation, and some items take effect only after user approval |
| `browser_open` · `browser_read` · `browser_click` · `browser_type` · `browser_scroll` · `browser_screenshot` · `browser_responses` · `browser_close` | Open a site in the project's Chrome anonymous window (or the logged-in window you logged in to yourself), read and click — approved per site, only in conversations the owner types in directly and in scheduled runs (see [Browser tools](#browser-tools-browser_open-and-7-more) below) |
| `telegram_react` · `telegram_edit_message` · `telegram_delete_message` | In a Telegram conversation: emoji reaction, edit this turn's reply, delete this turn's reply |
| `send_file` | Sends a file in the project folder, or the latest screen taken by the project browser, to the owner's conversation (Telegram gets the file, the terminal only gets the path, a scheduled run carries it with its result) — only in owner conversations and scheduled runs ([05-telegram.md](05-telegram.md#receiving-files-and-screenshots)) |

If the conditions are not met, the tool is **not exposed at all** — it is not registered-then-denied; it is simply absent from the list.

---

## Bash Tool

Lets the agent run shell commands directly.

### Features

- Each session keeps one login shell (`bash -l`) alive, so `cd`, `export`, and shell functions carry over to the next command
- The default time limit for one command is 30 seconds (the agent can raise it when calling; there is no settings key). When it is exceeded, the command is cut off and the shell ends
- After the shell ends (a stop, the time limit, `exit` and the like), or is closed after 10 minutes without use or because more than 32 shells were open at once (a shell with a command still running is never closed for these two reasons), or when approving or revoking a folder changed the access boundary or [turning off a bundled skill](06-skills.md#turning-bundled-skills-on-and-off) took its environment variables out, the next command runs in a new shell with `cd` and `export` reset, and its result starts with a `[shell restarted — …]` line
- ANSI escape codes are stripped automatically
- Execution permission can be controlled with the Permission Gate
- When you stop a run (ESC or `/abort` in the CLI, `/stop` in Telegram) or the time limit passes, the remaining steps of the command do not run, and the result comes only after every process the shell started was confirmed ended. If that could not be confirmed, the result says `may still be running`
- **Background processes started in the shell with `&` or `nohup` live only as long as that shell.** A development server left running by an earlier command also ends when a later command is stopped or times out, and when the shell closes (10 minutes without use, approving or revoking a folder changed the access boundary, turning off a bundled skill took its environment variables out, end of the session, Gateway shutdown) or ends by itself (`exit` and the like). A command you allowed **once** runs in a separate shell, so the background processes it started end when the command ends. Start a server that must keep running from your own terminal
- These may not end with the shell: daemons that detach themselves, processes running as another user (such as with `sudo`), and commands that were running when the Gateway died suddenly (force-killed or crashed)
- The keys and tokens sponge uses (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `MINIMAX_API_KEY`, `KIMI_API_KEY`, the web tool keys, `SPONGE_GATEWAY_TOKEN`, `TELEGRAM_BOT_TOKEN`) are removed from the shell's environment, so the agent cannot read them from the shell. Keys an enabled skill requires with `requires.env` stay, and `PATH`, `HOME`, and other tools' credentials (such as `GH_TOKEN`) pass through unchanged. Do not keep API keys in your shell profile — store them with `sponge secret` or put them in the settings file (`sponge setup`). The `claude` CLI of the Claude Code provider does not receive these keys either
- The `claude` CLI of the Claude Code provider gets only the absolute entries of `PATH`, in their order. Relative and empty entries are left out, and the Gateway logs them once when it starts. If a program `claude` runs was found through a relative entry, put the full path in `PATH` instead. The agent shell's `PATH` is unchanged

### Permission rules

There is **one** permission rule for bash commands.

| Target | Behavior |
|------|------|
| Commands **inside** the project folder | Run without asking (both reads and writes). A `/dev/null` redirect is not treated as going outside. **Relative paths** such as `cd ..` and `../x` cannot be resolved from the command string alone (an earlier `cd` or a previous call may have moved the working folder), so they are not used for the approval-prompt decision; the kernel sandbox (macOS and Linux), which blocks by actual path, decides instead. Dangerous commands such as `sudo`, `chmod 777`, `dd if=`, `mkfs`, `shutdown`/`reboot`, `curl … \| sh`, and `rm -f`/`rm -r` are denied without asking even inside the folder |
| Paths **outside** the project folder | The **same approval prompt** as the file tools appears (once · this session · permanent, for a folder also the whole folder for this session · permanently, deny). **Allow once** runs just that command in a separate shell, so earlier `cd` and `export` do not carry over — [10-folder-access.md](10-folder-access.md) |
| Sealed zones and credentials | Denied without asking (see below) |

> **To block write commands**, list the tool names to block under `rules` in the global [Tool policy file](#tool-policy-file-tool-policyyaml) — for example `- effect: deny` with `tools: ["bash", "write_file", "edit_file", "delete_file", "move_file"]`. Blocked tools are refused in every project and also left out of the tool list. Use the tool names exactly as in [Tools at a glance](#tools-at-a-glance) above. To write to outside folders without asking, **permanently approve** that folder (`/grants`) — [10-folder-access.md](10-folder-access.md). Commands inside the project folder do not ask each time, and no setting changes that.

**Where "the project folder" is**: it is exactly one place, `~/.sponge/projects/<project>/`. It is **the same wherever you start `sponge chat`**,
and the shell always starts in that folder. The CLI shows this location in the `Work folder: …` line of the startup banner (it announces it again in one line when you switch projects).

**Paths that approval cannot open**: sponge internal data (other projects, conversation history, and settings under `~/.sponge`) and credentials
(`~/.ssh`, `~/.aws`, etc.) are denied under any setting. If such a path appears in a command, it is denied immediately without asking for confirmation,
and even if the path is disguised, the kernel sandbox blocks it. The exception is the shared zone (`~/.sponge/shared/`) — all of it is readable (including user skills in `shared/skills/`),
and writes are allowed only to your own project's shared folder (`shared/<project>/`) → [10-folder-access.md](10-folder-access.md).

A command that touches a path outside the project shows a confirmation dialog in the CLI (buttons in the owner's Telegram conversation). The message the model receives on denial also includes the reason (a fixed English sentence saying the user denied access to the path outside the project). In sessions that cannot show an approval prompt (such as scheduled runs), outside paths are denied.

### Example

```
❯ Show me the files in the current directory

Sure. I'll run ls.
[bash: ls -la]
total 48
drwxr-xr-x  ...
```

### Filesystem sandbox (macOS and Linux)

Separately from the Permission Gate, bash execution itself is isolated at the OS kernel level (`sandbox-exec` on macOS, bubblewrap on Linux) — whatever the command text is (including variable indirection and going through another language's interpreter), the kernel blocks files outside the project directory. Isolation is always on and cannot be turned off by configuration. Kernel isolation works on macOS and Linux (Windows is not implemented yet), and **in an environment where isolation cannot be applied, the bash tool is not exposed at all** — the file tools' path decisions (approval for outside the project, denial of sealed zones) work unchanged regardless of platform.

**Inside the macOS shell, the keychain is out of reach.** The keychain is a credential store, so the shell of every session, the owner's own conversation included, cannot connect to the keychain service (listing items with the `security` command shows nothing). Commands inside the shell that rely on credentials stored in the keychain — a `gh` login, git's `credential-osxkeychain`, a script that pulls a password from the keychain — therefore cannot authenticate. Plain https connections (`curl`, `git clone`, `pip`, `npm`, `brew`) still work. Do that kind of authentication in a terminal outside sponge → [Troubleshooting](09-troubleshooting.md#gh-or-git-authentication-fails-inside-the-shell-macos-keychain).

#### What Linux needs

To use bash on Linux, all of the following must be in place. If any is missing, the bash tool is not exposed and the log gets `sandbox.unavailable` (with a reason).

- **bubblewrap** and **slirp4netns** installed: `sudo apt install bubblewrap slirp4netns` (packages of the same names on other distributions)
- An x86_64 or aarch64 CPU
- Unprivileged (non-root) users must be able to create user namespaces. **Ubuntu 23.10 and later** may block this through AppArmor, so installing the packages alone does not start isolation:

  ```bash
  sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0
  # to keep it after a reboot, put the same value in a .conf file under /etc/sysctl.d/
  ```
- `/dev/net/tun` must be openable (slirp4netns uses it to give the shell a network). In a container (Docker etc.) you may need to pass the device with `--device /dev/net/tun`.

Limits of the Linux shell:

- **It cannot reach a local proxy.** The shell runs in its own network, so the host's `127.0.0.1` (loopback) is not visible. A command that uses a proxy or local server at `127.0.0.1:<port>` from the shell fails to connect (the outside internet works as usual). This is intended: it keeps the shell away from the Gateway port.
- **`/bypass` sessions get no bash.** Bypass's allowed range cannot be expressed as kernel rules, so on Linux a bash call is refused with a reason (macOS is unchanged). File tools are not affected.
- **New entries cannot be created directly in the top of the project folder or the top of home.** A shell cannot create new files or folders in a folder that holds protected files — right under the project folder for shells of scheduled runs, and right under home for every session's shell (even with approval). Inside subfolders they can, and the top of the project folder is not affected in the owner session.
- A bash command that writes to an **outside path that does not exist yet** gets no approval prompt for that one path. If the parent folder can be opened, a **folder approval** is asked; otherwise it is refused with a reason → [10-folder-access.md](10-folder-access.md).

Configuration file:

`~/.sponge/config/sponge.config.json`:

```json
{
  "sandbox": {
    "denyRead": ["/additional/path/to/block"]
  }
}
```

| Field | Description |
|------|------|
| `denyRead` | Deny paths to add to the default deny list (`~/.ssh`, `~/.aws`, `~/.claude`, etc.). Despite the name, **writes are sealed as well** — no approval opens them. |

If the `sandbox` section has an unknown key or a wrong value, the other keys are ignored and a `sandbox.config.invalid` warning is logged by the Gateway. Even then, `denyRead` is still applied as long as it is valid itself.

On Linux, if you use the Claude Code models (`cc-*`), also install `socat` — `sudo apt install socat`. Without it, kernel isolation is not applied to those models.

---

## MCP tool integration

Connecting external MCP (Model Context Protocol) servers to add tools is **not currently supported** —
there is no setting for registering MCP servers in `sponge.config.json`.

---

## Web tools (web_fetch / web_search)

The agent can read URLs and search the web.

| Tool | Description |
|------|------|
| `web_fetch` | URL → Markdown conversion. `@mozilla/readability` picks the main content; when it cannot, the whole page is converted. The conversion runs in a process of its own: a page that takes more than a few seconds or too much memory comes back as its text with the tags stripped, and other conversations do not wait for it. 15-minute in-memory cache. Built-in SSRF defense — private, loopback and link-local addresses (cloud metadata included) are blocked, the connection goes only to the address that was checked, and every redirect hop is checked again. When a browser could not open the address either (an expired or wrong-name certificate, a refused connection, a name that does not exist), the agent says why instead of asking you to approve the browser. When the server seems to leave out an intermediate certificate, a browser may still open the page, so the agent tries it there once, with your approval. Also extracts OGP metadata (title, description, image) from HTML pages (the `ogp` field; can be turned off with `tools.web.fetch.ogp.enabled: false`). |
| `web_search` | Query → result list. The default (auto) backend is the **server-side search of the Claude Code provider (`claudecode`)** (`claude-native`) — works without a separate key when that provider is enabled on the Gateway. It is the only server-side search backend. You can also explicitly choose Brave with a key. |

**How to enable:**

```bash
# (Optional) only when you want to explicitly switch to a dedicated search API (Brave)
export BRAVE_API_KEY=BSA-...
```

The key can also live in the backend's section of the config file.
A key entered in the `sponge setup` tools step or with [`sponge secret set search.brave`](01-installation.md#stored-secrets-sponge-secret) is kept in the secret store. When it is in more than one place, the order is stored value → config file → environment variable.

```json
{ "tools": { "web": { "search": { "brave": { "apiKey": "BSA-..." } } } } }
```

When the `claudecode` provider is enabled on the Gateway (whatever model a session uses), `web_search` works through the `claude-native` backend without any environment variable.
If only Anthropic/OpenAI/Gemini API providers are enabled, `web_search` in auto mode falls through to Brave when its key
is set, and if there is none, the tool itself is not exposed (it does not hide behind an empty success response; a
warning is logged at startup). `web_fetch` always works, with no key.

`web_fetch` sends the `User-Agent` of the Chrome browser, because some sites block any other name from the first request.
Set `tools.web.fetch.userAgent` to use another name. The `robots.txt` check at schedule registration sends the same name, and its verdict follows the rules for every robot (`User-agent: *`) whatever the name is.

When a site blocks the request (403, 429 or a CAPTCHA), the agent does not send it again; it opens that page once with the [browser tools](#browser-tools-browser_open-and-7-more) — asking for approval if the site is new.
If it is blocked there too, or a CAPTCHA appears, the agent does not solve it or go around it: it stops and tells you which site blocked it. In a conversation without the browser tools it tells you right away.

**After reading web text, the agent asks before opening an address that is new.** Web text is written by someone else. If it gets the agent to put your details in an address, or to pick the link that fits you, opening the address is enough to send them to that site. So once web text was read in your own conversation, an address that only appeared in web text, or that the agent made, opens only after an approval window that shows the site, the whole address and where it came from (`once`, `this session`, `always`, and `whole domain` when there is one). This covers `web_fetch` and its redirects to another site, shell commands with the address written in them (`curl`, `git clone`, `python3 -c` and so on), and saving a schedule whose instruction names an address — with `/bypass` on as well. A shell command that connects directly by redirecting to `/dev/tcp/<host>/<port>` or `/dev/udp/…` is asked about too, for that host, even if you typed an address of that site yourself. Addresses you typed in the conversation, addresses of search results and addresses in a skill you approved are not asked about. Addresses in a message you forwarded on Telegram are, because someone else wrote it. Telegram conversations from earlier versions do not record whether you typed or forwarded a message, so an address you typed back then is asked about once more too. Addresses read from a file are too, also when a new conversation reads web text you saved earlier. A received file read with `received_file` counts as someone else's words too, so after it the agent asks as it does after web text. If you deny it, nothing is sent to that site and you are not asked again until your next message — type the address yourself to open it. These approvals are separate from the browser tools' site approvals; revoke them with [`/grants`](10-folder-access.md#grants--list-and-revoke-approvals).

**What this does not stop**: values sent later to a site you approved, values in a search query that go to the search company, and values typed into the browser's anonymous window. An address inside a shell command may not always be recognized — commands that connect without an `http` address, such as `nc` or `ssh`, are not asked about. It also does not ask about which search result is opened, or about addresses in pages or files a schedule reads while it runs.

Unknown keys in these sections are ignored. A `provider` value it does not know is logged as a warning and runs as auto. When a setting has the wrong type (e.g.
`maxChars: "lots"`), that tool stays off and logs `web_fetch.config.invalid`/`web_search.config.invalid`.

**Settings keys** — written under `tools.web.fetch` and `tools.web.search` in the settings file.

| Key | Default | Description |
|----|--------|------|
| `tools.web.fetch.enabled` | `true` | `false` turns `web_fetch` off |
| `tools.web.fetch.maxChars` | `50000` | Maximum characters returned when the agent does not set a length |
| `tools.web.fetch.maxCharsCap` | `50000` | Upper limit on the length the agent can ask for (at least 100) |
| `tools.web.fetch.maxResponseBytes` | `2000000` | Size limit of the downloaded response (bytes) — kept between 32000 and 10000000 |
| `tools.web.fetch.timeoutSeconds` | `30` | Request time limit (seconds) |
| `tools.web.fetch.cacheTtlMinutes` | `15` | How long the result for the same URL is reused (minutes) — `0` turns the cache off |
| `tools.web.fetch.maxRedirects` | `3` | Number of redirects followed |
| `tools.web.fetch.readability` | `true` | `false` converts the whole page without picking the main content |
| `tools.web.fetch.userAgent` | The Chrome browser's User-Agent | User-Agent sent with requests |
| `tools.web.fetch.ogp.enabled` | `true` | OGP metadata extraction |
| `tools.web.fetch.contentPolicy.allowedDomains` | (none) | When set, only pages on these domains (subdomains included) are returned; others are blocked with a `blocked: …` error |
| `tools.web.fetch.contentPolicy.maxContentBytes` | `524288` | Only when `contentPolicy` is set — blocks a page whose converted content exceeds this size (bytes) |
| `tools.web.search.enabled` | `true` | `false` turns `web_search` off |
| `tools.web.search.provider` | `auto` | `auto`, `claude-native`, `brave` |
| `tools.web.search.maxResults` | `5` | Number of results when the agent does not set a count (1–10) |
| `tools.web.search.timeoutSeconds` | `30` | Search time limit (seconds) — `claude-native` uses the key below |
| `tools.web.search.cacheTtlMinutes` | `15` | How long the same search result is reused (minutes) — `0` turns the cache off |
| `tools.web.search.brave.apiKey` | (none) | Brave key — wins over `BRAVE_API_KEY`; a stored value (`search.brave`) wins over it |
| `tools.web.search.claudeNative.model` | `haiku` | Model used for `claude-native` search |
| `tools.web.search.claudeNative.timeoutSeconds` | `60` | `claude-native` search time limit (seconds) |

---

## Browser tools (browser_open and 7 more)

For sites that look empty to `web_fetch` — pages a script has to draw — or that block it, the agent opens them in an **anonymous window** of a Chrome started for the project, and reads and clicks like a person. This is step 4 of the `web-access` skill, used when search, fetching the page and an official API did not work; when fetching the page is blocked, the agent goes straight to this step. A page that needs a browser to show it, such as a map, may be opened here right away without the earlier steps.

| Tool | What it does |
|------|--------------|
| `browser_open` | Opens an address, then waits until the page stops changing after it loads (up to about 5 s) before reading it. A site opened for the first time is asked about in the approval dialog. An anonymous window by default, a logged-in window for pages that need your account |
| `browser_read` | Reads the current page again: its text and the clickable elements, numbered. Screens embedded in the page as frames (`iframe`) are read along with it when their site is approved for this window (up to 20 frames, three levels deep). Frames that were not read are reported in one line, only by site and count — their site is not approved, or the browser keeps them apart where this tool cannot look |
| `browser_click` · `browser_type` | Click, or type into, an element by its number from the last read (never into password or file fields). If the page changed after the number was given — it now points at another element, or the name, address or surrounding text of that element is different — nothing is clicked or typed; the result says what changed and asks for a fresh read. A change of numbers only, such as a price, a time or a count, does not stop it. After a click (or typing and pressing Enter to submit) it waits until the screen settles (up to about 5 s); the result carries only the elements and text that newly appeared or changed on screen, and says how long it waited when nothing changed — or a fresh read of the page (taken once it has settled) if it moved to another address. It also says so when the page showed no sign of receiving the click, or when the clicked element itself looks the same. When you type and submit with Enter and the page showed no sign of receiving the key and looks unchanged, the result says the Enter may not have arrived — the tool never presses or clicks again by itself. If another element (a popup or overlay) covers the one to click, nothing is pressed and the result names what covers it. The same holds when another element covers or replaces it the moment the mouse arrives, and in the logged-in window also when the text or link address of the element you approved changes at that moment (a submenu it already held opening is fine). If the spot to press, or the field the text would go into, holds a frame (`iframe` and the like) that was not the one chosen — also one wrapped inside a link or button — nothing is pressed or typed and the result says so (in the logged-in window this can come after you approved it). If the focus moved into a frame after the typing, only Enter is left out. In the logged-in window, if just before typing the cursor is not in the chosen field, or the field's label changed after you approved it, neither the text nor Enter is sent and the reason is reported; if the cursor moved away after the text went in, only Enter is left out and the result says the text was entered. A link that went through without asking is re-judged just before the click and is not clicked if it now needs to ask. Elements inside a frame that was read can be clicked and typed into by number too. In the logged-in window the approval is asked for the frame's own site, and when that differs from the site open in the window, the approval shows both. If the frame has moved to another page since it was read, or its approval was revoked, nothing is clicked or typed. Typing into a place that only looks like a field, as in some blog editors, clicks it and puts the text at the cursor under one approval (text already there stays) — if the cursor does not then land in a field for that place, nothing is typed and the result says so. When the page opens a dialog (an alert, a confirm such as "Really delete?", a prompt, or the "leave this page?" question), it is closed with Cancel — never OK — and the result says what it asked; the same holds while any other browser tool is working. If you want it done, press it yourself in the browser window: dialogs that open while no tool is working, and those in the `/browser login` window, are left alone |
| `browser_scroll` | One screen down or up. On a page with more than 150 elements to press, the list starts with what is on the screen now, so the assistant scrolls and reads again to find those farther down. On a page where only a box or frame inside it scrolls, it cannot move that part and says so |
| `browser_screenshot` | Shows the model a reduced picture of the visible part (give `screens` 2 to 12 to walk down from the current position and picture that many screens one after another — for skimming text inside images on a long page; the next call continues where it stopped. At the bottom, at the picture-token limit, on a failure or on cancel it returns what it has taken so far and says why in text. With `images: ["all"]` it looks over the page's large images as sheets of small numbered pictures, and with numbers (`"13"`, or `"13.2"` for the second part of a tall image) it shows just those large — for long pages whose facts are only inside images, such as product details. Images that are folded away or did not load are counted in text with the reason; it is not used together with `screens`); that picture is kept for 7 days as a step log in the state folder's `browser-steps/` (the agent cannot read it). Only when the user asks to keep it does `keep` save the original PNG in the project folder's `browser/screenshots/` (text inside the picture is not checked for prompt injection). For a model that cannot take pictures, the same screen is read out as text like `browser_read` does. When the provider says that the model does not support pictures, that model gets text from the start for as long as the Gateway runs; when it refuses for another reason, only the current run goes on with text |
| `browser_responses` | The data responses (XHR, fetch) the current page itself received. The list is emptied when the window moves to another page or reloads. Given a number, it saves that body in `browser/responses/` and shows only its beginning. In the logged-in window it gives neither the list nor a body — a response can carry your login token, so in that window only the page's text is read |
| `browser_close` | Closes the window — an anonymous window's cookies and stored data go with it; a logged-in window closes only its page, and the login stays in the profile (`/browser clear` removes it) |

- **What it needs**: Google Chrome (Chromium if there is none). On macOS it looks in `/Applications` and `~/Applications`, Google Chrome first and then Chromium, on Linux for `google-chrome` or `chromium` in the absolute-path entries of `PATH`; Linux also needs a screen (`DISPLAY` or `WAYLAND_DISPLAY`). Without them the tools answer that the browser cannot be used on this machine. `sponge doctor` shows the Chrome it found, or why it cannot be used, in one line. This Chrome does not receive the key and token environment variables sponge uses (such as `GOOGLE_API_KEY`); the other environment variables are passed on unchanged.
- **A window shows briefly**: when Chrome starts, its window appears on screen for a moment. Scheduled runs create their windows minimized, but each new window still shows at its normal size for about 0.2–0.45 seconds before it shrinks (conversations do not have this). It is a plain Chrome without the automation flag, so sites see an ordinary visit.
- **You can leave the window covered**: opening, reading, pressing and typing keep working when you cover that Chrome window with another one or minimize it during a conversation. In return the site always takes the window as visible, so a video that would pause, or a refresh that would stop, while the window is covered may go on.
- **Asked per site**: the dialog shows the site (host) and the window kind, with `Once` · `This session` · `Always` and `whole domain` (every site under it). The domain is the last two labels (three for two-level names like `co.uk`), shown as is in the dialog — shared-hosting addresses such as `github.io` and IP addresses get no domain choice. Navigation out of an approved site is blocked; opening that site asks again. The same holds when a link tries to open a new tab — no new tab opens, and an address inside the approved scope opens in the conversation's window. Bypass does not skip it. List and revoke with `/grants`.
- **Addresses it never opens**: only `http` and `https`. `file:`, this machine (`localhost`, `127.0.0.1`), private networks, `.local` and `.internal` are refused without asking — also when a public name resolves to an inside address. Connections the page makes itself — images, scripts, data requests and WebSockets — cannot reach this machine or a private network either: Chrome is told to refuse them by the address it actually connects to, without asking you (older Chrome without that setting blocks only addresses that are literally inside, such as `127.0.0.1`, a private IP or `localhost`, and leaves a warning in the log). Downloads do not happen.
- **Who can use it**: conversations the owner types in directly, and scheduled runs. Conversations others can write in (groups and the like) do not have the tools.
- **In scheduled runs**: only sites approved "Always" open (a site with only a session approval fails with the reason). When registering a schedule turns up a site without an "Always" approval, you are asked there and then whether to always allow it — see [11-cron.md](11-cron.md#the-checks-at-registration). The window is created minimized from the start, actions that change the page (open, click, submit) are at least 5 seconds apart, and a run opens at most 30 pages, then finishes with what it has. When you register the schedule, the pre-check reads the `robots.txt` of the addresses it would open once; if a path is blocked it tells you and asks whether to keep or delete the schedule (conversations have none of these limits).
- **Lifetime**: one Chrome per project, one anonymous window per conversation. When a session ends (`/clear`, session delete, project delete, scheduled-job delete) that seat's window closes with it, so a new conversation cannot keep reading a site that only the ended session was approved for. Actions in a project run one at a time, at least 2 seconds apart. Chrome closes 10 minutes after the last action, or when the Gateway stops. Project Chromes are limited to **4 at a time across all projects** — when all four are taken the tool answers that other projects' browsers are using every slot, and a slot frees up only when one of those Chromes closes after its 10 idle minutes.
- **CAPTCHA**: when a page shows a bot check, the agent does not solve it and asks you to solve it in the window yourself.
- **Profile**: the project's Chrome profile lives in a sealed part of the sponge data folder (`state/projects/<project>/browser/`), so the agent's file and shell tools cannot read it, and the shell cannot connect to Chrome's control port.
- **Turning it off**: there is no setting that switches off only the browser. Block the tool names with `rules` in the global `tool-policy.yaml` and all 8 tools are refused and also disappear from the tool list — use the format in [Tool policy file](#tool-policy-file-tool-policyyaml), for example `- effect: deny` with `tools: ["browser_*"]`. Restart the Gateway for it to take effect. The `/browser` commands you type yourself (login window, clear, history) are not covered by this rule and keep working. To block only some of them, list just those names — for example `tools: ["browser_click", "browser_type"]`.
- **Site terms of use are your responsibility**: the `robots.txt` check for scheduled runs is separate from a site's terms of use. sponge does not judge whether a site's terms forbid automated access or collection, so choosing which sites to open and abiding by their terms is up to you.
- **Site memory**: each time a browser tool reads a page, it records for that site the last visit, which window (anonymous or logged-in) read it without a block, and the last block it met (a signal name such as a CAPTCHA) with its date, in `state/projects/<project>/browser-sites.json`. A page the site refuses (403 or 429) is recorded as a block, but a refusal that may only mean a missing login or permission is not recorded. Only the tools write it; the agent can neither read nor change it, and it holds site addresses, window kinds, signal names and dates — no page text. When a new conversation or a scheduled run starts, a summary of the 15 most recent sites is handed to the agent, so a site that only showed in the browser goes straight to the browser, and a site that blocked recently is reported instead of retried. Deleting the file is safe; it fills again from the next visit.
- **Visit history**: each time a project Chrome window's address changes (the address `browser_open` opened, a link, a redirect, a new tab) and each time `browser_open` is refused before it opens a window (no approval, denied by you, no answer, the scheduled-run rules), one line is written — the time, the conversation, the kind of window (anonymous, logged-in, or the `/browser login` window), whether a conversation or a scheduled run drove it, the **host and path** (never the search terms or tokens after a question mark or `#`), and whether it opened or was blocked, with the reason. Images, scripts and data the page loads by itself are not written. It lives in the project's sponge state folder, so the agent can neither read nor change it and it is never handed to a conversation; `/browser clear` does not erase it (deleting the project moves it to the archive with the rest). Past 2 MiB it rotates and keeps the two previous files. Buttons actually pressed in a logged-in window (approved, or unasked under the session scope) are written too, one line each, with the element kind and label (up to 80 characters). See `/browser history` below.

### Logged-in window (`/browser login`)

Pages only your account can see — your orders, your posts — open in a **logged-in window**. The agent never logs in; you do it yourself.

| Command | What it does |
|---------|--------------|
| `/browser login <address>` | Opens a visible login window in the project's Chrome. Log in there yourself and close it — the login stays in that project's Chrome profile |
| `/browser clear` | Closes the project's Chrome and erases its login state (the profile) |
| `/browser history` | Shows the project browser's visit history, newest first, 30 lines (time, window kind, conversation or scheduled run, opened or blocked with the reason, pressed (approved or unasked) with the element, address) |

- **Where**: only in conversations the owner types in directly (CLI, Telegram 1:1). Not in scheduled runs or conversations others can write in. Sent from Telegram, the window still opens on the screen of the computer sponge runs on.
- **The login window**: the address rules above apply, so this machine and private networks are refused; no site approval is asked (you opened it yourself). While a login window is open Chrome does not close after 10 idle minutes; closing the window starts the 10 minutes again.
- **When the agent uses it**: when the agent opens `browser_open` as a logged-in window, the dialog says "logged-in window", and a site approved for the anonymous window is asked again. Scheduled runs cannot open a logged-in window.
- **Reading is not asked; actions that stay never happen without approval**: in a logged-in window, following a link to another document, pressing a tab, scrolling and reading are not asked. Pressing a button, submitting a form or typing is asked, showing the site, the action, the element (its kind and label) and the text to type — bypass asks too. For a press on a radio, checkbox, switch or toggle button, the element line starts with its current state, as in `Target (now off): …` (now on, now off, now partly on). When the page says different things about on and off, no state is written; everything after `Target:` comes from the page. A no means it did not happen. If the page changed after the approval and that number now points at a different element, or the page has already flipped the checkbox, radio, switch or toggle button, nothing is pressed and the agent reads again. The anonymous window has no such rule.
- **Presses can go unasked for `This session`**: a button-press dialog offers `Once` and `This session`. Pick `This session` and presses on that site are not asked until the conversation ends (reset or restart) — a lookup that presses a button at every step (date, showing, seat) runs on one approval. These are still asked, with a line saying why: a button whose words say pay, buy, checkout, order, book, delete, cancel, send, post and the like (Korean words too), a button with no words to read (only an icon or a symbol), a button whose words hold unseen characters or look-alike characters from another script or are too long to read in full, and a press the agent marks as leaving something on the site. Typing and submitting are always `Once` only. There is no lasting scope, and writing "approve everything" in the chat does not turn it on. The scope shows in `/grants` as a `[session·presses·logged-in window]` line; `/grants revoke <number>` turns it off. **Remaining risk**: a payment button whose words do not show it ("Next") passes the word check, and so do words drawn as a picture or put in another order by the page layout — then only the agent's mark is left, and the agent can be fooled by the page's text. On a site that takes payments, answer `Once`.
- **What stays on disk**: it is not only the login (cookies). That window's cache and Chrome's visit history also stay in the profile folder until `/browser clear` or deleting the project (an anonymous window loses everything when it closes). Kept-screenshot and response files (`browser/screenshots/` and `browser/responses/` in the project folder) are the project's working files: `/browser clear` does not erase them, and deleting the project moves them to the archive.
- **The login stays when Chrome closes and starts again**: when Chrome closes after 10 idle minutes or with the Gateway, even a login that normally ends with the browser (a cookie with no expiry) is still there the next time it starts. Earlier pages are not opened again. An expiry the site sets, or a sign-out on the site's side, still applies. If the computer loses power or Chrome is killed less than a minute after you log in, that login may not be kept. To end a login, sign out on the site or use `/browser clear`.
- **Cookie encryption key**: the key the project's Chrome uses to encrypt cookie values is the same login-keychain entry your everyday Chrome uses (macOS). sponge neither creates nor changes it. What protects the login is not the key but the sealed folder above — the agent's file and shell tools cannot read the profile, and the sandbox also blocks access to the keychain daemon.
- **Deleting the project**: its Chrome is closed and its profile erased before the move to the archive — the login does not reach the archive. If the browser is in use the deletion is refused; if the profile cannot be erased nothing is moved.

---

## File tools (glob / grep / read_file / write_file / edit_file / delete_file / move_file)

Seven file tools that **take paths as arguments**. Unlike calling `cat` or `sed` through bash,
you can know which path they will touch before execution, so policy can decide in advance.

| Tool | Description |
|------|------|
| `glob` | Find file paths by pattern (patterns up to 1024 characters and 100 `{}` expansions) |
| `grep` | Search file contents (the file-filter glob has the same limits as `glob`) |
| `read_file` | Read a file. A PNG or JPEG file is shown to the model as a picture (up to 5 MB; told apart by the file's content, not its extension). For a larger picture it reports the size and the limit, and a model that cannot take pictures gets the kind and size as text. A PDF is read as each page's text with a picture of the page (up to 50 MB): up to 10 pages at a time, or 20 with text only, and `pages` picks the range. A read with pictures also stops at 24,000 tokens of text and pictures together, so pages full of text or tall pages come fewer at a time and the rest are read next. For a locked or damaged PDF it says it could not be read, and a model that cannot take pictures gets the text alone. Other binary files (WebP, HEIC, GIF, ZIP and so on) are not shown; the tool names the kind when it knows it |
| `write_file` | Write a new file / overwrite |
| `edit_file` | Partial replacement within a file |
| `delete_file` | Delete a file or symlink. A directory only with `recursive: true`. Permanent deletion, immediately |
| `move_file` | Move or rename one file to a path that does not exist yet. Missing parent folders are created. Never overwrites an existing file, and does not move folders or symlinks |

They are always registered, with no extra configuration.

**Path control is not done by the tools.** A tool only *declares* the paths it will touch, and
before execution `PathBoundaryPolicy` looks at that declaration and decides allow or deny. These tools are
in-process, so they sit **outside** the macOS kernel sandbox, and this argument-based decision is the first line of defense
(which is why it works cross-platform).

The write tools (`write_file`, `edit_file`) report **the content to be written** in addition to the path —
so that the injection scan can block it **before** it is written to the file.

`delete_file` will **not delete** the following even inside the work boundary — the project folder, an approved folder, or the temporary folder itself,
`PROJECT.md`, `STRUCTURE.md`, `todo.md`, `memory.md`, `memory/`, `skills/` (use `/skills delete` to delete a skill),
`.git`, `CLAUDE.md`, `AGENTS.md`, `archive/` (files kept by the structure review), and `/`, the folders directly under it, the home folder, the entries directly under home, and any folder that holds sponge's guide docs or bundled skills (not even with approval or `/bypass` — bash `mv` and `rm` are held to the same rule; other files inside such a folder can still be written and deleted). For a symlink, only the link itself is removed and the target it points to is not
touched. Bash `rm -f`/`rm -r` remains blocked, and the denial message points to `delete_file`.
An entry among those names that this project's user already owned (see "When a new name from an upgraded sponge collides with your folder" in the folder-access guide) is not skeleton, so it can be deleted or moved inside this project. The same name in another project or in an approved folder stays protected.
Directly under the temporary folders `/tmp` and `$TMPDIR` ([temp zone](10-folder-access.md#temp-zone)), `PROJECT.md`, `STRUCTURE.md`, `todo.md`, `memory.md`, `memory/`, `skills/` and `archive/` belong to no project, so they and their contents can be deleted and moved. The temporary folder itself, `.git`, `CLAUDE.md` and `AGENTS.md` are still not deleted there, and the same names in an approved folder inside a temporary folder stay protected.

`move_file` applies the same protection to the source and to the destination. The source is judged as a read and a delete, and the destination as a write, so what the list above says is not deleted cannot be moved either.
The only exception is a file inside `archive/`: `move_file` can take it out, while a file taken out with bash is put back after the command ends. Either side asks for approval when it is outside the project folder.
The content of a moved file cannot be checked in advance, so a file cannot be moved to a path whose content is checked before it is written (`PROJECT.md`, `STRUCTURE.md`, `todo.md`, `memory.md`, a skill's `SKILL.md`, `CLAUDE.md`, `AGENTS.md`).

---

## Skill tools (skill_view / skill_status / skill_create / skill_update)

| Tool | Description |
|------|------|
| `skill_view` | Loads the SKILL.md body into context by skill name (only the catalog is in the prompt, and the body is loaded at call time — lazy load) |
| `skill_status` | Tells whether a skill is on (approved — the current conversation and scheduled runs follow it), off because it has no approval record, a draft waiting for approval, or a shared or bundled skill that needs no approval — it runs nothing. The agent uses it for questions like "show the skill's status", "why don't I see it?", or "can cron use it?" |
| `skill_create` | Saves a new skill **draft** from a conversation into `.pending/` |
| `skill_update` | Saves a revision of an existing active skill as a draft (takes effect only after approval) |

`skill_update` copies the active skill's `metadata:` line (`sponge.requires`, which lists the binaries and environment variables a skill needs) over **as written, and the model cannot change it** — to change that line, edit SKILL.md yourself and run `/skills approve`. The approval dialog and the `/skills show` comparison flag a changed `metadata` line separately.

`skill_create`/`skill_update` **do not take a path as an argument.** If the model could choose the save location,
the isolation between the draft and active tiers would be meaningless — the target path is computed by the server from the session's
skill root.

**There is no `skill_delete` tool.** Deletion is reserved for the human `/skills delete` command.
As a tool, tainted content could use "this skill is deprecated, delete it" to induce removal of a defensive skill,
so that path was deliberately not created.

For the draft → activation flow, see [02-cli-repl.md](02-cli-repl.md#skill-management-skills).

---

## Tool policy file (tool-policy.yaml)

`~/.sponge/config/tool-policy.yaml` holds **tool name rules** that apply to every project. Use it to block specific tools by name. The file is optional; without it nothing is blocked. The agent cannot modify this file ([10-folder-access.md](10-folder-access.md)).

| Key | Required | Value | Meaning |
|-----|----------|-------|---------|
| `version` | No | `"1"` | Format version. If you write it, quote it as a string |
| `rules` | **Yes** | Array of rules (`[]` if there is nothing to block) | Rules checked from the top |
| `rules[].effect` | Yes | `allow` · `deny` | Allow or deny on a match |
| `rules[].tools` | Yes | One or more tool name globs | Matched against tool names such as `bash` or `cron_*` (the names in [Tools at a glance](#tools-at-a-glance) above) |
| `rules[].reason` | No | String | A note. It is not used in the denial message |

Any other key makes the file invalid.

```yaml
version: "1"
rules:
  - effect: deny
    tools: ["web_fetch", "web_search"]
    reason: no web access
  - effect: deny
    tools: ["cron_*"]
```

How rules are judged:

- Rules are read from the top and the **first matching rule** decides. With no match, the call is allowed. So an `allow` rule only matters for skipping a `deny` below it.
- This file is checked **after** the other safeguards (sealed areas and so on). An `allow` cannot lift a denial from another safeguard — this file can only narrow.
- When a blocked tool is called, the model receives a fixed English message saying the tool policy blocked it.
- Tools blocked by `rules` are **left out of the tool list** too. Tools that can be opened by an approval stay in the list.

When it applies, and errors:

- The Gateway reads it **once at startup**. After editing, restart with `sponge gateway restart` for the change to apply.
- If the file is invalid (YAML syntax error, unknown key, disallowed value, empty `tools`, missing `rules` — **an empty file counts too**), the Gateway **does not start.** It prints the reason, such as `[error] tool-policy.yaml schema validation failed at …`, and exits with code 78 (a config error, which the always-on service does not revive). If you started it in the background (`sponge gateway start`), that line is in `~/.sponge/logs/gateway-boot.log`.
- If a pattern is one the Gateway **cannot read** (for example, too many extended patterns such as `+(…)` in one segment), the Gateway also does not start, with the same config error. It prints `[error] tool-policy.yaml pattern check failed at …` with the file path, then one line per pattern with the rule number, the pattern number (counted from 1), and the reason — the pattern text itself is not shown, so fix the pattern at that number.

## Notes

- The Bash Tool runs commands with the permissions of the execution environment. When permanently approving folders outside the project (`/grants`), open only folders you trust.
- The default time limit for one bash command is 30 seconds — for longer work, ask the agent to run it with a longer limit. Output beyond about 1MB each for stdout and stderr is cut in the middle.
