/**
 * The one system message a CLI `!command` leaves on screen: stdout, then stderr, then a non-zero exit code.
 * Kept apart from running the command (`platform/process/local-shell.ts`) because the wording is the CLI's own.
 */
import type { LocalShellResult } from "../../platform/process/local-shell.js";

export function formatShellResult(result: LocalShellResult): string {
  if (result.kind === "failed") return `(failed to start: ${result.message})`;
  if (result.kind === "aborted") {
    const partial = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join("\n");
    return (partial ? `${partial}\n` : "") + "[interrupted]";
  }
  const out = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join("\n");
  const exitHint = result.code !== 0 ? ` [exit ${result.code}]` : "";
  return (out || "(no output)") + exitHint;
}
