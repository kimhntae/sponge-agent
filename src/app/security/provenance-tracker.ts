/**
 * app/security/provenance-tracker.ts
 *
 * Remembers, per conversation (`sessionId`), which tool results carried a low-severity injection
 * signature — the "this conversation ingested third-party content" half of the WS-3 contamination
 * judgment (`core/security/provenance.ts`). Kept per conversation, not per seat: content taken in from a
 * Telegram chat stays in the context when the CLI continues the same conversation, so the judgment there
 * must still see it; a seat that moved to another conversation (`/clear`) leaves it behind.
 *
 * - Ingestion means a **low** finding in the result the model received. A high finding has already
 *   been replaced by the funnel's blocked-result text, so the model never saw it and it does not count.
 *   Text given in place of a picture counts too: its verdict comes as a second event of that call (T-2048).
 * - Kept per conversation, not per run: "write down what the calendar said" usually arrives a turn after
 *   the calendar was read. Only the signature IDs and the tool name are kept, never the text.
 * - In memory, at most `INGESTIONS_PER_SESSION` per conversation; a Gateway restart forgets them (accepted).
 *   The map is created by the assembly and handed in, so it is not process-global.
 *
 * Must be registered **before** the write guard: one bash call can both print a phrase and append it
 * to a managed file, and the write guard reads this tracker on that same `on_tool_result`.
 */
import type { HookHandler } from "../../contracts/hooks/hook-types.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import type { Ingestion } from "../../contracts/projects/rollback-candidate.js";
import { INGESTIONS_PER_SESSION } from "../../core/security/provenance.js";
import { scanToolResult } from "../../core/security/untrusted-content-scanner.js";

export type ProvenanceTracker = {
  readonly handler: HookHandler;
  ingestionsFor: (sessionId: string) => readonly Ingestion[];
};

export function createProvenanceTracker(options: {
  injectionScan?: InjectionScanConfig;
  now?: () => number;
}): ProvenanceTracker {
  const byConversation = new Map<string, Ingestion[]>();
  const now = options.now ?? Date.now;

  const handler: HookHandler = async (ctx) => {
    if (ctx.point !== "on_tool_result") return;
    if (options.injectionScan?.enabled === false) return;
    // The funnel's verdict when it sent one: what it wrapped and what counts as taken in are one judgement.
    const scan = ctx.payload.injection ?? scanToolResult(ctx.payload.toolResult);
    if (!scan.detected || scan.severity !== "low") return;
    const list = byConversation.get(ctx.payload.sessionId) ?? [];
    list.push({
      runId: ctx.payload.runId,
      toolName: ctx.payload.toolName,
      signatureIds: scan.findings.map((f) => f.signatureId),
      at: now(),
    });
    byConversation.set(ctx.payload.sessionId, list.slice(-INGESTIONS_PER_SESSION));
  };

  return {
    handler,
    ingestionsFor: (sessionId) => byConversation.get(sessionId) ?? [],
  };
}
