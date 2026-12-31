# Sponge Operations Guide

Sponge is a personal AI agent that works on your own computer. Talk to it from Telegram or the terminal — it is the same conversation.

---

## Contents

| Document | Description |
|------|------|
| [01-installation.md](01-installation.md) | Installation, build, environment variables |
| [02-cli-repl.md](02-cli-repl.md) | Interactive CLI REPL — slash commands, skills |
| [03-gateway.md](03-gateway.md) | WebSocket Gateway — start/stop, security when exposed externally (auth token) |
| [04-sessions.md](04-sessions.md) | Sessions and transcripts — sessionKey, storage layout, reset |
| [05-telegram.md](05-telegram.md) | Telegram bot integration |
| [06-skills.md](06-skills.md) | Skills system — writing SKILL.md, activation conditions, command dispatch |
| [07-mcp-bash.md](07-mcp-bash.md) | Tools — Bash, files, web, browser, skills, tool policy (`tool-policy.yaml`) |
| [08-agent-identity.md](08-agent-identity.md) | Agent identity settings — sponge.config.json |
| [09-troubleshooting.md](09-troubleshooting.md) | Troubleshooting |
| [10-folder-access.md](10-folder-access.md) | Project folder and outside-folder access — approval prompt, `/grants`, sealed areas |
| [11-cron.md](11-cron.md) | Scheduled runs (cron) — creating and changing them in conversation, schedule kinds, the pre-check, where results arrive, `cron` settings keys |
| [12-projects.md](12-projects.md) | Projects — one home per line of work: what is inside, create/switch/delete, Telegram topics, self-tidying memory, structure check, the shared zone |
| [gateway-rpc.md](gateway-rpc.md) | Appendix: Gateway RPC protocol — for building custom clients (handshake, per-method payloads, error codes) |

---

## Quick start

```bash
# 1. Install the package (provides the sponge command)
npm i -g sponge-agent

# 2. Run (the wizard walks you through API key setup)
sponge chat
```

> To run from a source checkout (development) instead, see [01-installation.md](01-installation.md).
> A single `sponge chat` checks your settings, starts the Gateway automatically, and connects the CLI.
> On first run, the setup wizard opens automatically if no usable provider environment variable (API key, etc.) is set and the settings are not complete (a provider key stored with `sponge secret` counts them as complete).
> For a production run from a repository checkout, run `pnpm build` and then use `node dist/entrypoints/gateway/index.js` / `node dist/entrypoints/cli/index.js`.

If you are new, start with [01-installation.md](01-installation.md).
