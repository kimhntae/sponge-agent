/**
 * adapters/channels/cli/bash-output-preview.ts
 *
 * What a tool block previews of a `bash` result that succeeded (T-2383).
 *
 * The result text is written for the model (`formatOutput` in `adapters/tools/bash/shared.ts`): stdout first, then
 * stderr, the exit code and the cwd, with notices before or after. A block shows the last lines of a result, so a
 * command that worked always showed `(none)`, `exit code: 0` and the cwd, and hid what it printed. The text stays as the
 * model needs it; this reads it back for the screen. The unit test feeds it real `formatOutput` text, so a change of
 * that shape fails there.
 *
 * Only a success with something on stdout is read. Everything else — a failure, whose stderr and exit code are the
 * news, a command that printed nothing, a refusal or a timeout, a text of another shape — gives `null`, and the
 * block shows the end of the whole text as for any other tool.
 *
 * A command may print lines that look like these sections, so the last exit code and the last stderr section are taken
 * as the real ones: a failed command that printed an old result is not drawn as a success.
 */

const STDOUT_LABEL = "stdout:\n";
const STDERR_LABEL = "\n\nstderr:\n";
const EXIT_LABEL = "\n\nexit code: ";
const EMPTY_SECTION = "(none)";

export type BashOutputPreview = {
  /** Every stdout line that is not blank. */
  readonly lines: string[];
  /** How many lines of stderr and of notices there are besides: told as hidden, not shown. */
  readonly otherLines: number;
};

function filledLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

export function bashOutputPreview(output: string): BashOutputPreview | null {
  const exitAt = output.lastIndexOf(EXIT_LABEL);
  if (exitAt === -1) return null;
  const ending = /^0\ncwd: [^\n]*/.exec(output.slice(exitAt + EXIT_LABEL.length));
  if (ending === null) return null;
  const noticesAfter = output.slice(exitAt + EXIT_LABEL.length + ending[0].length);

  const sections = output.slice(0, exitAt);
  const stderrAt = sections.lastIndexOf(STDERR_LABEL);
  if (stderrAt === -1) return null;
  const stderr = sections.slice(stderrAt + STDERR_LABEL.length);

  const beforeStderr = sections.slice(0, stderrAt);
  const stdoutAt = beforeStderr.startsWith(STDOUT_LABEL) ? 0 : beforeStderr.indexOf(`\n${STDOUT_LABEL}`) + 1;
  if (stdoutAt === 0 && !beforeStderr.startsWith(STDOUT_LABEL)) return null;
  const noticesBefore = beforeStderr.slice(0, stdoutAt);
  const stdout = beforeStderr.slice(stdoutAt + STDOUT_LABEL.length);

  const lines = stdout === EMPTY_SECTION ? [] : filledLines(stdout);
  if (lines.length === 0) return null;
  const stderrLines = stderr === EMPTY_SECTION ? [] : filledLines(stderr);
  return { lines, otherLines: filledLines(noticesBefore).length + stderrLines.length + filledLines(noticesAfter).length };
}
