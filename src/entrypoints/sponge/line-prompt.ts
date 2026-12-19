/**
 * The line reader behind the first-project questions of `sponge chat` (`commands/first-project.ts`).
 *
 * Why it exists: on Ctrl+C or Ctrl+D in terminal mode, Node's promise readline closes the interface and rejects the
 * pending `question` with an `AbortError`. Nobody caught it, so the first run of `sponge chat` printed Node's stack
 * (T-1903). Ending the input is the user's answer, so this reader resolves it as `null`.
 *
 * What counts as "the input ended": the interface was closed by something other than our own `close()` — the
 * observed state, not the error's name. The pending question is settled from the `close` event, not from the
 * rejection: when the input stream ends instead (Node 24), readline closes without ever settling the question.
 * Any other rejection is passed on unchanged, so an unrelated failure is never mistaken for the user stopping.
 */
import readline from "node:readline/promises";
import type { FirstProjectPrompt } from "./commands/first-project.js";

export interface LinePromptStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  /** Forces readline's terminal mode (key handling such as Ctrl+C); defaults to whether `output` is a terminal. */
  readonly terminal?: boolean;
}

export function openLinePrompt(streams: LinePromptStreams): FirstProjectPrompt {
  const rl = readline.createInterface({
    input: streams.input,
    output: streams.output,
    ...(streams.terminal === undefined ? {} : { terminal: streams.terminal }),
  });
  let closedByUs = false;
  let inputEnded = false;
  let endPending: (() => void) | undefined;
  rl.on("close", () => {
    if (closedByUs) return;
    inputEnded = true;
    endPending?.();
  });
  return {
    question: async (question) => {
      if (inputEnded) return null;
      const ended = new Promise<null>((resolve) => {
        endPending = () => resolve(null);
      });
      const answered = rl.question(question).catch((err: unknown) => {
        if (inputEnded) return null;
        throw err;
      });
      try {
        return await Promise.race([answered, ended]);
      } finally {
        endPending = undefined;
      }
    },
    close: () => {
      if (inputEnded || closedByUs) return;
      closedByUs = true;
      rl.close();
    },
  };
}
