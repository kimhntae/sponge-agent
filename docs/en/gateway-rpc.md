# Gateway RPC Protocol Reference

The complete wire format of the WebSocket Gateway and the payload spec for each RPC method. Use it when you build a custom client or
embed the Gateway in another service.

> If you only use `sponge chat`, you do not need to read this document — the CLI already connects with this protocol.
> For starting, stopping, and securing the Gateway, see [03-gateway.md](03-gateway.md).

> ⚠️ A client connected from loopback (127.0.0.1) can call every method in this document without authentication.
> A remote (non-loopback) connection must send the same value as the token set on the server (`gateway.authToken`) as `authToken` in `connect` to be authenticated;
> when it is not authenticated, every method except `system.ping` is rejected — see the security section of [03-gateway.md](03-gateway.md).
> An unauthenticated connection still gets through `connect`, but it receives none of the events the server sends (`agent`, `cronResult`, `securityAlert`, and so on).

---

## Connection handshake

When a client opens a WS connection, the server first sends a `connect.challenge` event:

```json
{ "type": "event", "event": "connect.challenge", "payload": { "nonce": "...", "ts": 1711234567890 } }
```

The client replies with the `connect` method:

```json
{
  "type": "req",
  "id": "req-0",
  "method": "connect",
  "params": {
    "minProtocol": 47,
    "maxProtocol": 47,
    "client": { "id": "my-client", "version": "1.0", "platform": "node", "mode": "bot" },
    "authToken": "<only for remote connections>"
  }
}
```

The connection succeeds only if the server's protocol number is within `minProtocol`–`maxProtocol`; outside that range the server closes the connection. The numbers in the example are the server's number at the time of writing — set your range from the `expectedProtocol` the server returns ([below](#common-error-frames)).

The number is raised only for a **breaking change** (a field removed, a meaning changed, a required field added). Optional fields are added without raising it, so a client should ignore fields it does not know, and expect a Gateway of an earlier release to lack optional fields added later. Which build the server runs is told not by the number but by the build identity (`server.version` in `hello-ok`, `build` in [`status`](#status)) — an opaque string meant only for comparing whether two builds are the same.

The four `client` fields (`id`, `version`, `platform`, `mode`) are all required strings. `authToken` is optional and must be a string.

`client.mode` indicates the kind of client. For a one-shot connection that only asks for status and disconnects (such as `sponge gateway status`), connect with `"mode": "probe"` — when a probe connection closes, the Gateway does not conclude that "all connections are gone", so a status query never shuts the Gateway down.

On success the server answers with a `hello-ok` payload:

```json
{
  "type": "res", "id": "req-0", "ok": true,
  "payload": {
    "type": "hello-ok",
    "protocol": 47,
    "server": { "version": "0.1.0+3f2a9c1d8e7b", "connId": "conn-abc123" },
    "features": {
      "methods": [
        "connect", "system.ping",
        "agent", "agent.wait", "agent.abort",
        "chat.send", "session.init", "sessions.list",
        "project.list", "config.get", "health", "status"
      ]
    }
  }
}
```

`features.methods` above is **only a partial example**. It contains every method registered on the server, and `connect` is always first.
The list depends on the configuration — on a Gateway without a session store, project store, or config file, the methods that depend on them
(`sessions.*` except `sessions.get`, `project.*`, `config.*`, and so on) are also missing from the list, and calling one of them returns `unknown method`.
`hello-ok` does not list events — the events the server sends (`agent`, `cronResult`, `securityAlert`, `cronActivity`, `systemJobActivity`, `sessionSwitched`, `permissionSettled`, and others) are described in each method's section. Ignore events you do not know.
The `payload` of `cronResult` (a scheduled result) and of `securityAlert` (a security warning) is `{ sessionKey, text }` for both — `sessionKey` is the session the notice belongs to, `text` the body to show.

After the handshake, every request and response follows the formats below:

**Request (req)**
```json
{ "type": "req", "id": "<unique ID>", "method": "<method name>", "params": { ... } }
```

**Response (res)**
```json
{ "type": "res", "id": "<request ID>", "ok": true, "payload": { ... } }
{ "type": "res", "id": "<request ID>", "ok": false, "error": { "code": "...", "message": "..." } }
```

**When the connection is closed.** These are the cases where the server closes the WebSocket. Where there is a "server response", that error response is sent first and the connection is closed after it.

| Situation | Server response | Close code · reason |
|-----------|-----------------|---------------------|
| A browser `Origin` that is not allowed — allowed are `http://127.0.0.1:<PORT>` and `http://localhost:<PORT>`. A client with no `Origin` header (not a browser) passes | none (before the connection opens) | 1008 `origin not allowed` |
| `connect` not completed within 10 seconds | none | 1008 `handshake timeout` |
| A frame that is not JSON (at any time, before or after the handshake) | none | 1008 `invalid JSON` |
| A malformed request frame during the handshake | none | 1008 `invalid request frame` |
| The first request is not `connect` | `INVALID_REQUEST` `invalid handshake: first request must be connect` | 1008 `invalid handshake` |
| Invalid `connect` params | `INVALID_REQUEST` `invalid connect params: <reason>` | 1008 `invalid connect params` |
| Protocol range mismatch | `INVALID_REQUEST` `protocol mismatch` ([below](#common-error-frames)) | 1002 `protocol mismatch` |

A malformed request frame **after** the handshake does not close the connection; it is answered with `INVALID_REQUEST` `invalid request frame` (when the request's `id` cannot be read, the response `id` is `"invalid"`).

---

## All RPC methods

### `session.init`

The session-confirmation request the CLI sends right after connecting. It is **the first RPC after the handshake (`connect`)**.

```json
{ "type": "req", "id": "2", "method": "session.init",
  "params": { "cwd": "/Users/me/code/my-project" } }
// response: { "ok": true, "sessionKey": "project:daily:cli:main",
//             "trust": { "reach": "owner-only", "trust": "live-owner" },
//             "workspaceDir": "/Users/me/.sponge/projects/daily", "telegramBound": false,
//             "bypass": false }
```

| Field | Required | Description |
|-------|:--------:|-------------|
| `cwd` | ✅ | The client's current working directory |
| `sessionKey` | — | If omitted, **the server decides** — it resolves the project from the chat-room binding (`lastProject`) and fixes `project:<id>:cli:main` |
| `wantsMissed` | — | If `true`, notifications that piled up while no window was open for this project (cron results, security alerts, sponge notices) are returned in the response as `missed`, and the server-side inbox is emptied. Only clients that can display them should send it — without it, the inbox is left untouched |
| `wantsRecent` | — | If `true`, the response carries `recent` (the session's last 10 turns, the same record `/resume` returns) and `activeRunId` (the id of the run in progress); if lines a newer build wrote were skipped in that conversation, it also carries `recentNewerLines` (how many). Send it on the first connect only — sending it again on a reconnect or project switch makes the client redraw a screen that already shows them |
| `channelKey` | — | The unique key this window chose for itself (`cli:w-…`). The connection remembers it, and a `project.*` request carrying the same key is answered for the project this window shows. A key that is not a window key is rejected; omitted means `cli:default` |

`activeRunId` is the id of the run in progress as of the moment the response was built — the run this seat started, or else a run another seat (such as the Telegram 1:1) started in the conversation this seat points at. This connection receives that run's later events; pieces already sent are not sent again. The optional `activeRunChannel` sent with it is the channel of the seat that started that run (`cli`, `telegram`): a window that joins midway never receives that run's `run.started`, so it labels the turn from this value. It is left out for a run with no known channel.

The response may carry the optional field `missed: { items: [{kind, sessionKey, text, ts}], dropped }` (`kind` is `cronResult`, `securityAlert` or `notice` — `notice` is a maintenance notice from sponge, such as a structure cleanup proposal or a system job that keeps failing, and arrives as a `cronResult` event while a window is open; `dropped` is the number of items discarded beyond the cap of 20). If the inbox file itself was broken and moved aside, or could not be read, the optional field `damage: [{kind: "corrupt", ts, backupPath, lost?} | {kind: "unreadable", ts}]` comes with it — `lost` is how many notifications the broken file held (only when they could be counted), and `backupPath` is where the file was moved. A broken inbox is reported once; an unreadable one once each time the Gateway starts. This call records the connection as a window with that project open — from then on, that project's cron results and security alerts go to **all** authenticated connections that have the project open, and are put in the inbox above only when there is none.

The response also carries the optional field `runningSystemJobs: [{job, projectId?}]` — the system jobs running at the moment the response was built, limited to this connection's project and global jobs (no `projectId`). It lets a job that started before the connection show in the status bar; later `systemJobActivity` events add to and remove from this list. It is an empty array when nothing is running.

The optional field `cronJobs: [{jobId, running, nextRunAtMs?}]` lists the user schedules registered from this connection's project at the moment the response was built — `running` means a run was accepted and has not ended yet, and `nextRunAtMs` (epoch ms) is the next run while it is not running. It lets a run that started, or a countdown for a schedule registered, before the connection show in the status bar; later `cronActivity` events with the same `jobId` replace the entry. It is an empty array when there are no schedules. A malformed entry is dropped on its own.

**The client does not build session keys.** The CLI sends only its cwd and uses the key the server fixes.
When you switch with `/project use`, call it again with the new key.

`trust` is the trust coordinate the server set for this session (`reach`: `owner-only` or `third-party`; `trust`: `live-owner`, `deferred-owner`, or `third-party`), and `workspaceDir` is the absolute path of the session's working folder (the project folder). `telegramBound` is included only when it is known. `bypass` (boolean) is the session's `/bypass` state as the server holds it when the response is built — clients should show this value rather than guessing from what they last typed.

If you pass a `sessionKey` yourself and that key is a session of another channel (for example, a Telegram chat), it is rejected with `{ "ok": false, "reason": "…" }` and nothing is recorded. Invalid parameters and a project that cannot be resolved take the same shape — it comes as the payload of a successful response, not as an error frame, so check `payload.ok`.

> Only the server decides whether a client is the owner — it is determined by whether the connection is loopback, and an
> `isOwner` claim sent by the client is ignored. This decision determines `trust` in the response.

---

### `system.ping`

Checks that the server responds.

```json
// request
{ "type": "req", "id": "1", "method": "system.ping" }

// response
{ "type": "res", "id": "1", "ok": true, "payload": { "pong": true, "ts": 1711234567890 } }
```

---

### `agent`

Requests an agent run. It sends an `accepted` response as soon as the request is accepted, and sends an additional `final` response with the same `id` on completion (2-phase response).

**params**

| Field | Required | Description |
|-------|:--------:|-------------|
| `message` | ✅ | The user message (an empty or whitespace-only string is rejected) |
| `sessionKey` | — | The session key to continue. If omitted, `project:daily:main` (a different session from the CLI main `…:cli:main`). The key is lowercased, and a key that does not start with `project:` goes under `project:daily:` — the `sessionKey` in the response is the normalized value |
| `timeoutMs` | — | Timeout (milliseconds) |
| `maxAttempts` | — | Maximum number of model fallback attempts |

Fields not in this table (`runId`, `projectId`, `models`, and so on) are ignored (not refused). To choose models, use `models` on `chat.send`. An address in a message sent with `agent` does not count as one the user typed: once web text was read in the conversation, opening it asks for approval.

```json
// request
{ "type": "req", "id": "2", "method": "agent",
  "params": { "message": "Hello", "sessionKey": "project:daily:cli:main" } }

// first response — immediately on acceptance
{ "type": "res", "id": "2", "ok": true,
  "payload": { "runId": "run-abc", "acceptedAt": "...", "sessionId": "...",
               "sessionKey": "project:daily:cli:main", "status": "accepted" } }

// second response — after completion
{ "type": "res", "id": "2", "ok": true,
  "payload": { "runId": "run-abc", "status": "ok", "summary": "completed",
               "result": { "payloads": [{ "text": "Hello!..." }],
                           "meta": { "attempt": 1, "model": "claude-sonnet-5" } } } }
```

The `status` of the second response:

| `status` | `ok` | Meaning |
|----------|:----:|---------|
| `ok` | `true` | Finished normally. The answer is in `result.payloads[].text` (an empty array if there is no text answer) |
| `error` | `false` | Run error. `summary` has the reason and `error` has `{ code, message }` |
| `aborted` | `true` | Aborted (by `agent.abort` and so on). `summary` has the reason, if any |
| `timeout` | `true` | Aborted because the run time (`timeoutMs`) was exceeded, or the server's wait for the result ran out (10 minutes when there is no `timeoutMs`) — in the latter case the run may still be going, so follow up with `agent.wait` |

The second response goes only to the **same connection** that sent the request. Progress (streaming) arrives as `agent` events; for the format, see the event table under [`chat.send`](#chatsend) below.

---

### `agent.wait`

Waits for a run that is already in progress to complete.

| Field | Required | Description |
|-------|:--------:|-------------|
| `runId` | ✅ | The run ID to wait for |
| `timeoutMs` | — | Wait time (milliseconds, default 5000). If the run does not finish in time, the answer is `{ "runId": "…", "status": "timeout" }`, and the run keeps going |

Response: `{ runId, status, startedAt, endedAt }` — `status` is `ok`, `error` (+`error`), `aborted` (+`summary`), or `timeout`. `startedAt` and `endedAt` are ISO timestamps (or `null`). An expired wait and an unknown `runId` return only `{ runId, status: "timeout" }`; a run that was itself aborted for exceeding its time also has `status` `timeout` (with the timestamp fields).

A finished result stays available for 10 minutes after the run ends. After that the Gateway drops the record and answers like an unknown `runId`, with `{ runId, status: "timeout" }` — do not keep calling `agent.wait` for a run that ended more than 10 minutes ago.

---

### `agent.abort`

Forcibly aborts a run in progress.

```json
{ "type": "req", "id": "4", "method": "agent.abort", "params": { "runId": "run-abc" } }
```

Response: `{ "runId": "…", "status": "…", "aborted": true|false }` — `status` is the run's end state: `complete`, `error`, or `aborted` (also `aborted` when this call stopped it), and `aborted` is `true` only when `status` is `aborted`. When an abort reason was recorded for the run, it comes with it as `reason` (optional). For an unknown `runId`, `{ "runId": "…", "status": "not_found", "aborted": false }`. A run that already ended reports its end state for 10 minutes after it ended; after that its record is dropped and the answer is `not_found`, the same as an unknown `runId`.

---

### `sessions.get`

Retrieves session state (token usage, lastRunId, and so on).

```json
{ "type": "req", "id": "5", "method": "sessions.get",
  "params": { "sessionKey": "project:daily:cli:main" } }
```

Response: `{ "status": "ok", "sessionKey": "…", "session": { … } }`. If the session does not exist, `{ "status": "not_found", "sessionKey": "…" }`.

---

### `chat.history`

Retrieves a session's conversation history.

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key to retrieve |
| `limit` | — | Return only the most recent N items |
| `includeTools` | — | If `true`, includes tool call lines (`role: "tool"`) |

Response: `{ "status": "ok", "sessionKey": "…", "messages": [ … ] }`. If the session does not exist, `status` is `not_found` and `messages` is an empty array.

Each line in `messages` is a conversation line keyed by `role` — `sessions.preview`, `sessions.resume` and `sessionSwitched` use the same shape. A field the stored record has but that is not listed below is not sent. A newer Gateway may add fields, so ignore fields you do not know.

| `role` | Fields (`?` = optional) |
|------|------|
| `user` | `text` · `runId` · `at?` · `channel?` |
| `assistant` | `text` · `runId` · `model?` · `attempt?` (failover attempt number) · `at?` · `channel?` · `cutOff?` (why a reply was cut off) |
| `tool` | `toolName` · `runId` · `input?` · `result?` · `callNo?` · `model?` · `attempt?` · `at?` · `cutOff?` |

---

### `chat.send`

Chat send for the CLI REPL only. The streaming response arrives as `agent` events.

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key |
| `message` | ✅ | The user message (an empty or whitespace-only string is rejected — it may be empty when there are `pictures`) |
| `pictures` | — | An array of pictures to attach. Each is `{ "mimeType": "image/png" \| "image/jpeg", "data": "<base64>" }` |
| `models` | — | An array of model profileIds to use for this request only (overrides the default model) |
| `timeoutMs` | — | Timeout (milliseconds) |

```json
{ "type": "req", "id": "6", "method": "chat.send",
  "params": { "sessionKey": "project:daily:cli:main", "message": "Hi" } }
```

The response streams as `type: "event", event: "agent"` frames. The request's own response has the same two phases as `agent` (accepted, then final).

**Pictures.** Up to 10 at a time, 5 MB each (decoded), PNG and JPEG only. `data` is base64 without a `data:` prefix or line breaks, and the content must be of the kind `mimeType` says. If any one breaks a rule, the whole request is rejected with `INVALID_REQUEST`. When pictures are accepted, the conversation shows a mark such as `[2 pictures]` (in the gateway display language) before the message. The `agent` method takes no pictures.

The first (accepted) response to a request with pictures carries `pictures`, the number handed to the run. Pictures are accepted only in a session the owner types in; in any other session they are left out, only the text runs, and the answer says `pictures: 0`. If you sent pictures and `pictures` is missing, an older Gateway that does not know them dropped them. If no text is left once the pictures are out, the server does not run and answers as follows (`text` is the sentence to show as-is):

```json
{ "ok": false, "reason": "pictures-owner-only", "text": "…" }
```

On the **first message** of a session, if the saved `defaultModel` is no longer in the model list, the server does not run and answers as follows. The server does not re-run automatically, so the client must let the user pick a model from `profiles` (`model.set`) and then send the message again:

```json
{ "ok": false, "reason": "default-model-mismatch",
  "savedProfileId": "…", "fallbackProfileId": "…", "profiles": [ … ] }
```

If the project of the session key was deleted and is no longer registered, the server does not run (for both `chat.send` and `agent`) and answers as follows. `text` is the sentence to show as-is (in the gateway display language):

```json
{ "ok": false, "reason": "project-deleted", "projectId": "…", "text": "…" }
```

If `message` calls a bundled skill the owner turned off as `/name`, `chat.send` does not run and answers as follows. No model is used, and `text` is the sentence to show, with the command that turns the skill on:

```json
{ "ok": false, "reason": "skill-turned-off", "name": "…", "text": "…" }
```

An `agent` event goes once to each of: the connection that submitted the run, the connections that opened the run's session key, and the connections whose session key points at the run's conversation (`sessionId`) right now — so a run no connection submitted (such as your own Telegram 1:1) still reaches the connections showing the same conversation. Late events of a run that already ended are not sent.

The payload of each `agent` event has `runId`, `sessionId`, `sessionKey`, `at` (timestamp), `stream` (event kind), and `data`. The fields in the table are inside `data`:

| `stream` | Meaning | Main fields |
|----------|---------|-------------|
| `lifecycle` | Attempt phase | `phase`: `accepted` (`sessionId`) · `attempt.start` · `attempt.error` (`message`) — all carry `attempt` and `model` |
| `run.started` | Run started | `input` (the user message this run answers, when present) · `channel` (the channel of the seat that started the run — `cli`, `telegram` — when present) |
| `assistant` | The completed answer of one attempt | `attempt`, `model`, `text`, `lastTextStart?` (for an answer written over several tool turns, the character offset in `text` where the last turn's text starts — absent when the answer is one piece) |
| `chunk` | A piece of answer text (streaming) | `delta` |
| `thinking` | A piece of the reasoning process | `delta` |
| `tool.start` | Tool call started | `toolUseId`, `toolName`, `args` |
| `tool.done` | Tool call finished | `toolUseId`, `result`, `isError` |
| `compaction` | Context compaction | `trigger`, `summary` (when present) |
| `notice` | A notice from the system | `kind`, `message`, `severity` (`info`, `warning` — `warning` when absent), optional `toolResultText` (the lines where a tool result states the same fact — a client that also shows tool results can drop the duplicate), optional `skillDraft: { name }` (with `kind: "skill.draft"`, the name of the skill draft just saved) |
| `run.completed` | Finished normally | `attempt`, `model`, `substituted` (`true`, only when a model other than the intended one answered), `sessionTotalInput`, `sessionTotalOutput`, `sessionTotalCacheRead`, `sessionTotalCacheWrite` (when present), `contextOccupiedTokens` (when present) |
| `run.failed` | Finished with an error | `message`, `errorKind` (optional — the kind of model call failure the run ended on; the values are the `FailoverReason` column in [09-troubleshooting.md](09-troubleshooting.md). Expect values you do not know), `toolsUsed` (optional — whether the run called any tool; `true` when that is not certain) |
| `run.aborted` | Aborted | `reason` (when present) |

Ignore an unknown `stream` — this rule exists so that existing clients do not break when the server adds a new kind.

After a terminal event (`run.completed`, `run.failed`, `run.aborted`), no more events arrive for that `runId`.

**Several windows of one session.** The events of a run submitted over a connection, and its approval requests (`confirm`), go to every window that has the run's session open (the submitting window included). An approval request goes to each window with the same `requestId` and **the first answer wins** — the other windows get a `permissionSettled` event (`payload`: `requestId`) and close that dialog, and an answer arriving later is dropped silently. When nobody answers within 120 seconds and the request is denied by timeout, every window still open gets the same `permissionSettled` and closes the dialog. The optional `payload.reason` (`answered` | `timeout`) says why it closed — the CLI shows a timeout line for `timeout`, and the "answered in another window" line when it is absent or unknown. When a window closes, its wait ends as "unavailable"; if every window closes, the usual 120-second timeout denies the request.

An approval request is a req frame the server sends — `{ "type": "req", "method": "confirm", "id": "<requestId>", "params": { "command": "…", … } }`. The client answers with the same `id`, like `{ "type": "res", "id": "<requestId>", "payload": { "allowed": true, "scope": "once" } }`. `scope` is one of the values in `params.scopes`; `allowed: true` without a `scope` is read as `once`, and an unknown `scope` is treated as a denial. With no answer, the request is denied after 120 seconds.

The `params` of `confirm`:

| Field | Description |
|-------|-------------|
| `command` | Always present. A one-line summary (the full command for bash) — a client that does not know the fields below can show just this |
| `toolName` | The tool that asked for approval |
| `kind` | `path` (a path outside the project) · `bash` · `profile` (user profile change) · `cron` (schedule registration) · `rollback` (undoing a suspicious write) · `project` (an agent creating or deleting a project) · `browser` (opening a site in the browser) · `browser-action` (pressing, submitting or typing in a logged-in window) · `web-address` (opening an address that first appeared after web text was read) |
| `mode` | `read` · `write` · `delete` — the strongest of the accesses |
| `paths` | Only when `kind` is `path` or `bash` (the other kinds have no paths, so the field is absent). `[{ path, mode, basis? }]` — the requested paths. `basis: "presumed"` means a bash write that the command's words alone cannot confirm; absent or `"clear"` means a certain access |
| `scopes` | The answers that can be chosen — `once` · `session` · `persistent` · `session-folder` · `persistent-folder` · `session-read` · `persistent-read` · `session-domain` · `persistent-domain` (the `*-read` answers approve the requested paths for reading only — they come in place of the session and permanent write answers on a presumed write. The `*-domain` answers come only when `browser.domain` (`kind: "browser"`) or `webAddress.domain` (`kind: "web-address"`) is present, and approve every host under that domain) |
| `folder` | Optional. The folder a `*-folder` answer would open — present only when `scopes` holds such an answer |
| `change` | Optional, `kind: "profile"` — `{ remove?, add? }` |
| `cron` | Optional, `kind: "cron"` — `{ project, schedule, watch?, prompt, purpose, action? }` |
| `rollback` | Optional, `kind: "rollback"` — `{ project, file, sources, lines, changedSince }` |
| `project` | Optional, `kind: "project"` — `{ action, name, purpose?, archiveDir? }` (`action`: `create` · `delete`; no paths, `once` is the only answer) |
| `browser` | Optional, `kind: "browser"` — `{ site, window, domain?, purpose? }` (`window`: `anonymous` · `logged-in`; `purpose: "schedule"` asks whether to always allow the site so a saved schedule can open it — `scopes` then holds only lasting answers) |
| `browserAction` | Optional, `kind: "browser-action"` — `{ site, windowSite?, action, element: { kind, label }, text?, state?, why? }` (`site` is the site the element belongs to; `windowSite` comes only when the element is in a frame inside a page of another site, and is the site open in the window — show both. `action`: `click` · `type` · `submit`; `text` is the whole text to type; `state` comes only for a press on a radio, checkbox, switch or toggle button and is its current state, `on` · `off` · `mixed`; `why` is why a press is asked again although presses on this site were allowed for "this session" — `danger-word` (the label holds a risky word) · `no-text` (the label has nothing to read) · `obscured` (the label is written in a way that hides what it says) · `marked` (the agent marked the press as leaving something on the site); ignore unknown values. The answers offered are in `scopes` — only `once` and `session`, never a permanent one) |
| `webAddress` | Optional, `kind: "web-address"` — `{ site, addresses, from, domain?, command?, purpose? }` (`addresses` are the whole addresses, `from` is where they came from — `page` (web text that was read) · `agent` (made by the agent) · `redirect` (the site being opened sent it there), `command` comes only for a shell command, and `purpose: "schedule"` means the window asks about saving a schedule, not opening. Without `domain`, the domain answers are dropped from `scopes`) |

Ignore fields and values you do not know. If a detail object has the wrong shape, drop it and draw the window from `command` — the server always fills `command`. What each window means is in the user guides (folder approval [10-folder-access.md](10-folder-access.md) · schedules [11-cron.md](11-cron.md) · skills [06-skills.md](06-skills.md)).

When `sessions.reset` or `sessions.resume` succeeds, the session's **other windows** (not the requesting connection) get a `sessionSwitched` event — `payload`: `sessionKey` · `kind` (`cleared` = new conversation, `resumed` = back to a closed one) · `messages` (only for `resumed`, the same record as `messages` in the `sessions.resume` response) · `newerLines` (only for `resumed`, and only when a newer build wrote lines). Drop an unknown `kind` or a malformed frame.

---

### `skill.new`

Used by the CLI's `/skills new <name> [purpose]`. This method is registered only when the Gateway is assembled to be able to write the skill-draft sentence — call it only when `skill.new` is in `features.methods` of `hello-ok`; otherwise it answers `unknown method`. It puts the user turn "draft the skill `<name>` from this conversation" into the session and runs it.
The Gateway writes the sentence: it names a tool, and only the Gateway knows the name the session's model calls that tool by.

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key |
| `name` | ✅ | The skill name to draft (an empty or whitespace-only string is rejected) |
| `purpose` | — | What the user wrote about the skill (string). Only the ends are trimmed; it goes after the instruction, unchanged, at the very end of the turn. Absent or whitespace-only: the draft is asked for by name alone. A Gateway of an earlier release that does not know this field ignores it without an error |

```json
{ "type": "req", "id": "7", "method": "skill.new",
  "params": { "sessionKey": "project:daily:cli:main", "name": "deploy-check", "purpose": "a skill that runs health checks before a deploy" } }
```

The response and events are those of [`chat.send`](#chatsend) (accepted → final, `agent` events, `project-deleted` for a deleted project). The run uses the default model and is not blocked with `default-model-mismatch`.

---

### `chat.abort`

Aborts the run in progress in the conversation that session shows now — whether it was started by `chat.send` or by another seat on the same conversation (for example Telegram 1:1). Runs queued behind it are left alone.

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key |
| `reason` | — | The abort reason (string) |

```json
{ "type": "req", "id": "7", "method": "chat.abort",
  "params": { "sessionKey": "project:daily:cli:main" } }
// response: { "aborted": true, "runId": "run-abc" }  (if no run is in progress: { "aborted": false, "runId": null })
```

---

### `chat.inject`

Injects a message directly into the session transcript (no agent run).
Use it for context manipulation or testing.
If a run is in progress in that conversation, the message is written after that run and the runs queued behind it finish; the response does not wait for that.

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key |
| `role` | ✅ | `"user"` or `"assistant"` |
| `content` | ✅ | The text to inject (an empty or whitespace-only string is rejected) |

Response: `{ "injected": true, "sessionKey": "…" }`

---

### `models.list`

Returns the list of LLM models currently registered on the server.

```json
{ "type": "req", "id": "8", "method": "models.list" }

// response
{ "ok": true, "payload": {
  "models": [
    { "profileId": "claude-sonnet-5", "provider": "anthropic",
      "model": "claude-sonnet-5", "isDefault": true, "contextWindow": 1000000 },
    { "profileId": "gpt-4o", "provider": "openai",
      "model": "gpt-4o", "isDefault": false }
  ],
  "defaultModelMismatch": { "matched": true }
}}
```

`contextWindow` (the input-token limit) is present only when it is known. If the saved `defaultModel` is not in the list,
`defaultModelMismatch` is `{ "matched": false, "savedProfileId": "…", "fallbackProfileId": "…" }`,
and `fallbackProfileId` and `isDefault` point at the model a run actually uses: the first model in the list (the cheapest one).

Only models of providers that have an API key and of local model servers that are running are included in the list.

Of the `anthropic` models, only the two newest versions of each of haiku, sonnet, and opus are included. The default model and models named in the config (`providers.<id>.models`, `models.fallbacks`) are always included. An older model left out here can still be set with `model.set`. The `profiles` in the `default-model-mismatch` answer of `chat.send` follow the same rule.

The optional param `{ "refreshLocal": true }` makes the server fetch the lists of all switched-on providers again before answering — despite its name, remote providers are included. If everything was fetched less than 5 minutes ago, only the local model servers (`ollama`, `lmstudio`, `vllm`) are fetched again. A provider that is down or slow keeps its previous list. Without the param, only the cache is read.

---

### `model.set`

Switches the default model and persists it to `~/.sponge/config/sponge.config.json`.
The CLI REPL's `/model` picker uses this RPC internally.

| Field | Required | Description |
|-------|:--------:|-------------|
| `profileId` | ✅ | A profileId returned by `models.list` |

```json
{ "type": "req", "id": "9", "method": "model.set",
  "params": { "profileId": "gpt-4o" } }

// response
{ "ok": true, "payload": {
  "profileId": "gpt-4o",
  "model": "gpt-4o",
  "provider": "openai"
}}
```

If the config file was written by a newer sponge or is broken, nothing is saved and the request is refused with `CONFIG_WRITE_REFUSED`. Its `message` is the reason sentence in the configured language, so the CLI shows it as is. A `profileId` not in the list gets `INVALID_REQUEST`.

---

### `agent.identity.get`

Returns the agent profile (name, avatar, emoji). It reads the config file on every call, so edited values
take effect without a restart. Writes are done with the `agents.*` methods below or by editing the config file directly
(for how to configure it: [08-agent-identity.md](08-agent-identity.md)).

| Field | Required | Description |
|-------|:--------:|-------------|
| `agentId` | — | The agent ID to look up |
| `sessionKey` | — | Extracts the agentId from the sessionKey |

```json
// look up by agentId
{ "method": "agent.identity.get", "params": { "agentId": "main" } }

// look up by sessionKey (uses the projectId in project:<projectId>:... as the agentId)
{ "method": "agent.identity.get", "params": { "sessionKey": "project:support:tg:123" } }

// neither given → the default agentId "main" is used
{ "method": "agent.identity.get", "params": {} }
```

Response:
```json
{
  "agentId": "main",
  "name": "My Assistant",
  "avatar": "🤖",
  "emoji": "🤖"
}
```

If there is no profile or a field is empty, `name` is the agentId and `avatar` is `"A"`; `emoji` is included only when it is set.

---

### `agents.list` · `agents.create` · `agents.update` · `agents.delete`

Read and write agent profiles (`agents.list[]` in `~/.sponge/config/sponge.config.json`).
This is the same file that `agent.identity.get` reads.

| Method | params | Response |
|--------|--------|----------|
| `agents.list` | none | `{ "agents": [profile…] }` |
| `agents.create` | `agentId` (required) + profile fields | The created profile. An error if the `agentId` already exists |
| `agents.update` | `agentId` (required) + fields to change | The updated profile. An error if the `agentId` does not exist |
| `agents.delete` | `agentId` (required) | `{ "ok": true, "id": "<agentId>" }`. An error if the `agentId` does not exist |

A profile is made of `id` (= `agentId`) and the optional field `identity` (`name`, `avatar`, `emoji`), and each profile in a response carries its `id`. The only field you can send in a request is `identity`; any other field is rejected.
`agents.update` overwrites per top-level field — sending `identity` replaces that whole object, so also send the `avatar` and `emoji` you are not changing.
If `agents.list` in the file has even one malformed entry (an unknown key, an empty `name`, and so on), `agents.create`, `agents.update`, and `agents.delete` refuse with an error and leave the file untouched — the error message and `details.invalidEntries` say which entry (a location such as `agents.list[1]`, plus its `id` when present) is wrong and why, so fix the file and call again. `agents.list` skips such entries and shows the rest.

```json
{ "type": "req", "id": "9", "method": "agents.create",
  "params": { "agentId": "helper", "identity": { "name": "Helper", "emoji": "🛠" } } }
```

---

### `send`

Pushes a message from the server to an external channel (Telegram and so on). Use it to send a notification directly, without an agent run.

| Field | Required | Description |
|-------|:--------:|-------------|
| `to` | ✅ | The recipient ID (for example, a Telegram chatId) |
| `message` | ✅ | The message text to send (an empty or whitespace-only string is rejected) |
| `idempotencyKey` | ✅ | A key that prevents duplicate sends |
| `channel` | — | The channel name (default: `"telegram"`) |
| `sessionKey` | — | If given, the message is mirrored into the transcript |

```json
{
  "type": "req",
  "id": "notify-1",
  "method": "send",
  "params": {
    "to": "987654321",
    "message": "The job is complete!",
    "idempotencyKey": "job-complete-2026-03-28",
    "channel": "telegram",
    "sessionKey": "project:daily:tg:987654321"
  }
}
```

If `sessionKey` is also given, the message is mirrored into that session's transcript as an assistant message.

Response: `{ "runId": "<idempotencyKey>", "channel": "telegram" }`. Calling again with the same `idempotencyKey` does not send again and returns the first response (if a send is still in progress, it waits for that result). This record lives only in Gateway memory and disappears on restart; a finished send is remembered for 10 minutes (the latest 1000 at most). A failed send is not recorded, so calling again with the same `idempotencyKey` really sends again. If the send succeeds but only the transcript mirror fails, the message has already gone out, so it is recorded as a success (with a `gateway.send.mirror_failed` warning in the Gateway log).
`channel` must be a channel actually enabled on the Gateway (a name that is not a channel type gives `unknown channel type "…"`, one that is not enabled gives `channel "…" not available`), and `"webchat"` is rejected (use `chat.send`).

---

### `usage.get`

Returns the token usage aggregates.

```json
{ "type": "req", "id": "10", "method": "usage.get" }

// response
{ "ok": true, "payload": {
  "aggregates": [
    { "sessionKey": "project:daily:cli:main", "model": "claude-sonnet-5",
      "totalInputTokens": 70000, "totalOutputTokens": 5120,
      "totalCacheReadTokens": 12000, "totalCacheWriteTokens": 1000,
      "sampleCount": 9, "lastRecordedAt": 1711234567890 }
  ],
  "total": { "input": 12345, "output": 6789 },
  "ttft": [
    { "provider": "anthropic", "model": "claude-sonnet-5", "granularity": "…",
      "sampleCount": 9, "totalMs": 9000, "minMs": 400, "maxMs": 2100, "averageMs": 1000 }
  ]
}}
```

These are cumulative values for **all sessions** since the Gateway started. Entries are split by session key (`sessionKey`) and model,
and the CLI's `/usage` picks only the entries that match the current session key. `ttft` aggregates the time to first token per provider,
and `granularity` is the measurement unit (claudecode measures per message block rather than per token, so the values cannot be compared directly).

---

### `systemJobs.usage`

Returns what sponge's own work (distillation, structure review, …) used over the last 7 and 30 days, **all projects and the global jobs together**. The third chapter of the CLI's `/usage` uses it.

```json
{ "type": "req", "id": "11", "method": "systemJobs.usage" }

// response
{ "ok": true, "payload": {
  "periods": [
    { "days": 7, "runs": 3, "llmCalls": 2, "tokens": 1234 },
    { "days": 30, "runs": 9, "llmCalls": 6, "tokens": 5678 }
  ]
}}
```

A run counts in a period by when it **started**. `tokens` is input, output, and cache tokens together. If the run history cannot be read, `payload` is `{ "error": { "message": "…" } }`.
---

### `sessions.list`

Lists all sessions. You can filter to the sessions of one project with `projectId` (optional).

```json
{ "type": "req", "id": "11", "method": "sessions.list",
  "params": { "projectId": "daily" } }
// response: { "sessions": [ … ] }
```

---

### `sessions.preview`

Previews a session's most recent messages.

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key to retrieve |
| `limit` | — | Number of messages (default: 20) |

Response: `{ "messages": [ … ] }` — each line has the same shape as a `chat.history` conversation line (tool call lines are left out).

---

### `sessions.reset`

Starts the session over — it keeps the `sessionKey`, issues only a new `sessionId`, and switches to a new transcript
file. **The previous conversation's record, statistics (`totalRuns`, tokens), `label`, and `tags` stay in the old conversation's entry** (you can go back to it through `sessions.history`), and this session key now points to a new conversation with zero statistics and no label.
What is erased is this seat's conversation context, not the session key (for full deletion, use `sessions.delete`).

A run that this seat started is **aborted and its partial result is discarded** — so a late answer does not attach to the new conversation. A run started by another seat on the same conversation (for example Telegram 1:1) keeps going. The CLI's `/clear` uses this RPC.

```json
{ "type": "req", "id": "12", "method": "sessions.reset",
  "params": { "sessionKey": "project:daily:cli:main" } }
// response: { "ok": true }
```

Anything allowed for **this session** in the folder-approval prompt, and a `/bypass` turned on for it, also end with it (permanent approvals stay). `sessions.delete` does the same.

---

### `sessions.history`

Returns every conversation the `sessionKey` seat can pick (the list `/resume` shows) — there is no cap on the count. Besides the conversations closed with `sessions.reset`, it includes the conversation currently shown and your own conversations started on other channels; a conversation with no turns is left out except the current one. An empty array when there is nothing to pick. An item's `preview` is a shortened first user line of that conversation (the kickoff instruction sponge sends right after `/project new` is skipped, so it can be an empty string when nothing was typed after it), and the optional fields `channel` (the channel of the seat that started it), `current` (the conversation shown now), and `closed` (a closed conversation) come with it. Ignore fields you do not know.

```json
{ "type": "req", "id": "14", "method": "sessions.history",
  "params": { "sessionKey": "project:daily:cli:main" } }
// response: { "sessions": [ { "sessionId": "…", "closedAt": "2026-10-19T03:00:00.000Z", "preview": "…" } ] }
```

---

### `sessions.resume`

Goes back to one closed conversation — the current conversation joins the list and only the `sessionId` is swapped for the chosen one. It is not a session end, so it does not abort a run and does not touch folder approvals or bypass. On the next run the runtime rereads that conversation's record. `messages` in the response is the last 10 turns (tool calls included), for redrawing the screen. If lines a newer build wrote were skipped when reading that conversation's record, the response also carries `newerLines` (an integer of 1 or more: how many lines were skipped) — read it as 0 when absent. The same count rides on `sessionSwitched` (`resumed`) and as `recentNewerLines` on `session.init`.

A failure is `ok:false` with a `reason`, not an error: `busy` (the session has an unfinished run) or `not_found` (a `sessionId` that is not in the list, or the conversation this seat already shows).

```json
{ "type": "req", "id": "15", "method": "sessions.resume",
  "params": { "sessionKey": "project:daily:cli:main", "sessionId": "…" } }
// response: { "ok": true, "messages": [ … ], "newerLines": 2 }   or   { "ok": false, "reason": "busy" }
```

---

### `sessions.delete`

Deletes the session file completely. A run this seat started is aborted, the same as with `sessions.reset`; a run started by another seat on the same conversation keeps going.

```json
{ "type": "req", "id": "13", "method": "sessions.delete",
  "params": { "sessionKey": "project:daily:cli:main" } }
// response: { "ok": true }
```

---

### `sessions.patch`

Edits session metadata. Only `label` (a string) and `tags` (an array of strings) can be edited, and at least one of them is required.

```json
{ "type": "req", "id": "13", "method": "sessions.patch",
  "params": { "sessionKey": "project:daily:cli:main", "label": "deployment check", "tags": ["ops"] } }
```

Response: the updated session. For an unknown `sessionKey`, `INVALID_REQUEST` (`unknown sessionKey`).

---

### `sessions.compact`

Compacts a session manually. It happens **in place on the same sessionKey** — it replaces that session's in-memory transcript,
using the AI summary as a user→assistant pair. Because the key does not change,
the caller does not need to switch sessions, and the compacted state is kept even after reconnecting.

```json
{ "type": "req", "id": "14", "method": "sessions.compact",
  "params": { "sessionKey": "project:daily:cli:main" } }
// response: { "ok": true, "compacted": true, "summary": "..." }
```

- If there is nothing to compact or the context already fits in the window, the answer is `{ "ok": true, "compacted": false, "reason": "…" }` — not a failure.
- If the summary is empty, compaction is not configured, or the session changed during compaction, the answer is `{ "ok": false, "reason": "…" }` — erasing without anything to replace it would be a pure loss, so the original is preserved.
- Compaction runs in the conversation's queue, **after a run already in progress there** (from any channel), so that run's lines are summarized instead of lost. The answer can then take as long as that run. When it waited, any of the three answers carries `notice` — one line saying so, in the gateway's language (the CLI shows it before the result).
- The on-disk jsonl transcript is not touched (it is append-only, for audit and debugging). The summary pair is
  appended to the file and becomes the compaction boundary marker.
- Automatic compaction (when the context reaches 80%, or an answer is cut off because it filled up) is done by the server without any RPC, and the client is notified with
  `stream: "compaction"` in an `agent` event.

---

### `context.set` · `context.list` · `context.clear`

Manage session-scoped temporary notes (the CLI's `/context`). A note is valid only in that session.

`context.*` (including `context.inspect` below) answers invalid parameters not with an error frame but with `{ "error": { "message": "…" } }` in a successful response — check `payload.error`.

| Method | params | Response |
|--------|--------|----------|
| `context.set` | `sessionKey`, `key`, `value` (all strings, required) | `{ "ok": true, "entries": […] }` — if rejected, `{ "error": { "message": "…" } }` |
| `context.list` | `sessionKey` | `{ "entries": […] }` |
| `context.clear` | `sessionKey` | `{ "ok": true }` |

---

### `context.inspect`

Returns a measurement of how much of the context window each section of a session occupies (the context chapter of the CLI's `/usage`).
It does not return the body text; it contains only section names and integers (token estimates).

| Field | Required | Description |
|-------|:--------:|-------------|
| `sessionKey` | ✅ | The session key (cannot be an empty string) |

Response:

| Field | Description |
|-------|-------------|
| `sessionKey` | The normalized session key |
| `trust` | `{ reach, trust }` — `reach`: `owner-only`, `third-party`; `trust`: `live-owner`, `deferred-owner`, `third-party`. A session with no run yet gets the narrowest value (`third-party`) |
| `toolCount` | Number of tools given to this session |
| `messageCount` | Number of messages in the conversation history |
| `sections` | `[{ id, group, label, tokens, percentOfTotal }]` — `group`: `stable`, `variable`, `tools`, `history`; `percentOfTotal` is 0–100 |
| `totalTokens` | Sum of the sections |
| `windowTokens` | Context window size of the model used last — `0` means unknown |
| `percentOfWindow` | Share of the window taken by `totalTokens` (0–100; 0 when `windowTokens` is 0) |

---

### `project.list`

Returns the list of registered projects and the current binding.

```json
{ "type": "req", "id": "15", "method": "project.list" }
```
Response: `{ "projects": ["daily", "stocks"], "current": "daily", "archiveDir": "<archive folder>", "text": "…" }` — `current` is the project bound to `channelKey` (optional, default `cli:default`), or `null` if none. When `channelKey` is a window key (`cli:w-…`), it is the project that window currently shows. `archiveDir` is the actual folder a deleted project is moved into (shown by the CLI delete confirmation). `entries` has one row per project — `name`, `current` (whether it is the project this `channelKey` is bound to), `description?`, `lastActiveAt?` (ISO time), `scheduledJobs` (the number of schedules), `deletable`, and `deleteRefusal?` (when `deletable` is `false`: `in-use` — the project this request uses; `open-elsewhere` — another CLI window has it open). Ignore fields you do not know.

---

### `project.current`

Returns the project bound to the chat room (channelKey, default `cli:default`) and its sessionKey.

Response: `{ "current": "daily", "sessionKey": "project:daily:cli:main", "text": "…" }` — with no binding, `current` and `sessionKey` are `null`.

---

### `project.use`

Switches the binding. The conversation continues with the `sessionKey` in the response.

| Field | Required | Description |
|-------|:--------:|-------------|
| `name` | ✅ | The name of the project to switch to |
| `channelKey` | — | The chat-room key (default `cli:default`). Only CLI binding keys are accepted — keys of other channels (for example, Telegram) are rejected. Switching with a window key also changes the project a new window opens (`cli:default`) |

Response: `{ "ok": true, "current": "<name>", "sessionKey": "project:<name>:cli:main", "text": "…" }`

---

### `project.new`

Creates a project and binds it immediately.

| Field | Required | Description |
|-------|:--------:|-------------|
| `name` | ✅ | The project name (lowercase letters and digits, single `_` between them, at most 64 characters) |
| `channelKey` | — | The chat-room key (default `cli:default`). Only CLI binding keys are accepted |
| `tone` | — | The tone setting in the project manifest |
| `purpose` | — | What the project does — goes into the Identity section of `PROJECT.md`. Left empty when absent |

```json
{ "type": "req", "id": "16", "method": "project.new",
  "params": { "name": "my_project" } }
// response: { "ok": true, "current": "my_project", "sessionKey": "project:my_project:cli:main", "text": "…", "kickoff": "…" }
```

After creation, `channelKey` is **bound to this project immediately**, so a separate `project.use` is not needed.
`kickoff` is the new project's first-run message — a client that holds the conversation sends it with `chat.send` on `sessionKey` so the agent drafts the settings. This instruction is never saved into the project's files.

---

### `project.delete`

Deletes a project. It does not erase the folder; it moves it to an archive location.
You cannot delete the project that `channelKey` is currently bound to, or a project another connected CLI window has open — you must first switch with `project.use` or close that window,
and a name that does not exist or a project that is in use is answered with an error. It also refuses while a run, a user schedule, or a system job (distillation and so on) is running in that project — call again after it ends.

| Field | Required | Description |
|-------|:--------:|-------------|
| `name` | ✅ | The name of the project to delete |
| `confirmed` | ✅ | `true` — says the user confirmed the deletion. When it is absent or any other value, even a project that could be deleted is not deleted and the request is answered with an error |
| `channelKey` | — | The chat-room key (default `cli:default`) |

Response: `{ "ok": true, "deleted": "<name>", "archivedTo": "<archive path>", "text": "…" }` (`archivedTo` only when present)

A successful response of `project.*`, `grants.*`, and `bypass.*` also carries `text` (a sentence in the configured language) that can be shown to the user as-is.

---

### `structure.show` · `structure.apply` · `structure.reject` · `structure.undo` · `structure.rename`

View, apply, reject, and undo the pending proposal of the weekly structure review (the RPC behind the `/structure` command). Only the owner's CLI session key is accepted, and the project is determined from the key. Every response is a single field, `{ "text": "…" }`.

| Method | Parameters | Description |
|--------|------------|-------------|
| `structure.show` | `sessionKey` | Shows the pending plan |
| `structure.apply` | `sessionKey`, `numbers` (optional, an array of item numbers) | Applies the plan you reviewed — if `numbers` is given, only those items |
| `structure.reject` | `sessionKey` | Rejects the proposal |
| `structure.undo` | `sessionKey` | Undoes the last application |
| `structure.rename` | `sessionKey`, `number` (the item number), `to` (the new path) | Changes where that move goes, before applying — nothing is moved |

---

### `browser.login` · `browser.clear` · `browser.history`

Open the project browser's login window, erase its login state, and show its visit history (the RPC of the `/browser` command). Like `structure.*`, only the owner's CLI session key is accepted and the project comes from the key. No approval dialog appears.

| Method | Parameters | Response |
|--------|------------|----------|
| `browser.login` | `sessionKey`, `url` (a non-empty string) | `{ "host": "…", "text": "…" }` — this machine and private networks get `INVALID_REQUEST` |
| `browser.clear` | `sessionKey` | `{ "text": "…" }` |
| `browser.history` | `sessionKey` | `{ "text": "…" }` — the project's latest 30 visit lines, newest first |

---

### `grants.list` · `grants.revoke`

View and release folder approvals outside the project and browser site and web address approvals (`/grants`). There is no method that **creates** an approval — approvals come only from the approval prompt.

| Method | params | Response |
|--------|--------|----------|
| `grants.list` | `sessionKey` (required) | `{ "grants": [ … ], "text": "…" }` — a folder row is `{ "n", "path", "mode", "scope", "applied", "reason"? }` (with `applied: false`, `reason` is `stale` or `sealed`); a site row is `{ "n", "kind": "browser", "site", "domain", "window", "scope", "press"?, "applied": true }` (`domain` is a boolean: whether every host under the site is approved; `press: true` marks a row that lets presses in the logged-in window go unasked for this session — always `scope: "session"` and `window: "logged-in"`), and a web address row is `{ "n", "kind": "web", "site", "domain", "scope", "applied": true }` (it opens the site for `web_fetch`, the shell and schedules, never the browser). `scope` is `persistent` (permanent) or `session` (this session), and permanent ones come first among the folder rows. Site rows and web address rows are numbered after every folder row |
| `grants.revoke` | `sessionKey` (required), `n` (required, a positive integer starting at 1 — the number from `grants.list`) | `{ "revoked": { … }, "text": "…" }` |

A number that does not exist, or a failure to save, is answered with `INVALID_REQUEST`.

---

### `bypass.get` · `bypass.set`

View and change a session's bypass state (skipping the outside-folder approval, `/bypass`).

| Method | params | Response |
|--------|--------|----------|
| `bypass.get` | `sessionKey` (required) | `{ "on": true\|false, "text": "…" }` |
| `bypass.set` | `sessionKey` (required), `on` (required, boolean) | `{ "on": true\|false, "text": "…" }` |

Turning it on (`on: true`) is accepted only for a **CLI (WS) session key** that the server saw itself. It cannot be turned on with a Telegram session key, and a session the server does not know is also rejected.
When it is not allowed, the answer is `FORBIDDEN` or `INVALID_REQUEST`.

---

### `config.get`

Returns the entire current content of `sponge.config.json`. **Any API key or bot token still in the file comes out exactly as it is**, so call it only from an authenticated (or loopback) connection. Values stored with `sponge setup` or `sponge secret` are not in the config file, so they are not here either.
If the file does not exist or cannot be read, it returns an empty object `{}`.

```json
{ "type": "req", "id": "17", "method": "config.get" }
```

---

### `config.patch`

Partially edits the settings and persists them to `sponge.config.json`. **`params` itself is the content to edit** (there is no wrapper field such as `patch`).
The merge follows **JSON Merge Patch (RFC 7396)**.

- An object value is merged recursively — only the fields you pass change, and the other fields of the same object stay as they are.
- Arrays, strings, numbers and booleans replace the whole value (elements inside an array are not merged).
- `null` deletes that key.
- A key you do not pass stays as it is.

The example below sets `historyLimit` to 30, changes only `defaults.model` under `agents` (`agents.list` stays), and deletes the `theme` key.
The response is the entire settings after the merge.

```json
{ "type": "req", "id": "18", "method": "config.patch",
  "params": { "historyLimit": 30, "agents": { "defaults": { "model": "my-model" } }, "theme": null } }
```

The file is saved with permissions that only the owner can read and write (0600). If the config file is broken (a JSON syntax error), it is not overwritten and the call answers with an error.

---

### `skills.status`

Returns the list of **loaded skills** — those that passed the activation conditions (required binaries and environment variables). Skills that did not pass the conditions do not appear in the list.

```json
{ "type": "req", "id": "19", "method": "skills.status" }
// response: { "total": 1, "skills": [{ "name": "github", "description": "…", "source": "…", "eligible": true }] }
```

---

### `skills.bins`

Returns, for each loaded skill, the required binaries and environment variables that are still missing.

```json
{ "type": "req", "id": "20", "method": "skills.bins" }
// response: { "skills": [{ "name": "github", "missingBins": [], "missingEnvs": [] }] }
```

---

### `skill.list` · `skill.show` · `skill.approve` · `skill.delete` · `skill.trash` · `skill.restore`

Six skill **management** methods. Where `skills.status`/`skills.bins` above query active skills,
these handle creating, reviewing, and promoting drafts (`.pending/`) and restoring from the delete archive (`.trash/`).

This group is registered only when both `skillLoader` and `skillDraftService` are injected into the Gateway assembly —
without it, a call returns `unknown method`.

All of them take `sessionKey` — they act on the skills of the project this key points to. If omitted, the default project's CLI main session is used.
Except for `list` and `trash`, `name` (or `entry` for `restore`) is also required.

```json
{ "type": "req", "id": "21", "method": "skill.list", "params": { "sessionKey": "project:demo:cli:main" } }
// response: { "active": ["github"], "pending": ["deploy-check"],
//             "entries": [{ "name": "github", "tier": "active", "description": "..." },
//                         { "name": "deploy-check", "tier": "pending", "description": "..." }],
//             "needsReapproval": [], "approvalRecordNewer": false,
//             "catalog": [{ "name": "github", "description": "...", "source": "project" }, { "name": "web-access", "description": "...", "source": "bundled" }],
//             "unmet": [{ "name": "release-notes", "source": "user", "missingBins": ["gh"], "missingEnvs": [] }],
//             "builtin": [{ "name": "weather", "description": "...", "enabled": true, "missingBins": [], "missingEnvs": [] }] }
// catalog is every skill the session's model sees — project, shared (shared/skills), and bundled, one per name
// (the project tier wins) and only those that pass gating. source is the tier it was read from (project, user = shared/skills, bundled).
// The CLI's /help skill list and / autocompletion use it, and /skills list and Telegram /skills append the user and bundled ones as read-only lines.
// The other fields cover only the project tier, which /skills manages (approve, delete).
// needsReapproval lists the active skill folders that are off because the approval record has no entry for them.
// Approving (skill.approve) removes them.
// approvalRecordNewer is true when a newer sponge wrote the approval record: then every active skill is off and in
// needsReapproval, and approve, delete and restore are refused — the lists say why instead of offering /skills approve.
// unmet lists the project and shared skills left out of catalog because a required program or environment variable is missing
// (source: project or user). Bundled ones are in builtin. name is the folder name for a project skill and the skill name for a shared
// one; missingBins and missingEnvs hold only the names of what is missing (never values).
// builtin is every bundled skill, whatever its state. enabled is false when the owner turned it off, missingBins and
// missingEnvs name the missing programs and environment variables (never their values), and shadowedBy ("project", "user")
// is the tier whose skill of the same name is used instead.
// When that skill lacks a requirement too, so neither is used, also: "shadowUnmet": { "missingBins": [], "missingEnvs": ["WEATHER_KEY"] }
// entries is for the CLI skill picker. Entries whose frontmatter cannot be read are kept without a description —
// because the user must be able to view even a broken draft with show. The active/pending arrays are kept for the text list.
// Every list call lazily sweeps expired (TTL 7 days) .pending drafts — no separate cleanup command is needed.

{ "type": "req", "id": "22", "method": "skill.show",
  "params": { "sessionKey": "...", "name": "deploy-check" } }
// response: { "name": "deploy-check", "content": "---\nname: deploy-check\n...", "tier": "pending" }
// tier: pending (draft) | active | user (shared) | bundled. The last two are read-only text of skills the list shows.
// For a bundled skill that is not in use (off, or lacking a requirement), or a project or shared skill that lacks a requirement (enabled is then true), also: "unused": { "enabled": false, "missingBins": [], "missingEnvs": [] }

{ "type": "req", "id": "23", "method": "skill.approve",
  "params": { "sessionKey": "...", "name": "deploy-check", "toUser": false } }
// response: { "skillName": "deploy-check" }
// With toUser: true, right after the project activation the skill is also copied to the user tier (~/.sponge/shared/skills/) —
// an explicit promotion so that other projects can use this skill too. It is also possible to apply toUser
// late to an already active skill (no draft needed). The response additionally carries userPromoted?: boolean and
// userPromotionError?: string — the project approval and the user promotion can fail independently
// (for example, a same-name conflict in the user tier), and even if the user promotion fails this request itself is not
// reported as a failure (the project approval is already done).

{ "type": "req", "id": "24", "method": "skill.delete",
  "params": { "sessionKey": "...", "name": "deploy-check" } }
// response: { "skillName": "deploy-check" }   — moved to .trash, recoverable

{ "type": "req", "id": "25", "method": "skill.trash", "params": { "sessionKey": "..." } }
// response: { "entries": ["deploy-check-2026-08-22T10-30-00-000Z"] }

{ "type": "req", "id": "26", "method": "skill.restore",
  "params": { "sessionKey": "...", "entry": "deploy-check-2026-08-22T10-30-00-000Z" } }
// response: { "skillName": "deploy-check" }
// Rejected if a skill with the same name already exists in active (when it was recreated under the same name after deletion) —
// it never overwrites silently.
```

`skill.approve` is **the only path by which a draft becomes an active skill**. At approval time the body
must pass the injection scan, which is the same check the skill loader uses. The `toUser` promotion
**scans again**, separately from the project approval — at the point where the exposure widens from one project to all of them,
there is no reason to skip the check.
The `skill_create` and `skill_update` tools the model uses can write only to `.pending/`,
and because the loader does not scan dot-prefixed directories, a draft without approval cannot enter the catalog.

#### `skill.setEnabled`

Turns one bundled skill on or off. It is saved in `skills.disabled` in the config file and applies to every project from the next turn, without a restart.

```json
{ "type": "req", "id": "28", "method": "skill.setEnabled",
  "params": { "sessionKey": "...", "name": "weather", "enabled": false } }
// response: { "name": "weather", "description": "...", "enabled": false, "missingBins": [], "missingEnvs": [], "changed": true }
// The same shape as a builtin item of skill.list, plus changed — false when it was already in that state.
// enabled must be a boolean, and a name that is not a bundled skill is rejected. If the config file is corrupt or was
// written by a newer sponge, nothing is saved and an error is returned.
```

**No tool corresponding to delete or restore is given to the model** — both are exclusive to this RPC (the human's
`/skills delete` and `/skills restore`).

---

### `health`

Returns system health — uptime in seconds (`uptime`), Node version (`nodeVersion`), memory in MB (`memoryMb`), the number of stored sessions (`activeSessions` — despite the name, not the sessions running now but the total stored across all projects), the names of registered providers (`registeredProviders`), session lane state (`lanes`), the log file write failure count (`logWriteErrors`), and per-channel inbound connection state (`channels`).

```json
{ "type": "req", "id": "27", "method": "health" }

// response payload: { "uptime": 120, "nodeVersion": "v22.12.0", "memoryMb": 180,
//                     "activeSessions": 1, "registeredProviders": ["anthropic"],
//                     "lanes": { "running": 1, "queued": 2, "maxQueued": 2 } }
```

`lanes` carries **counts only** for the per-session run lanes (one session runs one turn at a time; the rest wait their turn) — it never names a session (no session key).

| Field | Description |
|-------|-------------|
| `lanes.running` | Sessions running a turn right now |
| `lanes.queued` | Tasks waiting their turn across all sessions (the running one is not counted) |
| `lanes.maxQueued` | Largest number of waiting tasks in one session — if `running` stays put while this keeps growing, one session's turn is not ending and later messages are piling up behind it |

`logWriteErrors` is the number of failed writes to the Gateway's own log file (`gateway.log`) since it started. A failed log write does not stop a run, so when the disk fills or permissions block writes and the log stops growing, this count is the only sign. It is absent when the Gateway's log sink is not a file (test assemblies).

`channels` is keyed by channel name and holds only channels that report an inbound connection state (currently Telegram). When no channel reports, it is an empty object `{}`.

```json
// "channels": { "telegram": { "polling": "restarting", "restarts": 2, "lastError": "409: Conflict" } }
```

| Field | Description |
|-------|-------------|
| `channels.<name>.polling` | `starting` · `running` (receiving) · `restarting` (backing off after a failure, then retrying) · `failed` (gave up after the restart limit — needs a human) · `stopped` (shut down normally) |
| `channels.<name>.restarts` | Number of restarts so far |
| `channels.<name>.lastError` | Last failure message (only when present) |

---

### `status`

Returns a system status summary (uptime in seconds, the number of stored sessions (`activeSessions` — the same value as in `health`), the default model, pid, and the reasons the Gateway stays resident).

```json
{ "type": "req", "id": "28", "method": "status" }
```

```json
{ "type": "res", "id": "28", "ok": true,
  "payload": { "ok": true, "uptime": 120, "activeSessions": 0, "defaultModel": "claude-sonnet-5",
               "pid": 4321, "keepAlive": [ { "kind": "cron", "jobs": 2 } ] } }
```

| Field | Description |
|-------|-------------|
| `pid` | The Gateway process ID |
| `keepAlive` | An array of reasons the Gateway stays alive after the last CLI connection closes. If the array is empty, the Gateway shuts itself down the moment the connections close |
| `build` | Optional field: the Gateway's build identity (the same value as `server.version` in `hello-ok`). A release carries its package version; a source checkout carries the version, the last commit that changed the files that run (code, runtime resources, guide documents, dependency declarations), and a fingerprint of uncommitted edits to those files. Commits that leave those files alone do not change the value. `sponge chat` and the other commands treat a Gateway whose identity differs from their own as another build, and restart it on the current build when it is idle. A Gateway that could not read its own identity omits it; when the field is absent, builds are not compared and only the protocol number decides |
| `activity` | Optional field: what a replacement would interrupt — unfinished runs (`activeRuns`) and attached authenticated connections (`clients` — connections made with `mode: "probe"` are not counted, so a probe query like `sponge gateway status` does not count itself, while a normal connection that calls it does). Same shape as the `activity` of the [protocol mismatch](#common-error-frames) error |
| `systemJobs` | The state of sponge's own jobs — one item per (job, project): `job` · `projectId` (absent for a global job) · `running` · `lastRunAt` (last success) · `lastResult` (`outcome`, `at`, `reason`) · `consecutiveFailures` · `nextRunAt`. The system job lines of `sponge gateway status` group these into one line per job |
| `logWriteErrors` | Same value as the field of that name in `health`. When above 0, `sponge gateway status` shows a warning line with the log path |
| `channels` | Same value as the field of that name in `health`. When a channel's `polling` is `restarting` or `failed`, `sponge gateway status` and the `sponge chat` connect notice each show a warning line |
| `projectRegistryUnreadable` | Optional field (always `true`), present only while the project list file (`state/projects.json`) cannot be read. Every project's distillation, retention cleanup and missed-notification keeping are stopped then. `sponge gateway status` shows a warning line with the file path. Absent when the file reads |
| `newerFormatFiles` | Optional list, present only when at least one file is kept read-only because of its format (the config file comes first). Checked again on every call. Each entry has `path` (the file path), `kind` (`version` — a newer version; `fields` — fields this version does not know; `older` — an older version that could not be moved forward) and optionally `consequence` (`project_skills_off`: every skill of that project is off). `sponge gateway status` and the lines `sponge chat` prints when it connects show them in the same text as the notice at Gateway start. Absent when there is none |
| `transcriptWriteErrors` | Optional field (an integer of 1 or more): how many conversation-record lines could not be written to disk since the Gateway started. A failed write does not stop the run, so this number is the only sign that records are being lost (a full disk, a permission problem). `sponge gateway status` and `sponge chat` show a warning line with the log path — the log names each file. Absent while nothing was lost |
| `sessionStoreWriteErrors` | Optional field (an integer of 1 or more): how many session-file writes (the conversation list, the seats) failed since start — including writes refused because a broken file could not be moved aside. Those changes live only in memory and are gone after a restart. Shown like `transcriptWriteErrors`; absent while none failed |
| `profileStoreWriteErrors` | Optional field (an integer of 1 or more): how many writes of the model profile state (`profiles.json` — each model's error count and cooldowns) failed since start — including writes refused because the file could not be read. That state lives only in memory and is gone after a restart. Shown like `transcriptWriteErrors`; absent while none failed |
| `notices` | Optional field (a list of one or more `{ "id", "text" }`): the Gateway's health problems, worded as `sponge gateway status` prints them — stores that could not be read, files in a newer format, records that could not be written to disk, and so on. A client that finds this list can show these lines instead of reading the individual fields above one by one; those fields are sent too. Absent when there is no problem |

The `kind` of a `keepAlive` item: `service` (always-on mode — a Gateway started by the service) · `telegram` (the Telegram channel is running) · `cron` (`jobs`: the number of user schedules) · `run` (`runs`: the number of running jobs) · `maintenance` (`jobs`: the number of system jobs running — distillation, structure review, …). `defaultModel` is omitted when there is no default model, or when it cannot be determined because listing the models fails or does not finish within 1 second.
When a system job run starts and ends, the server sends a `systemJobActivity` event to every connected client — `payload`: `job` · `projectId` (absent for a global job) · `status` (`started`, `finished`). It is a different event from the user schedules' `cronActivity`. The CLI status bar shows only its own project's and global jobs.

User schedules are reported with the `cronActivity` event — sent to every connected client, `payload`: `jobId` · `name` · `projectId` (the project the schedule was registered from) · `status` (`running`, `idle`) · `nextRunAtMs` (on `idle`, the next run; absent means nothing is scheduled). `running` is sent when a run is accepted and `idle` **when that run actually ends** (immediately if the session was busy and the run was skipped, or the submission failed). Registering or restoring a schedule sends `idle` with `nextRunAtMs`; deleting it sends `idle` without `nextRunAtMs`. The CLI status bar keeps its own project's schedules one by one: `⟳ schedule running` while any runs, otherwise the earliest run within 10 minutes as `⟳ schedule in Nm`. An event without `projectId` (the project the schedule was registered from is unknown) shows in any project's window.

---

## Error codes

| Code | Description |
|------|-------------|
| `INVALID_REQUEST` | Parameter validation failure, an unsupported channel, an unknown method |
| `UNAVAILABLE` | Internal server error, agent run failure |
| `FORBIDDEN` | A method call from an unauthenticated connection, or an owner command that refuses its target — `bypass.set` (`on: true`), `structure.*` or `browser.*` on a key that is not a CLI session, or `project.use`/`project.new` with a `channelKey` that is not the CLI's |
| `CONFIG_WRITE_REFUSED` | A save refused because of the config file itself (written by a newer sponge, or broken) — `model.set`. `message` is the reason sentence in the configured language, fit to show on screen as is |

### Common error frames

The examples below are shortened: `type` and `id` are left out — a real frame is `{ "type": "res", "id": "<request ID>", "ok": false, "error": … }`.

**Handshake failure** — when the first request after connecting is not `connect`:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "invalid handshake: first request must be connect" } }
```

**Protocol mismatch** — when the server's protocol is not within the `minProtocol`–`maxProtocol` range of `connect`. The connection is closed:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "protocol mismatch",
  "details": { "expectedProtocol": 47, "activity": { "activeRuns": 0, "clients": 0 } } } }
```
`expectedProtocol` is the server's protocol number. `activity` is an optional field in which the server reports the number of unfinished runs (`activeRuns`) and the number of other connections, not counting this one (`clients`) — a rejected connection cannot call `status`, so these are the values for judging whether replacing the server is safe. The shape of this error is fixed regardless of the protocol number, and `activity` is not sent to an unauthenticated connection (a remote connection without a matching token).

**Unknown method** — when you call a method that is not registered (or was left out of the assembly):
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "unknown method: foo" } }
```
Check the list of supported methods in `features.methods` of the `hello-ok` payload — every registered method is advertised.

**Channel not available** — when `send` specifies a channel that is not registered:
```json
{ "ok": false, "error": { "code": "INVALID_REQUEST", "message": "channel \"telegram\" not available" } }
```
