/**
 * platform/config/claude-cli-env.ts
 *
 * The environment every `claude` process sponge starts gets: the claudecode executor (conversations and one-shot
 * calls) and the claude-native web search. It is `childProcessEnv()` — this process's environment minus sponge's
 * secrets — with the CLI's silent turn reminder switched off.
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
 * **A value the user set is kept**, as with `MCP_TOOL_TIMEOUT`; an empty one counts as not set. That is also how
 * TC-CC-26 brings the reminder back to compare against.
 *
 * It is not part of `childProcessEnv()`: the shell tools use that one, and a `claude` the user runs in their own
 * command must behave as it does in their terminal.
 */
import { childProcessEnv } from "./env.js";

const SILENT_TURN_REMINDER_VAR = "CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS";
const SILENT_TURN_REMINDER_TURNS = "1000";

export function claudeCliEnv(): NodeJS.ProcessEnv {
  const env = childProcessEnv();
  return env[SILENT_TURN_REMINDER_VAR] ? env : { ...env, [SILENT_TURN_REMINDER_VAR]: SILENT_TURN_REMINDER_TURNS };
}
