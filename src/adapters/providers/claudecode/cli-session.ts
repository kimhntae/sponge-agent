/**
 * adapters/providers/claudecode/cli-session.ts
 *
 * Decides whether a claudecode run may continue the Claude Code CLI session of the previous turn
 * (`--resume <id>`, sending only this turn) or must start a new one (`--session-id <id>`, sending the whole
 * history as one flat block). Pure: no IO, the new id is passed in.
 *
 * **Why continue the CLI session at all.** A flat prompt is one text block, and the prompt cache only
 * matches on block boundaries, so the whole history was written to the cache again on every turn. A resumed
 * session loads the earlier turns as real messages and they are read from the cache (measured 2026-11-17
 * on claude 2.1.326: turn 2 cache read 2,552 → 12,036 tokens, cache write 10,017 → 572). Splitting one user
 * message into several blocks, or feeding assistant lines through stream-json, did not help — the CLI marks
 * only the last block, and ignores assistant lines.
 *
 * **Why this judgment, and not "resume whenever there is a record".** sponge's transcript stays the
 * source of the conversation; the CLI's own session file is only a cache of it. Compaction (history
 * replaced), an injected line, a failover turn on another provider or a session reset all change the
 * history's length, its earlier part, or the session id, and any of them makes the CLI copy diverge from
 * sponge's. So a resume needs: same session id and working folder, exactly two new entries (this run's user
 * line and answer, in that order), and an unchanged fingerprint of everything before them.
 *
 * **A session a picture was sent to is not continued.** The CLI keeps the picture inside its session files, so the
 * executor removes that session when the run ends (`cli-session-files.ts`, T-1869) and leaves a `discarded` mark in
 * place of the record. The next turn then starts fresh with its own reason, so the resume log says why.
 *
 * The two new entries' **content is not compared** with what was sent and received: the rendered history
 * adds channel marks, tool lines and truncation (`app/agent/transcript-history.ts`), so it never equals the
 * sent turn letter for letter, and comparing it would make resume never happen.
 */
import { createHash } from "node:crypto";

type HistoryEntry = { readonly role: "user" | "assistant"; readonly content: string };

/** What the last successful conversation run left for its session key. */
export type CliSessionRecord = {
  readonly cliSessionId: string;
  readonly sessionId: string;
  readonly workingDir: string | undefined;
  /** Length of the history that run was given (its own user line and answer come right after). */
  readonly historyLength: number;
  /** Fingerprint of that whole history. */
  readonly historyFingerprint: string;
};

/** Left in place of a record when the run's CLI session was removed because a picture was sent to it. */
export type DiscardedCliSession = { readonly discarded: "picture" };

/** What a conversation's last run left: a session to continue, or the mark that it was removed. */
export type CliSessionState = CliSessionRecord | DiscardedCliSession;

export type CliSessionInput = {
  readonly sessionId: string;
  readonly workingDir: string | undefined;
  readonly history: ReadonlyArray<HistoryEntry>;
};

export type FreshReason =
  | "no-record"
  | "picture-discarded"
  | "session-changed"
  | "working-dir-changed"
  | "length-mismatch"
  | "unexpected-roles"
  | "fingerprint-mismatch";

export type CliSessionPlan =
  | { readonly mode: "resume"; readonly id: string }
  | { readonly mode: "fresh"; readonly id: string; readonly reason: FreshReason };

export function planCliSession(
  record: CliSessionState | undefined,
  input: CliSessionInput,
  newId: string,
): CliSessionPlan {
  const fresh = (reason: FreshReason): CliSessionPlan => ({ mode: "fresh", id: newId, reason });
  if (!record) return fresh("no-record");
  if ("discarded" in record) return fresh("picture-discarded");
  if (record.sessionId !== input.sessionId) return fresh("session-changed");
  if (record.workingDir !== input.workingDir) return fresh("working-dir-changed");
  const L = record.historyLength;
  if (input.history.length !== L + 2) return fresh("length-mismatch");
  if (input.history[L]?.role !== "user" || input.history[L + 1]?.role !== "assistant") {
    return fresh("unexpected-roles");
  }
  if (fingerprint(input.history.slice(0, L)) !== record.historyFingerprint) return fresh("fingerprint-mismatch");
  return { mode: "resume", id: record.cliSessionId };
}

/** The record a successful run leaves: the history it was given, under the CLI session it ran in. */
export function recordAfterSuccess(cliSessionId: string, input: CliSessionInput): CliSessionRecord {
  return {
    cliSessionId,
    sessionId: input.sessionId,
    workingDir: input.workingDir,
    historyLength: input.history.length,
    historyFingerprint: fingerprint(input.history),
  };
}

function fingerprint(history: ReadonlyArray<HistoryEntry>): string {
  return createHash("sha256")
    .update(JSON.stringify(history.map((e) => [e.role, e.content])))
    .digest("hex");
}
