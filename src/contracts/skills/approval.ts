/**
 * contracts/skills/approval.ts
 *
 * Schema for the project skill approval record (`state/projects/<name>/skill-approvals.json`, the path built by
 * `core/config/data-layout.ts`). It is external input, so it is validated only here. It is a disk file, and its
 * contents are the proof of human approval.
 *
 * ## Why a record is needed
 *
 * "A SKILL.md is in the project's `skills/` folder" does not mean a person approved it: the owner's chat may write
 * that folder with file tools and the shell (spec PM-02), and `InjectionWritePolicy` only *scans* those writes.
 * So a project skill is loaded only when this record has an entry for its folder name (T-1179 — the loader reads it
 * through `platform/skills/approval-state.ts`). The entry is the approval; its content is not compared later —
 * editing an approved skill in the owner's chat takes effect at once (owner decision 2026-11-09).
 *
 * ## Integrity of the record itself
 *
 * It lives in the project's state folder, outside the home (spec WM-02, T-1559): the seal refuses every model tool
 * and every shell write there, on every trust axis, by location — no rule names this file. Only the human `/skills`
 * commands write it (approve, delete, restore), from the gateway process.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { newerFormatOf, persistedFormatWith, RESERVED_VERSION_KEY, type NewerFormat } from "../persisted-format.js";

/**
 * The approval record of a project skills folder, or `undefined` when the folder is not a project's skills folder
 * (then no project skill loads and no approval is written — fail-closed). Built by the assembly from
 * `DataLayout.skillApprovalsFileOf`; the skill code receives only the folder, so it never builds this path itself.
 */
export type SkillApprovalsLocator = (skillsDir: string) => string | undefined;

export const SkillApprovalEntrySchema = Type.Object(
  {
    /** Approval time (ISO 8601). Recorded so people can read the history; not used in decisions. */
    approvedAt: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

/**
 * Skill name → approval record.
 *
 * `additionalProperties` enforces the value shape. Keys are skill folder names, unknown in advance; a wrong
 * shape reads as a broken file, which loads no project skill (fail-closed) instead of guessing.
 *
 * `$version` is the file format version (T-1657, `RESERVED_VERSION_KEY` in `contracts/persisted-format.ts`): no
 * skill name can start with `$`. Read, not written — a file without it is version 1. A build that changes the
 * format (a top-level field, an entry's shape) writes a higher one, which this build reads as a
 * newer record (read-only, told at start) instead of a broken one. Existing records are not rewritten.
 */
export const ApprovalManifestSchema = Type.Object(
  { [RESERVED_VERSION_KEY]: Type.Optional(Type.Literal(1)) },
  { additionalProperties: SkillApprovalEntrySchema },
);

export type SkillApprovalEntry = Static<typeof SkillApprovalEntrySchema>;
export type ApprovalManifest = Record<string, SkillApprovalEntry>;

const parseMarkedManifest = parserFor(ApprovalManifestSchema);

const approvalManifestFormat = persistedFormatWith<ApprovalManifest>(ApprovalManifestSchema, (raw) => {
  const read = parseMarkedManifest(raw);
  if (!read.ok) return read;
  const { [RESERVED_VERSION_KEY]: marker, ...entries } = read.value;
  void marker;
  return { ok: true, value: entries };
});

/**
 * Returns the validated manifest, or `undefined` if the version or the shape is wrong — **never an empty object.**
 * An empty object means "nothing is approved," while a broken file means "unknown." Mixing the two would
 * let a broken file silently read as "no approval" and lose the reason. The known view of a newer record is not
 * used either (see `newerApprovalManifestFormat`).
 *
 * The version marker is left out, so the result is skill names only: every write starts from it and so never
 * writes the marker, and code that walks the names never meets it.
 */
export function parseApprovalManifest(raw: unknown): ApprovalManifest | undefined {
  const read = approvalManifestFormat.parse(raw);
  return read.ok ? read.value : undefined;
}

/**
 * Whether a newer build wrote the record (T-1542, `contracts/persisted-format.ts`). Only the Gateway's start scan
 * asks: the loader keeps reading such a file as "unknown" — no project skill loads — because a field a newer
 * build added to an approval could be one that withdraws it, and reading the approval without it would restore it.
 */
export function newerApprovalManifestFormat(raw: unknown): NewerFormat | undefined {
  return newerFormatOf(ApprovalManifestSchema, raw);
}
