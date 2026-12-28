/**
 * platform/config/claude-cli-env.ts
 *
 * The environment every `claude` process sponge starts gets: the claudecode executor (conversations and one-shot
 * calls) and the claude-native web search. It is `childProcessEnv()` — this process's environment minus sponge's
 * secrets — with only the absolute entries of `PATH`, and with the CLI's expansion of `@path` and its silent turn
 * reminder switched off.
 *
 * **Why `PATH` is cut** (T-2349, spec PM-35). `claude` runs in a folder agents write to, and a relative or empty entry
 * counts from that folder, so what `claude` starts by name could come from there. The rule is the one that finds `claude`
 * itself (`trustedSearchPath`). The Gateway logs once, at start, which entries were left out (`assembly/mcp-router.ts`).
 *
 * **Why `@path` expansion is off** (T-2236, measured 2026-12-24 with claude 2.1.357). The CLI reads every file or folder
 * named as `@path` anywhere in the prompt and puts the content in front of the model. It does so itself, outside sponge's
 * tools, so no policy, approval or log saw it: a group message, a scheduled run or a line in `todo.md` could read a sealed
 * file. `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` leaves the text as written. It is documented (code.claude.com/docs/en/env-vars),
 * and the prompt and the transcript stay as the user wrote them. Its sibling `CLAUDE_CODE_DISABLE_FILE_MENTIONS` is not
 * used: it replaces the content with a note telling the model to read the path, which turns a stranger's text into a request.
 *
 * It is one of two layers; the other is `CLAUDE_DENY_EVERY_READ`, the deny rule for every read, which each caller puts in
 * its own `--settings` value (the executor's `buildSettingsArgs`, the web search's arguments). Each layer was measured to
 * stop the expansion alone, for both callers, and TC-CC-27 checks them apart, so a `claude` release that drops one is
 * noticed. The rule lives here because the two layers guard one thing and change together.
 *
 * **It is always `1`, whatever the user set**: it guards a boundary, and a variable in someone's shell must not open it.
 * What else goes with it, in the CLI's session file: its token count notice and the silent turn reminder below. The
 * reminder keeps its own variable, so that it stays off if this switch ever changes meaning.
 *
 * **Why the reminder is off** (T-2001, measured 2026-12-13 with claude 2.1.34x). After five tool calls in a row without
 * any text, the CLI adds a message to the conversation asking the model to say in a word what it is doing
 * (`silent_turn_reminder` in its session file). When that lands after the last tool, the model writes that one sentence
 * instead of its answer: cc-sonnet ended without the values it had found in 18 of 73 runs, and in none of the 107 runs
 * where no reminder came last. The CLI did not send it to cc-haiku at all. sponge shows the progress itself, so nothing is
 * lost without it.
 *
 * **Why 1000.** The variable is the number of silent turns before the reminder. `0` does not switch it off (the
 * reminder still came in 11 of 16 runs), so it is a number no run reaches.
 * The CLI can also remind by elapsed time, but only when `CLAUDE_CODE_SILENT_TURN_REMINDER_SECONDS` is set: without it,
 * eight silent calls over eight minutes brought none, so that one is left alone.
 *
 * **The name is not documented.** It was read out of the CLI, so a release may drop it without a word. Look at it again
 * when TC-CC-26 finds the reminder after a `claude` upgrade, or when the CLI documents a switch of its own.
 *
 * **A reminder value the user set is kept**, as with `MCP_TOOL_TIMEOUT`; an empty one counts as not set.
 *
 * None of this is part of `childProcessEnv()`: the shell tools use that one, and a `claude` the user runs in their own
 * command must behave as it does in their terminal.
 */
import { trustedSearchPath } from "../process/resolve-command.js";
import { childProcessEnv } from "./env.js";
import { processSearchPath } from "./search-path.js";

const SILENT_TURN_REMINDER_VAR = "CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS";
const SILENT_TURN_REMINDER_TURNS = "1000";
const DISABLE_ATTACHMENTS_VAR = "CLAUDE_CODE_DISABLE_ATTACHMENTS";

/** The permission rule for every absolute path (`//` is the file system root in Claude Code's rule syntax). */
export const CLAUDE_DENY_EVERY_READ = "Read(//**)";

export function claudeCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...childProcessEnv(),
    PATH: trustedSearchPath(processSearchPath()),
    [DISABLE_ATTACHMENTS_VAR]: "1",
  };
  return env[SILENT_TURN_REMINDER_VAR] ? env : { ...env, [SILENT_TURN_REMINDER_VAR]: SILENT_TURN_REMINDER_TURNS };
}
