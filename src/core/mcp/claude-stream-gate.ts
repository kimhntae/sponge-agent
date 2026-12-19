/**
 * core/mcp/claude-stream-gate.ts
 *
 * Decides, line by line, whether the output of one `claude` process may be used. Pure: no IO, one gate per process.
 *
 * **Why it exists.** The `init` event is how sponge verifies that `claude` runs with the tools it was given (the
 * second line of defense behind `--tools ""`). Checking it only when it arrived let a run whose `init` was missing
 * or malformed finish as a success, unchecked (T-1800). So nothing the model produced passes before a valid
 * `init` did. Every run that starts `claude` reads its lines through this gate, so a new way out of a run is
 * covered without a check of its own.
 *
 * **What counts as model output is decided by line type, not by content**: `assistant` and `user` lines and a
 * successful `result`. A list of block types would let the next block type the CLI adds through. A failed `result` passes:
 * before `init` it carries the CLI's own error, whose wording and resume retry must stay as they are.
 *
 * **Once closed, a gate never opens again.** A killed process can still deliver lines it had already written; those,
 * even a valid `init` among them, are dropped.
 *
 * **Limit.** The gate reads output, so it stops a run after the fact. It cannot undo or prevent a command
 * `claude` ran before it printed `init`; only `--tools ""` stands in front of that.
 */
import { parseClaudeInit, parseClaudeInitMarker, type ClaudeInit } from "../../contracts/providers/claude-stream.js";

/** Why a gate closed. `F` is the failure the run's own isolation check returned. */
export type ClaudeGateStop<F> =
  | { readonly cause: "init-malformed" }
  | { readonly cause: "output-before-init" }
  | { readonly cause: "init-rejected"; readonly failure: F };

export type ClaudeGateVerdict<F> =
  /** The caller handles the line. */
  | { readonly kind: "pass" }
  /** The caller kills the process and fails the run. Returned at most once per gate. */
  | { readonly kind: "stop"; readonly stop: ClaudeGateStop<F> }
  /** The gate is closed; the caller ignores the line. */
  | { readonly kind: "drop" };

export type ClaudeStreamGate<F> = {
  readonly read: (line: Readonly<Record<string, unknown>>) => ClaudeGateVerdict<F>;
  /** True until the first `init` line or the first stop. */
  readonly isWaiting: () => boolean;
};

/**
 * Whether a `result` line reports success. The gate and every caller use this one reading: if they differed,
 * a line the gate took for an error could end a run as a success.
 */
export function isClaudeSuccessResult(result: { readonly is_error?: unknown; readonly subtype?: unknown }): boolean {
  return !result.is_error && result.subtype === "success";
}

function isModelOutput(line: Readonly<Record<string, unknown>>): boolean {
  if (line["type"] === "assistant" || line["type"] === "user") return true;
  return line["type"] === "result" && isClaudeSuccessResult({ is_error: line["is_error"], subtype: line["subtype"] });
}

/**
 * `checkInit` is the run's own isolation check on a valid `init`: it returns the failure, or undefined when the
 * isolation holds. It runs on every `init` line, not only the first.
 */
export function createClaudeStreamGate<F>(checkInit: (init: ClaudeInit) => F | undefined): ClaudeStreamGate<F> {
  let state: "waiting" | "open" | "closed" = "waiting";
  const close = (stop: ClaudeGateStop<F>): ClaudeGateVerdict<F> => {
    state = "closed";
    return { kind: "stop", stop };
  };
  return {
    isWaiting: () => state === "waiting",
    read(line) {
      if (state === "closed") return { kind: "drop" };
      if (parseClaudeInitMarker(line).ok) {
        const init = parseClaudeInit(line);
        if (!init.ok) return close({ cause: "init-malformed" });
        const failure = checkInit(init.value);
        if (failure !== undefined) return close({ cause: "init-rejected", failure });
        state = "open";
        return { kind: "pass" };
      }
      if (state === "waiting" && isModelOutput(line)) return close({ cause: "output-before-init" });
      return { kind: "pass" };
    },
  };
}
