# Scheduled runs (cron)

Have the agent do work on its own at a set time or interval — a morning news briefing, a Monday to-do review, a reminder at 9 tomorrow.
Schedules run while the Gateway is up. To keep them running whenever the computer is on, use always-on mode ([Gateway — run modes](03-gateway.md#run-modes--session-mode-and-always-on-mode)).

---

## Create, view, change and delete in conversation

Just ask the agent in words. It calls the schedule tools for you.

| To | Say something like | Tool the agent uses |
|---|---|---|
| Create | "Every morning at 8, summarize today's weather and schedule" · "Remind me at 3 pm tomorrow to get the meeting notes ready" | `cron_create` |
| View | "Show my schedules" · "Show the morning briefing schedule in detail" | `cron_list` |
| Change | "Move the morning briefing to 7:30" | `cron_update` |
| Delete | "Delete the morning briefing schedule" | `cron_delete` |

- This works **only in the owner's 1:1 conversation** (the CLI, the owner's Telegram DM).
- A schedule belongs to the **project** it was made in. The list shows the current project's schedules.
- **Changing** does not delete and re-create: only the time, repeat, instruction, name and watch paths change — the id, the run history and the conversation its results go to stay the same. Only a changed instruction goes through [the checks at registration](#the-checks-at-registration) again.
- Each schedule gets a short name (the first sentence of the instruction unless you give one). It heads every result and the list.

## Schedule kinds

| Kind | Meaning | In conversation | In the settings file (`cron.jobs[]`) |
|---|---|---|---|
| `cron` | Repeats on a cron expression (`0 8 * * *` = 08:00 every day) | ✅ | ✅ — `expr`, time zone `tz` (e.g. `"Asia/Seoul"`) |
| `at` | Once, at a set time | ✅ — say "3 pm tomorrow" and the agent turns it into a date and time | ✅ — `at` (ISO date-time) |
| `every` | Repeats at a fixed interval (milliseconds) | — | ✅ — `everyMs`, optional start point `anchorMs` |

- A repeating schedule made in conversation **cannot fire more often than every 5 minutes** — every fire is a full agent run, so anything more frequent is refused. A one-time schedule for a time that already passed is refused too.
- The time zone of a cron expression can be set only in the settings file; without it, the time zone of the computer running the Gateway is used.
- `every` exists only in the settings file.
- Give a repeating schedule **watch paths** (`watch`) and a run is skipped when nothing new was written under them since the last successful run → [Folder access — shared zone](10-folder-access.md#shared-zone).

## The checks at registration

Scheduling goes through these steps, in order.

1. **Instruction scan** — an instruction that strongly looks like an injection is not registered.
2. **The pre-check question** — every time, you choose whether the pre-check runs. The schedule is registered whichever you pick. In the CLI the window looks like this.

   ```
   Registering this schedule. What about the pre-check? — <project>
   When: …
   Instruction: …
   (what the pre-check does, and the responsibility you take by registering without it)

   ▶ 1. Run the pre-check, then register
     2. Register without the pre-check
   ↑↓ select  Enter confirm  1·2 pick directly
   ```

   Press `1` or `2` to pick that row right away, or move with `↑`·`↓` (or `k`·`j`) and confirm with `Enter`. The cursor starts on `Run the pre-check, then register`, and for the first half second after the window appears `Enter` and the digit keys are ignored. In this window `Esc` does nothing. The window shown for a change to a schedule has the same shape — its title is `Changing this schedule. What about the pre-check? — <project>` and its choices are `Run the pre-check, then change` and `Change without the pre-check`.

   On Telegram, press a button or reply `yes` (skip the pre-check) / `no` (run it). Only `Register without the pre-check` skips it; any other outcome (declined, no answer within 2 minutes, or the window could not be shown) runs it. Registering without it adds a warning to the result that the responsibility is yours.
3. **Registration** — the schedule exists from here on.
4. **Pre-check** — **after** registering, the instruction is tried in advance under the same conditions as a scheduled run (it really reads the files and web pages the instruction reads), and anything that would get in the way is only warned about. It never blocks the registration.
5. **The always-allow question for sites** — a scheduled run opens only sites you approved "Always". When the pre-check finds that the instruction opens a site without that approval (a site approved only for `This session` counts), a window appears for each such site. It is asked only in conversations you type in yourself.

   ```
   Always allow this site so the schedule can open it? — <site>

   ▶ 1. Always allow (revoke with /grants)
     2. Always allow — whole domain (revoke with /grants)
     3. No (Esc)
   ```

   - If you allow it, the schedule opens the site in the anonymous window. Conversations in this project also open that site in the anonymous window without asking. It is listed in `/grants`, where you can revoke it.
   - If you pick `No` or do not answer within 2 minutes, the schedule stays as it is and is only blocked at that site. After no answer, the remaining sites are not asked about.
   - The pre-check stopped before opening the site, so you are told that the steps after it were not checked.
   - On Telegram, allow with the buttons. The approval is permanent, so a `yes` reply is not taken; `no` is the same as `No`.
   - The logged-in window is not asked about, because a scheduled run never opens it even for a site approved "Always".

A one-time schedule runs only after steps 4 and 5 are over. If you ask for "in one minute" and that time passes while the pre-check runs or a window is open, it runs once right after the pre-check ends and you answer the window (or it closes unanswered), so that run can open the site you just allowed. The same goes for a change to a schedule. If the pre-check never finishes, the schedule runs after 15 minutes anyway. Repeating schedules do not wait and run on time.

What the pre-check tells you:

| Warning | Meaning |
|---|---|
| Tools the policy may block | the job would use a tool that is blocked in a scheduled run — reasons: skill or instruction file writes · personal memory · path outside the project · tool not available in scheduled runs · browser site not approved "Always" or not openable · the logged-in window, which a scheduled run never opens even for a site approved "Always" · policy |
| Tools not available | a tool this environment does not have (e.g. an OS without bash) |
| Outside text could persist | the job reads text or screen content others wrote (web pages, browser screenshots and the results of clicks and submits) and would write into memory or instruction files that later sessions trust |
| Path blocked by robots.txt | an address the job would open in the browser is a path the site's `robots.txt` blocks for automated visits (addresses that could not be checked are reported too). You decide whether to keep or delete the schedule |
| Check failed or timed out | the pre-check could not finish (instructions with many searches or web reads take long) |

**What the pre-check does not guarantee**: it looks at the instruction once, as registered. It does not promise the same behavior when the job fires, and it cannot see instructions hidden in text read during the run.

In session mode, the first schedule you make also tells you it runs only while the Gateway is up.

## What a scheduled run can do

A schedule runs apart from the conversation, in a run session of its own (one per schedule). No one is watching, so no approval dialog appears: personal memory and the user profile are not given to it, it cannot change instruction files (`PROJECT.md`, `STRUCTURE.md`, `skills/`), its shell cannot read personal files under the home (in exchange it reaches the outside network), and paths outside the project are refused.
The full rules, and "split a briefing that needs memory into two" → [Folder access — scheduled runs](10-folder-access.md#scheduled-runs).

When the session is busy, that run does not queue; it tries again a little later → [Sessions — concurrency](04-sessions.md#concurrency-busy-sessions).

## Where results arrive

A result arrives in **the conversation that made the schedule**. Its first line names the project and the schedule.

```
⏰ [daily] Morning briefing
```

- **CLI** — it arrives in the CLI window that has the project open. While no window is open, up to 20 are kept in the project's missed-results inbox and shown the next time you open that project → [Gateway — where notices arrive](03-gateway.md#where-notices-arrive).
- **Telegram** — it arrives in the chat (topic) that made the schedule. If the chat has moved to another project in the meantime, the body is kept and only one line arrives → [Telegram — scheduled results of another project](05-telegram.md#scheduled-results-of-another-project).
- If sending a result to Telegram fails on a passing network error, the text is not lost: it is kept in the project's missed-results inbox. The inbox is sent to the owner's chat again after 30 seconds, 2, 8 and 30 minutes (stopping once it goes out); if it still cannot be sent, it is shown the same ways as above.
- If a scheduled run fails or is aborted (including hitting the run time limit), a line `⚠️ Did not finish: <reason>` arrives under the same first line. If `bash` commands had already finished, each follows on its own line with the start of the command and its exit code (0 is a success), up to the last 5 with a count of the omitted ones. The record of that run in the conversation also states how it actually ended, so asking "why did it fail?" has something to go on.
- A run that ended because the network was down, before it used any tool, is not reported as failed right away: once the network is back, that occurrence runs **one** more time (no sooner than 30 seconds after the failure). You then get one message, the result of the second run — if that fails too, the `⚠️ Did not finish` line above arrives. In these cases it does not run again and the failure is reported:
  - The computer was awake for an hour and nothing showed that the network was back. A Gateway without Telegram can only tell from the computer getting a network address again or waking from sleep, so an internet line that dies while the router stays on falls here.
  - The next regular occurrence is too close to finish within the run time limit — only the regular one runs. A schedule that runs every few minutes is therefore never run again this way.
  - You deleted the schedule or changed its time while it waited. If you changed only its instructions, it runs again with the new ones.
  - The next occurrence passed while the Gateway was off. Otherwise it keeps waiting across a Gateway restart.
- If the same schedule fails or is aborted several times in a row, its next occurrence is pushed back further each time (a success returns it to its normal interval). Notices are not reduced: one still arrives for every failed occurrence.
- If the same schedule could not start 3 times in a row (the session was busy, or starting it failed), the owner gets one `⚠️ … could not start … times in a row` notice (it keeps retrying on its own, and the count returns to 0 once a run starts). A run whose result reached no conversation and no inbox shows as `undelivered` in the last run of `cron_list`.
- A run that fired 5 minutes or more later than its time (after waking from sleep, for example) gets a second line `(<scheduled time> scheduled · <run time> ran — <delay> late)`.

> ⚠️ **A schedule written in the settings file (`cron.jobs[]`) sends its result to no conversation.** No conversation made it — only the fact that nothing was sent is logged (`cron.run.delivery_skipped`). For a schedule whose result you want to receive, make it in conversation, or have the instruction leave its result in a file.

## While the Gateway was down

- If a **one-time schedule**'s time passed while the Gateway was down, by default it runs as soon as the Gateway starts. With `cron.atMissedPolicy: "notify"` it does not run; the owner is only told.

  ```
  ⏰ The schedule "<schedule name>" passed while sponge was down (not run, as configured).
  ```

  A one-time schedule in the settings file (`cron.jobs`) that already has a run record is a finished schedule, not a missed one: whatever the policy, it is not run again and the owner is told once to remove it. The Gateway never edits the settings file, so remove that schedule yourself.

- A **repeating schedule** does not catch up on the runs it missed while down; it continues from the next one. When the Gateway starts, the conversation that made the schedule gets one notice listing the runs that passed (one line per schedule: the time, or the count with the first and last time). Schedules made in one conversation share a notice. Nothing is run — decide yourself whether to run it again. A schedule that has never run has no record to judge by, so it is not listed.

  ```
  ⏰ These schedules did not run while the Gateway was down (the missed runs were not run):
  • "<schedule name>" — 11-08 09:00
  ```

  When the computer wakes from sleep, the Gateway is still up, so a run that passed is made once, late (the "late" line above). No schedule starts until 90 seconds after the wake, though — so a run started during a brief wake that ends again does not freeze midway.

- A schedule that was **running** when the Gateway restarted and was cut off is told to the owner once when the Gateway starts (in the conversation that made it, in the same message as the missed-runs notice above, if there is one). The cut-off run is not run again, so run it yourself if you need it.

  ```
  ⏰ The schedule "<schedule name>" may have been cut off by a Gateway restart while it ran (not run again).
  ```

## When a schedule file is broken

A schedule that cannot be read does not run, and the Gateway tells the owner when it starts.

- If a project's schedule file is broken, none of that project's schedules run, and the broken original is kept at the path given in the notice (`⚠️ [project] The schedule file is damaged …`). If only some schedules could not be read, you are told how many and where their text is kept.
- If the file cannot be read because of permissions or its state, it is left as it is, and you are told at every start until it can be read.
- If a watch job's progress record is broken, that project's watch jobs run one extra time (the original is kept); if it cannot be read, they may run every time.
- A one-shot schedule in the settings file is not run when its last-run record (`cron-last-run.json`) cannot be read, since it cannot tell whether it already ran.
- A recurring schedule whose next run time cannot be computed (a problem with the cron expression or time zone) is reported as not running.

When a schedule runs but has nothing to send, one line arrives: `ℹ️ The scheduled run finished, but it had nothing to send.`

## Settings keys

The `cron` block of `~/.sponge/config/sponge.config.json`. Everything is optional.

```json
{
  "cron": {
    "enabled": true,
    "atMissedPolicy": "run",
    "jobs": [
      {
        "id": "weekly-review",
        "name": "Weekly review",
        "schedule": { "kind": "cron", "expr": "0 9 * * 1", "tz": "Asia/Seoul" },
        "message": "Summarize last week's changes in the work folder into reports/weekly.md",
        "sessionKey": "project:daily:cli:main"
      }
    ]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `cron.enabled` | `true` | `false` stops every user schedule (made in conversation or in the settings file). sponge's own system jobs (daily summary, weekly maintenance, …) run regardless of this key |
| `cron.atMissedPolicy` | `"run"` | For a one-time schedule that passed while down: `"run"` (run on start) or `"notify"` (only tell). Any other value is warned about at startup and treated as `"run"` |
| `cron.jobs[]` | none | Schedules written in the settings file. Fields below |

Fields of `cron.jobs[]`:

| Field | Required | Meaning |
|---|---|---|
| `id` | ✅ | Schedule id |
| `schedule` | ✅ | `{ "kind": "cron", "expr", "tz"? }` · `{ "kind": "every", "everyMs", "anchorMs"? }` · `{ "kind": "at", "at" }` |
| `message` | ✅ | The instruction sent to the agent when it fires |
| `name` | | Display name (defaults to `id`) |
| `enabled` | | `false` stops just this schedule (on by default) |
| `model` | | Model for this schedule |
| `timeoutSeconds` | | Run time limit (seconds); 10 minutes if omitted |
| `sessionKey` | | Session key that decides the project the schedule belongs to (e.g. `project:stocks:cli:main` → project `stocks`). Without it, the default project |
| `watch` | | Watch paths (repeating schedules only) |

- Schedules in the settings file are read again every time the Gateway starts. They cannot be deleted in conversation — remove them from the file and restart the Gateway.
- A schedule written wrong is the only one left out, with a warning in the log at startup (`cron.job.invalid`). If the `cron` block itself has the wrong shape, it is warned about and treated as absent.
- Settings-file schedules have no 5-minute floor; one more frequent than that only leaves a warning.
