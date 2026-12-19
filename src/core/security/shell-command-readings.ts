/**
 * core/security/shell-command-readings.ts
 *
 * Reads one bash command **once** for the policies — pure, no IO.
 *
 * The tool-call funnel declares a call's paths once and hands the same value to every policy and hook
 * (`adapters/providers/_common/tool-executor.ts`). A bash command is read the same way: the funnel calls
 * `readShellCommandReadings` and puts the result on `PolicyContext.shell`, and a policy reads its pieces from
 * there instead of calling the lexer itself (T-1585, user decision 2026-11-26: the facts are shared, each check
 * keeps its own decision). No rule is added here — the pieces are exactly the lexer readings
 * (`shell-write-targets.ts`) and the position of each is exactly `readCommandPosition`.
 *
 * Code above core must not import the lexer readings; `test/tooling/shell-lexer-imports.test.ts` fails when it
 * does. This function is the door they use instead.
 */
import type { ShellCommandReadings } from "../../contracts/security/shell-reading.js";
import { readCommandPosition } from "./shell-command-reading.js";
import { readShellArguments, readShellPieces } from "./shell-write-targets.js";

export function readShellCommandReadings(command: string): ShellCommandReadings {
  return {
    command,
    pieces: readShellPieces(command).map((piece) => ({ ...piece, position: readCommandPosition(piece.words) })),
    arguments: readShellArguments(command).map((words) => ({ words, position: readCommandPosition(words) })),
  };
}
