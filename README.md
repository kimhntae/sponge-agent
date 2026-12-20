English · [한국어](README.ko.md)

<p align="center">
  <img src="docs/assets/logo.svg" alt="sponge" width="318">
</p>

<p align="center"><b>A personal AI agent that works on your own computer.</b><br>Talk to it from Telegram or the terminal — it is the same conversation.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sponge-agent"><img src="https://img.shields.io/npm/v/sponge-agent" alt="npm"></a>
  <a href="https://github.com/kimhntae/sponge-agent/actions/workflows/ci.yml"><img src="https://github.com/kimhntae/sponge-agent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/kimhntae/sponge-agent/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
</p>

<p align="center"><img src="docs/assets/demo.svg" alt="A sponge chat session in the terminal: asked to read meeting-notes.md, the agent answers with a table of action items, owners and due dates, then writes them to todo.md when asked" width="780"></p>

## 🚀 Quick start

You need Node 22.12 or newer and one way to reach a model — an API key, a logged-in Claude Code CLI, or a local model server.

```bash
npm i -g sponge-agent
sponge setup
sponge chat
```

`sponge setup` asks for your language, AI provider, model, web search, Telegram and how the Gateway runs (session or always-on mode), in turn — you only see the questions that apply to what you picked. The first time you open `sponge chat` you choose your first project — press Enter for an everyday one called `daily`, or pick `2` to name it yourself.

**When something else comes up, add another project.** If you started with `blog`, this is how you move between them in the chat.

```text
❯ /project new trip Travel plans and budget
Created project 'trip'. This conversation now continues in trip; its history and files are kept apart from blog. …

❯ /project use blog
Moved to project 'blog'. This conversation picks up where the blog conversation left off. The trip conversation stays as it was.

❯ /project list
  Name About                   Last chat Jobs
● blog Blog ideas and drafts   now          0
  trip Travel plans and budget 1m ago       0
```

The agent drafts the settings of each project you create. `/project` alone opens a list to pick from, and the same commands work in Telegram.
To keep it running whenever your computer is on, register it as a service with `sponge gateway install`.

## 🏠 A project is one home for one line of work

Make one project for each thing you work on. Its folders, memory, to-dos, conversation records, schedules, skills and browser logins pile up separately inside that home, and all of it stays on your computer in `~/.sponge`. More → [Projects](docs/en/12-projects.md)

```text
~/.sponge/
├── projects/
│   ├── blog/               ← a home — the agent reads and writes here without asking
│   │   ├── PROJECT.md      what it does · always do · never do
│   │   ├── memory.md       memory
│   │   ├── todo.md         to-dos
│   │   ├── memory/         daily logs and summaries
│   │   └── skills/         this project's skills
│   └── trip/               ← another home — blog cannot see it
├── state/projects/<name>/  ← conversation records · schedules · browser logins (sealed)
└── shared/                 ← shared zone — where projects hand material to each other
```

- **The home is the reference wherever you start.** Whichever folder you open `sponge chat` from, the agent's home is the project folder, and anything outside asks first.
- **Projects cannot see each other.** Material to hand over goes only in the shared zone.
- **In Telegram, one topic can be one project.** Turn on the bot's topic mode and each project gets its own thread; scheduled results arrive there too.

## ✨ What sets it apart

| | What you get | Guide |
|:---|:---|:---|
| **🧠 Memory** | Carries a summary of yesterday into today and clears out stale memory weekly. | [Memory](docs/en/12-projects.md#how-memory-tidies-itself) |
| **⏰ Schedules** | Runs late jobs after sleep and tells you which repeating ones it missed while off. | [Schedules](docs/en/11-cron.md) |
| **📱 Chat** | Pick up Telegram chats in the terminal; approve requests and get files on the go. | [Telegram](docs/en/05-telegram.md) |
| **🌐 Browser** | Reads and clicks sites in a separate Chrome per project, asking before new ones. | [Browser](docs/en/07-mcp-bash.md#browser-tools-browser_open-and-7-more) |
| **🧩 Skills** | Turn what you just did into a skill draft; it switches on once you approve it. | [Skills](docs/en/06-skills.md) |
| **🔀 Models** | Use cloud or local models, fall back when one fails, and see the tokens used. | [Models](docs/en/01-installation.md#choosing-the-model) · [Usage](docs/en/02-cli-repl.md#viewing-token-usage-and-context-composition-usage) |
| **↩️ Cleanup** | Folder cleanup is only proposed; files are archived, not deleted, so you can undo it. | [Cleanup](docs/en/10-folder-access.md#structure-cleanup-proposals-structure) |

## 🔒 Safety by location, not by instruction

It runs commands on your computer, so instead of asking the model not to touch things, it puts them where the agent cannot reach.

- Conversation records, approval records, settings, credentials (`~/.ssh`, `~/.aws`) and other projects sit in sealed zones outside the home; approval cannot open them.
- Any other folder asks first. You allow it once, for this session or permanently, and take it back with `/grants`. The shared zone and the system temp folder do not ask.
- Scheduled runs have no one watching, so they get no personal memory and cannot change the files that become later conversations' instructions. Skill drafts, too, switch on only when you approve them.
- Shell commands are isolated at the operating-system level; where isolation can't be applied, the shell tool is switched off.

One thing location alone cannot stop is a "do this" hidden in a web page or file. Known tricks are scanned for and blocked or flagged before the agent reads them, and the agent is told to treat what it reads as material, not instructions. That is not a perfect defense, which is why what it can reach is kept as narrow as above.

Rules per zone and limits → [Folder access](docs/en/10-folder-access.md) · Reporting a vulnerability → [SECURITY.md](SECURITY.md)

## ⚙️ How it works

```text
 Telegram ─┐
           ├─▶  Gateway (your computer)  ─▶  Agent  ─┬─▶  Model
 Terminal ─┘                                         └─▶  Tools
                                                          files · shell · web · browser · skills · schedules
```

## 📚 Documentation

The guides are available in English and Korean; the Korean guides are the source of truth, and commands and code blocks read the same in either language.
Full table of contents → [docs/en/README.md](docs/en/README.md)

| What you want to see | Document |
|---|---|
| Installation · API keys · choosing a model | [docs/en/01-installation.md](docs/en/01-installation.md) |
| The interactive CLI REPL · slash commands | [docs/en/02-cli-repl.md](docs/en/02-cli-repl.md) |
| Running and stopping the Gateway · security when exposing it | [docs/en/03-gateway.md](docs/en/03-gateway.md) |
| Connecting a Telegram bot | [docs/en/05-telegram.md](docs/en/05-telegram.md) |
| Writing skills | [docs/en/06-skills.md](docs/en/06-skills.md) |
| When something goes wrong | [docs/en/09-troubleshooting.md](docs/en/09-troubleshooting.md) |
| The Gateway RPC protocol for custom clients | [docs/en/gateway-rpc.md](docs/en/gateway-rpc.md) |

## 🚧 Status

An early 0.x release — behavior may change when the version goes up; changes are listed in [CHANGELOG.md](CHANGELOG.md).
Verified on macOS. Linux is outside this version's verification scope — shell isolation (bubblewrap) was checked on real Linux, but service registration (systemd) was not. On Windows the shell tool is not available.
Contributing → [CONTRIBUTING.md](CONTRIBUTING.md)

## 📄 License

MIT. Third-party notices → [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
