# Agent Identity Settings

You can set the agent's name, avatar, and emoji.
The Gateway's `agent.identity.get` RPC method returns these settings.

> The identity in this guide is **for display** (name, avatar, emoji). What the agent does in a project, and what it must
> always and never do, is set in the project folder's `PROJECT.md` (`## Identity`, `## Always`, `## Never`) — see [Data directory](01-installation.md#data-directory).

---

## Settings file

Configure it in **`~/.sponge/config/sponge.config.json`**. This is the same single global file that holds `defaultModel`, provider API keys, `historyLimit`, and other settings, and the Gateway reads the same file no matter which directory you start it from.

If the file is missing, defaults are used (the `id` as the name, avatar `"A"`):

```json
{
  "agents": {
    "list": [
      {
        "id": "main",
        "identity": {
          "name": "My Assistant",
          "avatar": "🤖",
          "emoji": "🤖"
        }
      }
    ]
  }
}
```

The file is read every time `agent.identity.get` is called, so edited values take effect without restarting the Gateway.
If an `agents.list[]` entry is malformed (for example, missing `id`), only that entry is silently ignored — if a change does not take effect, check the entry. Reads skip just that entry, but `agents.create`, `agents.update` and `agents.delete` refuse to write while any entry is malformed — fix that entry in the file first. An entry may contain only `id` and `identity`, and `identity` only `name` (not empty), `avatar` and `emoji`; a single unknown key makes the whole entry ignored. The conversation's model is chosen with `/model`, and its role lives in `PROJECT.md`.
You can also change it over RPC — see `agents.*` in [gateway-rpc.md](gateway-rpc.md).

> **Note:** The model chosen with the `/model` picker is not stored here; it is saved as `"defaultModel"` in the global `~/.sponge/config/sponge.config.json`.

---

## Field reference

| Field | Default | Description |
|------|--------|------|
| `id` | — | Agent ID. When it exactly matches the **project name** a conversation belongs to (the `<name>` in `project:<name>:…` — lowercase letters, digits and underscores, e.g. `support`), `agent.identity.get` returns this identity for that project's conversations. How it is displayed is up to the client calling the RPC; the built-in CLI and Telegram screens do not use it |
| `identity.name` | the agentId value | Display name |
| `identity.avatar` | `"A"` | Avatar value. Any string is returned as is (leading and trailing whitespace trimmed) — a URL, data URI, emoji, or single character; how it is rendered is up to the client |
| `identity.emoji` | (none) | Emoji display field (separate from avatar) |

### avatar examples

```json
"avatar": "🤖"                          // emoji
"avatar": "A"                           // single character
"avatar": "https://cdn.example.com/bot.png"  // image URL
"avatar": "data:image/png;base64,..."   // data URI
```

If avatar is an empty string or missing, it is set to `"A"` automatically.

---

## Multi-agent setup

If you run several agents, you can give each its own identity:

```json
{
  "agents": {
    "list": [
      {
        "id": "main",
        "identity": { "name": "General Assistant", "avatar": "🤖" }
      },
      {
        "id": "support",
        "identity": { "name": "Customer Support", "avatar": "💬" }
      }
    ]
  }
}
```

---

## Reading and changing over RPC

Besides editing the settings file directly, you can use the Gateway RPC. Use `agent.identity.get` to read
(payload details: [gateway-rpc.md](gateway-rpc.md#agentidentityget)), and `agents.create`, `agents.update`, and `agents.delete` to create, modify, and delete
([gateway-rpc.md](gateway-rpc.md#agentslist--agentscreate--agentsupdate--agentsdelete)).
Both read and write the same file, so a change made either way is reflected from the next read without a restart.

---

## Default behavior when the file is missing

If the settings file is missing, or has no entry for the requested `id`, defaults are returned without an error (the name is the queried `agentId` as is):

```json
{ "agentId": "main", "name": "main", "avatar": "A" }
```
