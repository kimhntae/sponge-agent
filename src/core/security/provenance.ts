/**
 * core/security/provenance.ts
 *
 * Provenance + rollback judgments for managed-file writes (agent-injection-defense WS-3). Pure.
 *
 * Why this exists: high-severity injection is already denied before a write and reverted right after
 * it. Below that line a write is allowed, and a low-severity phrase that arrived in a tool result can
 * be copied into a managed file that every later session reads as instructions. Locking the files
 * would also block legitimate updates, so the loop is "record where it came from → flag → let the
 * owner roll it back".
 *
 * - A write is a **contamination candidate** only when both hold: the session ingested a tool result
 *   carrying a low-severity signature, and the lines this write **added** carry one. Lines that were
 *   already in the file do not count, so one old line does not flag every later write.
 * - A candidate is kept per file and pins the content from **before the earliest** contaminated write:
 *   a second contaminated write must not become the rollback target, or rolling back would keep the
 *   first contamination.
 */
import type { Ingestion, RollbackCandidate } from "../../contracts/projects/rollback-candidate.js";
import { findInjectedLines } from "../projects/distill.js";
import { scanUntrustedContent } from "./untrusted-content-scanner.js";

/** Ingestions remembered per session; the oldest is dropped beyond this. */
export const INGESTIONS_PER_SESSION = 20;

/**
 * Candidates kept per managed file. Only 1 is supported: `applyContaminatedWrite` always merges into the
 * file's existing candidate, so raising this above 1 would never produce a second candidate.
 */
export const ROLLBACK_CANDIDATES_PER_FILE = 1;

/** The approval window shows at most this many added lines, each cut to this length. */
export const ROLLBACK_WINDOW_MAX_LINES = 10;
export const ROLLBACK_WINDOW_MAX_LINE_LENGTH = 200;

export type ContaminationJudgement = {
  readonly addedSignatureIds: readonly string[];
  /** Added lines that carry a signature, in order of appearance. */
  readonly addedLines: readonly string[];
};

/**
 * Whether this write is a contamination candidate. Only low-severity findings reach here in practice:
 * a high one is reverted by the write guard before this is asked.
 */
export function judgeContaminatedWrite(input: {
  readonly ingestions: readonly Ingestion[];
  readonly before: string;
  readonly after: string;
}): ContaminationJudgement | null {
  if (input.ingestions.length === 0) return null;
  const signatureIds: string[] = [];
  const lines: string[] = [];
  for (const line of findInjectedLines(input.before, input.after)) {
    const scan = scanUntrustedContent(line);
    if (!scan.detected) continue;
    lines.push(line);
    for (const finding of scan.findings) {
      if (!signatureIds.includes(finding.signatureId)) signatureIds.push(finding.signatureId);
    }
  }
  if (lines.length === 0) return null;
  return { addedSignatureIds: signatureIds, addedLines: lines };
}

function sameIngestion(a: Ingestion, b: Ingestion): boolean {
  return a.runId === b.runId && a.toolName === b.toolName && a.at === b.at;
}

function union<T>(base: readonly T[], extra: readonly T[], same: (a: T, b: T) => boolean): T[] {
  const out = [...base];
  for (const item of extra) {
    if (!out.some((known) => same(known, item))) out.push(item);
  }
  return out;
}

export type ContaminatedWrite = {
  readonly file: string;
  readonly before: string;
  readonly after: string;
  readonly judgement: ContaminationJudgement;
  readonly ingestions: readonly Ingestion[];
  readonly at: number;
};

/**
 * Folds one contaminated write into a file's candidate. An existing candidate keeps its `preImage`
 * and `firstAt`; sources, signatures and added lines are merged, and `afterImage` moves to this write.
 */
export function mergeCandidate(existing: RollbackCandidate | undefined, write: ContaminatedWrite): RollbackCandidate {
  if (!existing) {
    return {
      file: write.file,
      preImage: write.before,
      afterImage: write.after,
      sources: union([], write.ingestions, sameIngestion),
      signatureIds: [...write.judgement.addedSignatureIds],
      addedLines: [...write.judgement.addedLines],
      firstAt: write.at,
      lastAt: write.at,
    };
  }
  return {
    ...existing,
    afterImage: write.after,
    sources: union(existing.sources, write.ingestions, sameIngestion),
    signatureIds: union(existing.signatureIds, write.judgement.addedSignatureIds, (a, b) => a === b),
    addedLines: union(existing.addedLines, write.judgement.addedLines, (a, b) => a === b),
    lastAt: write.at,
  };
}

/**
 * A project's candidate list after one contaminated write: that file's candidate is merged and the
 * per-file cap is applied (at most one candidate per file survives). Other files' candidates are untouched.
 */
export function applyContaminatedWrite(
  candidates: readonly RollbackCandidate[],
  write: ContaminatedWrite,
): RollbackCandidate[] {
  const sameFile = candidates.filter((c) => c.file === write.file);
  const others = candidates.filter((c) => c.file !== write.file);
  const merged = mergeCandidate(sameFile[sameFile.length - 1], write);
  const kept = [...sameFile.slice(0, -1), merged].slice(-ROLLBACK_CANDIDATES_PER_FILE);
  return [...others, ...kept];
}

/** Whether the file still holds what the last contaminated write left. A missing file has changed. */
export function reviewState(candidate: RollbackCandidate, current: string | undefined): "intact" | "changed-since" {
  return current === candidate.afterImage ? "intact" : "changed-since";
}

/** The added lines as the approval window shows them: capped in count and length. */
export function windowLines(lines: readonly string[]): string[] {
  return lines
    .slice(0, ROLLBACK_WINDOW_MAX_LINES)
    .map((line) =>
      line.length > ROLLBACK_WINDOW_MAX_LINE_LENGTH ? `${line.slice(0, ROLLBACK_WINDOW_MAX_LINE_LENGTH - 1)}…` : line,
    );
}
