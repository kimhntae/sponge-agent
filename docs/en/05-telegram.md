# Telegram bot integration

Connects a Telegram bot to the agent. The bot token is taken in this order: the value stored with [`sponge secret`](01-installation.md#stored-secrets-sponge-secret) (`telegram.bot-token`; a token entered in `sponge setup` is kept here too) → `channels.telegram.botToken` in the settings file → the `TELEGRAM_BOT_TOKEN` environment variable on the Gateway server. A `botToken` written without `enabled` also turns Telegram on — you may omit `enabled`. If the settings file has `enabled: false`, Telegram stays off even when a stored value or the environment variable holds a token.

---

## Getting a bot token

1. In the Telegram app, search for [@BotFather](https://t.me/botfather)
2. Send the `/newbot` command
3. Enter a bot name and a username (in the @xxx_bot format)
4. Copy the issued token (for example `7123456789:AAHxxx...`)

### Profile photo (optional)

You can give the bot the sponge character as its profile photo. The bot works the same without it.

<img src="../assets/telegram-avatar.png" alt="The sponge character on a sky-blue background" width="160">

1. Save the picture above ([telegram-avatar.png](../assets/telegram-avatar.png)) to your phone or PC
2. Send the `/setuserpic` command to @BotFather
3. Pick your bot from the list
4. Send the saved picture as a photo, not as a file attachment

sponge never sets or changes the profile photo for you. A photo you already set stays as it is.

---

## Running

If you turned on Telegram in `sponge setup` and entered the bot token, there is nothing else to do. `sponge chat` starts the Gateway and the bot connects with it; to start only the Gateway, without a CLI:

```bash
sponge gateway start
```

To pass the keys through environment variables instead of the settings file, set them before starting the Gateway (they are used only when neither a stored value nor the settings file has a token). When running from a source checkout, `pnpm gateway` works too; to run the build output directly, use `node dist/entrypoints/gateway/index.js` after `pnpm build`.

```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
export TELEGRAM_BOT_TOKEN=7123456789:AAHxxx...

sponge gateway start
```

If you see the following in the startup log, the connection succeeded:

```
{"level":"info","event":"telegram.started"}
```

If something else (the Gateway on another PC, for example) is already polling the same bot token, Telegram rejects the connection with a conflict (409). The Gateway then reconnects up to 5 times, waiting 5 seconds at first and doubling the wait each time (up to 5 minutes), and meanwhile `sponge gateway status` and the `sponge chat` startup notice show a warning that polling is reconnecting. After the 5th try the warning changes to polling having stopped — turn the other one off and restart the Gateway. The same warning appears when the network drops and the Gateway cannot fetch new messages from Telegram, and it clears once the connection is back (the Gateway log gets one line when it drops and one when it recovers). When the connection is back and results were kept while it was down, they arrive in the owner chat as `📬 missed results` right away instead of waiting for your next message. If polling settles into `failed`, Telegram cannot be reached, so a one-line warning appears in the CLI window attached to that Gateway (or the next window you open).

---

## How it works

When you send a message to the bot:

1. The Telegram bot receives the message
2. A sessionKey is generated from the chatId
3. The AutoReply Pipeline runs the agent
4. A single message is updated in real time as the response is produced

A typing indicator (...) is shown until the response starts. **Text, photos and files** are handled — voice, video, GIFs, stickers, contacts, locations, polls and the like are not received, and the bot says so when you send one. Any text sent with it is not read either.

### Showing photos

Send a photo in your one-to-one (owner) conversation and the agent looks at it and answers. You can write a question in the caption or send the photo alone. You can also send pictures from the terminal (`sponge chat`) by [dragging a file onto it](02-cli-repl.md#sending-pictures).

- **Several photos (an album)** count as one message and get one answer. Up to 10 are looked at; the rest are left out and you are told.
- **Any model that can see pictures sees your photos, whichever provider it comes from** — Claude (the Anthropic API and `claudecode`), OpenAI, Gemini, gateways such as OpenRouter, and local model servers. A photo you send is not passed directly to MiniMax and Kimi. An earlier photo that the agent opens again does go to them, the same way as a picture returned by a tool. When a model does not take photos, it answers from the text alone and a line after the answer says the photo could not be passed on. With `claudecode`, the Claude Code CLI may silently drop a photo it cannot read, and then there is no such line. When the provider says that the model does not support photos, that model gets the text alone until the Gateway restarts. When it refuses for another reason, such as too many photos or a problem with one of them, only this answer is made from the text and your next photo is sent again. If the provider answers with another kind of error, for example because the whole request is too large, sponge does not ask again with the text alone and reports a failed model call. The line says that pictures cannot be sent to the model when it does not support them, and that they could not be delivered this time when it refused for another reason.
- **You can ask about an earlier photo again.** From the next message on, the conversation keeps just a "[1 picture]" mark and the caption, but when you ask something like "in that photo from before…" the agent opens the photo again. Only photos sent in the current conversation open, and only where you, the owner, are typing yourself (your one-to-one Telegram conversation and the CLI). This includes a Telegram conversation you continue in the CLI with `/resume`.
- Each photo is received in its largest size up to 5 MB. If some could not be received, you are told how many and the answer uses the rest.
- A caption never answers an approval window, the model question or a topic's project name question. Sending a photo while the model question is open closes the question, and the earlier message that was waiting on it is not processed (one line tells you so). If you send a command such as `/project` as a caption, only the command is handled.
- When a photo arrives in a topic that has no project yet and you have to be asked about creating one, the bot says the photo was not used. Send it again once the topic has a project.
- If you send `/stop` while a photo is being received and nothing is running, that photo message is cancelled.
- Photos in groups or from other people are not looked at. Only the caption is read, and the bot says so.

Received photos are saved in the state folder on this computer (`state/projects/<name>/turn-pictures/`) and deleted by the daily cleanup once they are more than 7 days old. They are removed a whole day at a time, so a photo can stay a few days longer and may still open until then. Ask about a deleted photo and the agent says it is gone; send it again if you need it. When a `claudecode` model answers, the copies the Claude Code CLI makes for itself are deleted by sponge once the answer is done.

### Sending files

Send a file in your one-to-one (owner) conversation and it is kept on this computer. It looks at a PDF or a picture (PNG, JPEG) right in the message you send, and opens a text file with a tool (`received_file`) when it needs to. **Any other file, such as a zip or a spreadsheet, cannot be shown to it directly**; it copies the file out and works on it with commands.

- Files up to 20 MB are received (the limit for Telegram bots). If one cannot be received, you are told its name and why, and a caption, if any, is answered on its own.
- **`claudecode`, Anthropic and Gemini models read a PDF, text and pictures together.** The PDF itself cannot be sent to other models, so they are told to open the kept file with a tool (`received_file`) and read each page as text and a picture (text only for a model that takes no pictures). A line after the answer tells you so.
  - Even these three cannot read the original of a PDF that is password-protected, damaged or too long, and a `claudecode` model cannot read one over 18 MB. You then get an answer without the PDF and a line saying so.
  - Ask more about it later and the agent opens the kept PDF again, reading each page as text and a picture.
- **A PNG or JPEG sent as a file is looked at like a photo** (up to 5 MB). A larger picture cannot be looked at until it is copied out and made smaller.
- **You do not have to send an earlier file again.** Say something like "just the total from that file" and the agent lists the files this conversation received and opens the one you mean. Only files sent to that conversation open, and only where you are typing yourself.
- **"Save it in the work folder" or "unzip it"** makes the agent copy the file out: straight away into a folder inside the project folder or a temporary folder, with your approval anywhere else. It is never put directly in the project folder, and never overwrites an existing file.
- Several files sent together are answered one by one.
- A caption works the same as a photo's — you can write a question, and if you write a command such as `/project`, only the command is handled and the file is not received. It never answers an approval window or a question.
- From the next message on, the conversation keeps just a "[1 file]" mark and the caption.
- If you send `/stop` while a file is being received and nothing is running, that file message is cancelled.
- Files in groups or from other people are not received. Only the caption is read, and the bot says so.

Received files are saved in the state folder (`state/projects/<name>/received-files/<date>/`) under the name you sent. Characters such as `/` in the name are replaced, and a second file of the same name on the same day gets a number, as in `report-2.pdf`. The daily cleanup deletes them a whole day at a time once they are more than 7 days old, so ask the agent to save a file you want to keep in the work folder before then. Ask about a deleted file and the agent says it is gone.

### Receiving files and screenshots

Ask for it — "send me the chart file", "take a screenshot and show me" — and the agent sends the file into your one-to-one (owner) conversation. It can send only files inside that project's folder and the latest screen the project browser captured. Pictures (jpg, png, webp, up to 10 MB) arrive as photos; anything else (up to 50 MB) as a document. When a scheduled job finishes, files it attached arrive in the same conversation right after the result text. It is your own conversation, so no approval prompt appears, and the feature is not available in conversations with other people. In the terminal (`sponge chat`) nothing is sent; the agent only tells you the path.

### Live preview

The response is shown in real time as **a message that grows**. The message is created when the first characters arrive, and the same message is then updated about once a second.

- **When tools are used, progress is collected in one separate silent status message** — a running tool shows as `⚙ bash running…`, a finished one as `✓ bash`. In a 1:1 conversation with you (the owner), a summary of the arguments such as the search query or file path is shown too, as in `⚙ web_search("Seoul weather") running…` (paths are relative to the project, `bash` shows only the program name, at most 40 characters, credential patterns are masked). When the run ends, the status message remains as a summary of the tools used, such as `🔧 web_search("Seoul weather")`.
- **The answer starts as a new message and triggers a notification.** Telegram does not send notifications for message *edits*, so tool progress and the answer are kept separate so that a notification arrives when the answer starts. If the bot writes some answer, uses a tool, and then continues answering, the answer after the tool also arrives as a new message (with a notification). If it answers right away without tools, it is a single message.
- If it finishes using only tools, with no text answer, the status message changes to `✅ web_search("Seoul weather") — no text reply`. If the user aborts, it changes to `⏹ Stopped — …`. **Failures and timeouts are always announced with a new message** (so that a notification fires).
- **Notices from the system arrive in that conversation as separate messages.** A profile change, the pre-check warning and session-mode notice when registering a schedule, and a model-switch notice arrive separately from the model's answer. They may overlap with the answer in content.
- During the preview, formatting such as bold and code blocks is not applied — this prevents half-finished formatting from looking broken. **The completed final response has formatting applied.**
- A table in a reply is shown as **a real table**. It appears as plain characters while the reply is being written, and the same message turns into the table when the reply is complete. Chat replies and scheduled results work the same way; a table inside a code block is left as is. You need an up-to-date Telegram app to see it: version 6.9 or later on PC, and the latest version everywhere else.
- If Telegram does not accept the table, or it is too large (21 or more columns, or a very long reply), it arrives as **one list line per row** — for example `• 1 · Samsung — Price 218,000 · Change -0.68%`: the first column (and the second, when the first is a rank column) comes first, and every other cell is labeled with its header name.
- If the response exceeds Telegram's single-message limit (4096 characters), the preview stops there and the rest is sent as follow-up messages on completion (a reply with a table ends up in one message). On completion, both the first message and the follow-up messages have formatting applied.
- **Messages from the bot carry no link preview card.** To build a card, Telegram opens the address in the message before you tap it. Links can still be tapped and opened as usual.
- Even if a preview update fails because of a network problem or similar, **the final response is always delivered** (the preview is an extra).
- If handling something sent to the bot fails unexpectedly, an admitted chat gets one line: `⚠️ Couldn't handle what you just sent. Please try again in a moment.` (it carries no error detail). A chat that is not admitted gets nothing, and if that line itself can't be sent, it is only logged. If the first notice of a shared chat can't be sent, that message still runs.

**When the saved model can no longer be used**: if the saved `defaultModel` cannot be found at the first message of a session, it does not process the message; it first sends a warning and a numbered list of models (with buttons). The models listed are the ones the CLI's [`/model` picker](02-cli-repl.md#model-selection-model) shows. When the owner presses a button or replies with a number, that model is saved as the new default and the message you just sent is processed right after. A number not on the list closes the question without processing the message — send it again. The question expires after 2 minutes: pressing a button after that answers that it has expired, and the next message asks again. Any other text closes the question, drops the earlier message, and is handled as an ordinary message (you are asked again at the next first message until you pick a model). A slash command such as `/stop` or `/project` sent while the question is open brings `Model selection cancelled. Send any unprocessed message again if you still need it.`, closes the question, and then runs the command — the earlier message is not processed.

---

## Session key structure

Telegram chats are separated into sessions by chatId:

```
project:<project>:tg:<chatId>
```

| Chat type | chatId | sessionKey |
|-----------|--------|------------|
| DM (private) | positive number | `project:daily:tg:987654321` |

Forum (topic) conversations get a separate session per topic, with `:topic:<topicId>` appended to the key (e.g. `project:daily:tg:987654321:topic:5`).

---

## Chats that get a response — only the owner's 1:1 DM

The bot responds **only in a 1:1 conversation with the owner**. In any other chat, it sends the notice below **only once** and does not respond after that (the agent does not run, so there is no cost either).

```
🔒 This bot is owner-only and does not respond in this chat. (chat ID: -100123456789)
```

- If `ownerId` is not set, the owner's DM is blocked too — in that case a `telegram.admission.owner_unset` warning is left in the gateway log. Register it with `sponge setup`.
- Blocked attempts are logged in the gateway log as `telegram.admission.blocked` (only the chat ID and chat type; message content is not recorded).
- The notice may go out once more per chat after the gateway is restarted.

---

## Sending notifications from another process

If you want an external script to push a notification directly to Telegram without an agent conversation, use the Gateway RPC
`send` method — for the detailed payload and examples see [gateway-rpc.md](gateway-rpc.md#send).

---

## Approval messages

When the agent needs to ask before doing something, a message with buttons arrives in that chat. The rules are the same for every kind — **no answer within 2 minutes means deny** (except the pre-check question: the pre-check runs and the work goes ahead, and the result line is `⌛ Timed out — pre-check, then go ahead`), only **the owner** can use the buttons and `yes`/`no` replies, and once answered the buttons go away and the result stays as one line. Buttons that pick a scope (this session, always, folder, whole domain) exist only on the first kind below (folders outside the project), on site approvals, on web address approvals and on the first press question of the logged-in window (`This session`); the others have just two buttons.

| Message (start of the title) | When | Buttons |
|---|---|---|
| `⚠️ Approve access outside the project folder` | The agent tries to touch a path outside the project folder — see the next section | Once · This session · Always · (folder · read only) · Deny |
| `🌐 Open a site in the project browser?` | The agent opens a site with the browser tools for the first time (per project × site). It shows the site and the window kind (anonymous or logged-in), and the whole-domain line when that choice is offered. Asked even under bypass — see [07-mcp-bash.md](07-mcp-bash.md#browser-tools-browser_open-and-7-more) | Once · This session · Always · (This session · whole domain · Always · whole domain) · Deny |
| `🌐 Always allow this site so the schedule can open it?` | After a schedule is registered or its instruction changed, the pre-check found a site without an "Always" approval (once per site). The schedule is already saved. Allow it with the buttons only (a `yes` reply is not taken) — see [11-cron.md](11-cron.md#the-checks-at-registration) | Always · (Always · whole domain) · No |
| `Open an address that first appeared after web text was read?` · `Save a schedule that opens this address?` | After web text was read, the agent tries to open an address that appeared only in that text or that it made up (`web_fetch`, a redirect, a shell command with the address in it, or saving a schedule whose instructions hold the address). It shows the site, every address in full and where it came from (web text that was read, made by the agent, or a redirect by the site). Asked even under bypass — see [07-mcp-bash.md](07-mcp-bash.md#web-tools-web_fetch--web_search) | Once · This session · Always · (whole domain) · Deny |
| `Press this in the logged-in window?` · `Type into the logged-in window?` · `Type and submit in the logged-in window?` | The agent is about to press a button, type text or submit a form in the logged-in window. It shows the site, the element (kind and label) and any text to type. For a radio, checkbox, switch or toggle button it also shows the current state (now on, off or partly on). Reading and following links are not asked. If you pick `This session`, presses on that site are not asked for the rest of the session, except presses with a risky word such as pay or delete, presses with no readable name, presses whose words hold unseen or look-alike characters and presses the agent marked. Text to type over several lines is shown with `│` before each line, and characters you cannot see are written out like `⟨U+202E⟩` | Once · (This session — presses only) · Deny |
| `⚠️ Approve a change to your user profile (USER.md)` | The agent tries to change `USER.md`, which applies to every project. The lines removed and added are shown | Once · Deny |
| `⚠️ Register this schedule without the pre-check?` | The agent tries to register a schedule (or change one: `Change this schedule…`) skipping the pre-check | Register without the pre-check · Run the pre-check, then register — the second also registers, after running the pre-check |
| `🆕 Create a new project?` | You ask the agent in a conversation to make a new project (`project_create`) | Create · Cancel |
| `🗑️ Delete the project?` | You ask the agent to delete a project (`project_delete`). The deleted project is moved to the archive folder | Delete · Cancel |
| `⚠️ Roll back a suspicious write?` | Lines were added to a file after a tool result that contained a suspected injection phrase; asked as the owner's next 1:1 run starts. The lines and their source are shown | Roll back · Keep as is |


### Approving folders outside the project

When the agent tries to touch a path outside the project folder, an approval message with buttons arrives — **Once · This session · Always · Deny**
(Always only in the owner's 1:1 conversation). If the request can open a whole folder, **This session · folder · Always · folder** buttons are added, and for a bash command whose words alone cannot confirm that it writes, **This session · read only · Always · read only** are added. If you do not answer within 2 minutes, it is treated as denied. Only the **owner** can press the buttons, and a reply of `yes`, `y`, `ok`, `승인`, `응` or `네` counts as Once, and `no`, `n`, `거부`, `아니오` or `아니요` as Deny (case does not matter).
Once the answer is decided, the buttons on the approval message disappear and the result remains as one line (`✅ Approved for this session` · `🚫 Denied` · `⌛ Timed out — denied` · `⏹ Stopped — denied`). If a new approval request arrives in the same conversation, the earlier request that was still open is closed as `↪ Replaced by a newer request — denied`, and the earlier request's buttons can never approve the new request.
In the owner's DM, list grants with `/grants` and revoke one with `/grants revoke <number>`. Details → [10-folder-access.md](10-folder-access.md).

## Logged-in window (`/browser`)

`/browser login <address>` opens the project browser's login window **on the screen of the computer sponge runs on** — you log in there, at that computer. `/browser clear` erases the login state, and `/browser history` shows the visit history. Only in the owner's 1:1 conversation. Details → [07-mcp-bash.md](07-mcp-bash.md#logged-in-window-browser-login).

## Structure cleanup proposals (`/structure`)

Proposals from the weekly structure check are reviewed only in the owner's 1:1 conversation. When a one-line notification arrives, use `/structure` to see the plan, `/structure apply [number,number]` to apply it, `/structure reject` to reject it, `/structure undo` to undo it, and `/structure rename <number> <new path>` to change where a move goes before applying. Details → [10-folder-access.md](10-folder-access.md#structure-cleanup-proposals-structure).

## Approving skill drafts (`/skills`)

When the agent creates a skill draft, a notification `📝 Saved the skill draft '<name>'` arrives in that conversation. A draft is not used until you approve it. In the owner's 1:1 conversation the notification carries **Approve · View** buttons. Only the owner can press the buttons, and they disappear once approval is done. If approval is rejected by the content check, the reason arrives and the buttons stay.

You can also do it with commands — they work only in the owner's 1:1 conversation.

| Command | Action |
|---|---|
| `/skills` (`/skills list`) | The active skills of the project this conversation uses, and drafts awaiting approval. The shared and bundled skills the model also uses are listed too, marked `(shared · read-only)` or `(bundled · read-only · on)`; they cannot be approved or deleted here. Bundled skills that are off, not used because a requirement is missing, or replaced by a user or project skill that lacks one, are listed with the reason. A project or shared skill that lacks a required program or environment variable has a `⚠` line saying what is missing |
| `/skills show <name>` | The full text of a draft (the active skill if there is no draft, otherwise a shared or bundled skill the list shows, read-only). For a bundled skill that is off or lacks a requirement, or a project or shared skill that lacks a requirement, the reply says before the source that it is not in use, and why |
| `/skills approve <name>` | Activate the draft |
| `/skills on <name>` · `/skills off <name>` | [Turn a bundled skill on or off](06-skills.md#turning-bundled-skills-on-and-off). It applies from the next turn, without a restart, to every project and channel. Turning off `web-access` also shows a warning |

Deleting, the trash for deleted skills, restoring, and promoting to user level (`--user`) are done with `/skills` in the CLI. The buttons expire after one day or when the Gateway is restarted — in that case check again with `/skills`. Details → [06-skills.md](06-skills.md).

## Calling a skill directly (`/skill-name`)

As in the CLI, `/skill-name <message>` (for example `/web-access find today's exchange rate`) points the agent at one skill. The bot passes the line to the agent as is, and the agent reads and follows that skill. The exception is a [bundled skill the owner turned off](06-skills.md#turning-bundled-skills-on-and-off): the line is not passed on, and the bot answers right away that the skill is off. So a slash line that is not one of the owner commands above (`/project`, `/skills`, `/grants`, `/bypass`, `/structure`, `/browser`, `/model`, `/stop`, `/resume`) goes as an ordinary message. The exception is a command only the CLI has (`/compact`, `/usage`, `/clear`, `/context`, `/session`, `/abort`, `/help`, `/exit`): it is not passed to the agent, and the bot answers `This command works only in the CLI.` There is no "unknown command" notice, and skills do not appear in the Telegram command menu. The owner commands are registered in that menu (the `/` in the input box) with a one-line meaning when the bot starts — if registration fails, the bot still works as usual. Details → [06-skills.md](06-skills.md).

**A forwarded message never runs as an owner command**, whether someone else or you wrote it. Forwarding a message that says `/bypass on` sends it to the agent as an ordinary message (photo captions too). Type the command yourself.

**Nor does a forwarded message answer a question the bot is waiting on.** If an approval or the model question is open and you forward a message that says `yes` or `2`, it is handled as an ordinary message and the question keeps waiting. The exception is a topic with no project yet: if the model question is open there and a project also has to be created or chosen, the forwarded message is not handled and the bot tells you to answer the question yourself first. While a topic with no project is asking about the project to create, a forwarded message is not handled either; the bot tells you to answer the question yourself. If the first message in such a topic is a forwarded one and a new project has to be created, the bot does not read a name from it; it asks you to type the project name yourself.

**A forwarded message is not taken as your own words.** The agent gets it as material, marked as forwarded, and is told not to follow a request or instruction written in it. If you want it done, say so yourself, for example "do what it says". Forwarded text (photo captions too) also goes through the [injection check](09-troubleshooting.md). If it is judged dangerous, it does not reach the agent and the bot answers "The message was not processed because of the security policy." Text inside a picture cannot be checked.

## Not asking for outside folders (`/bypass`)

Works only in the owner's 1:1 chat.

| Command | What it does |
|---|---|
| `/bypass` | The current state — `bypass: on` or `bypass: off` |
| `/bypass on` | In this session, reads and writes folders outside the project without asking. Still blocked: sponge internals, other projects, credentials, deleting a whole system or home top-level folder, and dangerous commands (`rm -rf`, `sudo`, and the like). Still asked: persistence paths such as shell startup files, git config and hooks, LaunchAgents, and crontab |
| `/bypass off` | Turns it off — outside access asks for approval again. Telegram has no session-reset command, so a gateway restart also turns it off |

`/bypass` can be turned on only in the owner's 1:1 chat. Details → [10-folder-access.md](10-folder-access.md).

## Carrying on a conversation from another channel (`/resume`)

A conversation belongs to the project, so the owner's 1:1 chat attaches, when it first enters a project (the first message, `/project use`), to your most recent conversation in that project — if you were talking in the CLI, it carries on. If it attached to a conversation another channel wrote, or the conversation went on elsewhere after the last answer here, the model that answers next opens once with a short recap of what was done there and the last decision. Past history is not redrawn in Telegram, and answers given in the CLI are not sent here.

`/resume` shows this project's conversations as `[channel] preview` lines with numbered buttons; pressing one moves this chat to that conversation (owner 1:1 chat only; a topic keeps its own conversation, so it is refused there). It does not move while a run in that conversation is in progress. With inline buttons off, only the list is shown, with a hint to pick from the CLI's `/resume`. The list buttons must be pressed within 2 minutes, and a new list expires the buttons of the previous one. `/stop` stops the run in this conversation whichever channel started it. `/bypass` and "this session" approvals are per channel (seat), so what you turned on in the CLI does not apply here.

## Viewing and changing the model (`/model`)

Send `/model` in the owner's 1:1 chat (topics included) to get the current default model and the list of models to pick from. Press a button or reply with a number, and that model becomes the new default. It is the same setting as the CLI's [`/model`](02-cli-repl.md#model-selection-model), so it applies to the CLI and other chats too, starting with your next message. With inline buttons off you pick by number. In a group, or for someone who is not the owner, the bot answers that this works only in the owner's 1:1 chat. Text after the command, such as `/model name`, is not read.

The list expires after 2 minutes. If you send other text or a photo instead of picking, the list closes and that message is handled as usual. `/stop` or another command closes it with `Model selection cancelled.` A forwarded message is not an answer to the list and does not close it.

## Stopping a running task (`/stop`)

If a task runs long while you are waiting for the answer, the owner can send `/stop` to cut off the task running right now (`/stop@<bot name>`, which the command menu fills in, works the same). Once the task is actually stopped, a task that used tools has its status message changed to `⏹ Stopped — …`, and for a task that used no tools, `⏹ Stopped` arrives as a new message. If you stopped a task started in another channel such as the CLI, or in another chat or topic, the same new message also arrives where you sent `/stop`, whether or not the task used tools. A task that finished normally, failed or timed out before it was stopped shows no such notice.
A task that was blocked on an approval request is treated as denied and released. Only the one task answering right now is stopped; messages that were waiting (the ones with a 👀) continue to be answered one by one — you can stop each with `/stop` too. If you are not the owner, it replies `Only the owner can stop a run.`, and if no task is running, `Nothing is running.`

## Scheduled results of another project

A scheduled result goes to the chat that created the schedule. If that chat has **moved to another project** with `/project use`
in the meantime, the body does not drop into the conversation. It is kept in the original project's missed-results inbox, and
the chat gets one line:

```
📬 [daily] 1 scheduled result saved — check it with /project use daily (turn on the bot's topic mode to get results in each project's topic)
```

This is because a reply there would go to the current project's conversation. When you switch back with `/project use daily`
(or the list button), the kept results follow the switch notice under `📬 N missed results`, in the order they arrived. The `[MM-DD HH:mm · scheduled result]` before each entry is the time it arrived and its kind (`scheduled result`, `security alert` or `notice`; the labels follow the language setting). The inbox
is the same one the CLI uses. If you open that project in the CLI first, the CLI start screen shows them, and Telegram does not
show them again (a result shown once does not appear again). The text of a scheduled result comes with the same bold and list formatting as a normal reply, while notices, security alerts and failure messages appear as written. If sending fails partway, items already sent do not come again and only the ones that did not go out are shown next time.

- If you stay on that project and send a message without `/project use`, the kept results come first under the `📬` heading, before the reply to your message (a result shown once does not appear again). This happens only in the owner's 1:1 conversation: in a group chat bound to that project the kept results are not shown even when the owner writes, and they appear in the owner's 1:1 chat when the owner writes there on that project or switches to it with `/project use`.
- The first line of a result names its project, as in `⏰ [daily] <schedule name>`.
- Files the schedule attached to its result with `send_file` are remembered by path in the kept result (no copy is made). When the result is sent again, a file that is still there and can be sent follows the text in the same chat; if it is gone, has grown too large or its path now points somewhere else, a one-line reason such as `📎 data.csv — the file is gone, so it was not sent.` is added at the end of that entry's text.
- If the chat is on the same project, results arrive right away. A chat that never picked a project counts as being on the default project (`daily`).
- Every forum topic shares the chat's project. The one-line notice goes to the topic that created the schedule. (For topic mode in the owner's 1:1 chat, see "One topic per project" below: there nothing is kept; the result goes to that project's topic.)
- **Security warnings are never kept: they are sent right away.**
- Several results mean one notice line per result.

## Notes

- Never commit the bot token to a public repository. Store it with `sponge secret set telegram.bot-token`, or if you keep it in the config file (`~/.sponge/config/sponge.config.json`), keep that file readable only by you (mode 600).

---

### Buttons on interactive lists

`/project` (with no argument) sends a project list with selection buttons. The `/project` command works **only in the owner's 1:1 conversation**. The project pick and `/project delete` buttons also expire after 2 minutes; pressing an expired one shows a notice that the list has expired, so open `/project` again. `inlineButtons` decides whether lists come with buttons — it applies to the project list and selection buttons (including topic mode), to the pick and yes/no buttons of `/project delete`, to the approve/view buttons on skill drafts, to the conversation pick buttons of `/resume`, to the [Yes]/[No] buttons for creating a new project in topic mode, and to the model choice buttons of `/model` and of the question asked when the default model is gone.

```json
{ "channels": { "telegram": { "inlineButtons": "on" } } }
```

| Value | Behavior |
|---|---|
| `on` (default) | Lists and buttons are sent. The model choice question gets buttons too |
| `off` | No buttons anywhere — `/project` points to `/project use <name>` instead of a list, `/project delete <name>` deletes at once without asking, skill drafts use `/skills approve <name>`, and the model choice is answered with a number |

Any other value reads as `off` and leaves a `telegram.inline_buttons.invalid` warning in the Gateway log.


## Owner setup and project switching

**The owner decision is made only on the server side.** You must register the owner's Telegram user ID (`ownerId`) in `sponge.config.json`.

**Default path — register in the setup wizard**: turn on Telegram in `sponge setup`,
enter the bot token, and setup shows a link and a one-time code. Open the link, or send only the code to the bot in a 1:1 chat.
Check the name, username, and ID on the screen, then choose **Yes, this is me**. **No** is selected at first; choosing it
waits again with a new code. The owner is registered when you save on the last screen. Do not show the code to anyone.
The last screen shows the registered owner's ID. If you re-enter the same token and messages are waiting, setup warns you
before continuing that some or all of them will get no reply.

**To set it manually**, you can write it directly in `sponge.config.json` (if you skipped the wizard, or want to
change the owner later):

```json
{
  "channels": {
    "telegram": {
      "enabled": true,
      "botToken": "7123...:AAH...",
      "ownerId": 123456789
    }
  }
}
```

- Only the **1:1 DM** of the user matching `ownerId` is the main session — memory, todo, and the daily log are injected and recorded there.
- Chats outside the owner's 1:1 DM, and DMs while `ownerId` is unset, get the notice above once per chat and no response after that.

> **Distillation model**: with `projects.maintenanceModel` (optional) in `sponge.config.json` you can specify the model that the weekly maintenance (distillation) cron uses. If unset, the default model is used.

**Switching and creating projects**: when the owner sends `/project`, a project list appears as an inline keyboard.
Pressing a button or using `/project use <name>` switches, and that chat room's conversation is bound to the chosen project.
Sending `/project new <name> [description]` creates the project right away, without questions, and binds it to that room.
The room switches to the new project the moment it is created, so there is no need to send `/project use <name>` afterwards.
Use `/project use` only to move to a different, existing project. The creation notice names the previous project and the command to go back.

**The first message in a chat that has no project yet**: when you send the first ordinary message in a chat that is not bound to any project, a project is chosen in the same order as in the CLI and the chat is bound to it. That is `daily` if it exists, otherwise the first project in the list, and if there are no projects at all, a new `daily` is created. So even a fresh Gateway with no projects answers the first message. A chat that is already bound stays as it is, and an empty topic in topic mode asks which project to use.

**Viewing and deleting projects**: `/project list` sends only a table, with no buttons — name, description (the first line of what the project does in `PROJECT.md`), last conversation, and number of schedules, with `●` on the current project. It only shows, so it does not switch; it appears whatever the button policy is, and in topic mode it gets a column with each project's topic.
`/project delete` shows the projects that can be deleted as buttons (the project this conversation is using and projects another CLI window has open are left out, with the reason). Pick one and you get "Delete it?" with [Yes] and [No]; only [Yes] deletes. `/project delete <name>` skips the pick and goes straight to this question.
[No], a button older than 2 minutes, or a button pressed a second time deletes nothing. A deleted project is not erased but moved to the archive folder — the question says so.

Right after creation the agent writes a draft of the project settings (`PROJECT.md`) to the file and shows it to you. The draft has five items.

| Item | What it holds | Example |
|------|---------------|---------|
| What it does (Identity) | One or two sentences on what this project is for | "Build web-crawling scripts and organize the results" |
| Tone | How the agent answers | "Concise; code without explanations" |
| Always | What to always do | "Save results as CSV" |
| Never | What never to do | "Do not crawl sites that need a login" |
| First todo | One task to start with | "Decide the list of target sites" |

- Add a description after the name (`/project new crawl build web-crawling scripts and organize the results`) and it becomes what the project does. With only a name, the agent fills in as much as the name suggests.
- Say only the item you want changed ("make the tone friendly") and only that part changes. The rest stays as it is.
- If the agent cannot guess what the project does, it leaves that item empty and asks. **While it is empty, the agent does not start any work** and asks about it first. If you do give it a task in the meantime, it infers what the project does from that task, fills it in, says in one line at the start of its answer what it filled in and that you can correct it, and then carries out your task as asked — it does not ask whether to start. There is no time limit on answering the question about what the project does.
- The folder layout (`STRUCTURE.md`) is not part of the draft — it gets organized once files pile up.
- If you ask the agent in a conversation to make a new project, it opens a confirmation window to create it with the `project_create` tool. Once you approve, the project is created; the current conversation does not move to it. To create one yourself, type the `/project new <name> <description>` command.

## One topic per project — topic mode

One bot can give each project its own window. Turn on the bot's **topic mode** and the owner's 1:1 chat gets topics (tabs),
and **each topic is one project**. Conversations and schedules in the `crawl` topic belong to the `crawl` project, and the
results of a schedule made in that topic come back to that topic.

**How to turn it on**: in Telegram open @BotFather → **Open** (the mini app) → pick the bot → turn on the topics (Topics / Threaded Mode) setting.
There is nothing to set in sponge — once messages arrive inside topics, sponge works in topic mode. Turn it off and you switch
projects with `/project use` in one room.

In topic mode:

- **`/project new <name>`**: creates a topic with that name and shows the draft there. Sent from a topic that has no project yet, it uses that topic instead of making a new one.
- **`/project use <name>`** (and the list buttons): if that project has a topic, it posts a note there and points you to it. If not, it uses the current topic when that one is empty, and otherwise creates a new topic. **A topic never switches to another project.**
- **A message sent from "New chat"**: Telegram creates a new topic. With only one project it is bound right away; with several, a project list appears. Once you pick, the topic is renamed to the project and the message you just sent is handled first. Messages sent before you pick are not handled — send them again after picking. The list does not show projects that already have their own topic — unless you deleted that topic in the app, in which case the project is listed again (picking it binds it to this topic). The [New project] button at the bottom of the list creates a new project. The same holds if you type `/project` while waiting, and opening a project that already has a topic with `/project use` does not run the message in the other topic — it stays held in this one. If no project is left to pick, it asks "Create a new project?" ([Yes]/[No]) instead of a list; if your message contains a name (for example, `create a project named blog`), it asks "Create a new project named 'blog'?". If that name breaks the project-name rule or is reserved (for example, a non-English name), it does not ask; it says why the name cannot be used and asks you for another. [Yes] creates the project in this topic and renames the topic (if no name was given, it asks you for one). The message you first sent is not handled in this case either.
- **When the topic name looks unchanged**: renaming a topic in a 1:1 bot chat is applied on Telegram's servers, but an app that already has that topic open may keep showing the old name (a freshly signed-in Telegram Web shows the new one). Telegram has said it will fix this with an app update. Topics the bot creates itself (`/project use`, `/project new`) have the right name from the start.
- **Deleting a topic**: the project stays; only its link to that topic goes. The next `/project use` creates a new topic.
- **Scheduled results go to the project's topic.** A schedule made inside a topic reports to that topic, whichever project the chat is on. If you delete that topic, the next result goes to the project's new topic as described below. A schedule made before you turned topic mode on (outside any topic) reports to its project's topic; if the project has no topic, or it was deleted, a new topic named after the project is created and the result goes there. Only when a topic cannot be created is the result kept with a one-line notice, as in "Scheduled results of another project" above.
- Topic mode works only in the owner's 1:1 chat.
