/**
 * contracts/projects/rollback-candidate.ts
 *
 * Persisted rollback candidates — managed-file writes judged contaminated (provenance + low-severity
 * injection signature in the added lines), waiting for the owner's decision at the start of their
 * next 1:1 run. One file per project in the state folder (outside the home, so the agent cannot
 * read or change it).
 *
 * `version` is part of the format so a later change can read old files instead of discarding them.
 * `file` is kept as a plain string: which names count as managed files is core knowledge
 * (`core/projects/file-contracts.ts`), so the reader checks it there rather than copying the list here.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { persistedFormat } from "../persisted-format.js";

export const ROLLBACK_CANDIDATES_VERSION = 1;

/** One tool result in the same session that carried a low-severity signature. The text itself is not kept. */
export const IngestionSchema = Type.Object(
  {
    runId: Type.String({ minLength: 1 }),
    toolName: Type.String({ minLength: 1 }),
    signatureIds: Type.Array(Type.String({ minLength: 1 })),
    /** Epoch ms. */
    at: Type.Number(),
  },
  { additionalProperties: false },
);
export type Ingestion = Static<typeof IngestionSchema>;

export const RollbackCandidateSchema = Type.Object(
  {
    file: Type.String({ minLength: 1 }),
    /** Content just before the earliest contaminated write — the rollback target. */
    preImage: Type.String(),
    /** Content right after the latest contaminated write — used to tell whether the file changed since. */
    afterImage: Type.String(),
    /** Ingestions that preceded the contaminated writes, merged without duplicates. */
    sources: Type.Array(IngestionSchema),
    /** Signatures found in the added lines, merged without duplicates. */
    signatureIds: Type.Array(Type.String({ minLength: 1 })),
    /** Lines the contaminated writes added (what the approval window shows). */
    addedLines: Type.Array(Type.String()),
    firstAt: Type.Number(),
    lastAt: Type.Number(),
  },
  { additionalProperties: false },
);
export type RollbackCandidate = Static<typeof RollbackCandidateSchema>;

export const RollbackCandidateFileSchema = Type.Object(
  {
    version: Type.Literal(ROLLBACK_CANDIDATES_VERSION),
    items: Type.Array(RollbackCandidateSchema),
  },
  { additionalProperties: false },
);
export type RollbackCandidateFile = Static<typeof RollbackCandidateFileSchema>;

/** Returns `undefined` on a schema mismatch instead of throwing; the store logs it and treats the file as empty. */
export function parseRollbackCandidateFile(raw: unknown): RollbackCandidateFile | undefined {
  return Value.Check(RollbackCandidateFileSchema, raw) ? raw : undefined;
}

/** How the store reads the file — the newer-file rule included (`contracts/persisted-format.ts`). */
export const rollbackCandidateFileFormat = persistedFormat(RollbackCandidateFileSchema);
