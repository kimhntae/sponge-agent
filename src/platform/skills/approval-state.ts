/**
 * platform/skills/approval-state.ts
 *
 * Reads the project skill approval record (`state/projects/<name>/skill-approvals.json`) and asks
 * `core/skills/skill-approval.ts` for a verdict. One reader so the loader (which skills load), `/skills list` and
 * `skill_status` agree about the same skill: if one read the record differently, a skill could be listed as on while
 * the model never sees it. Where the record is comes from the injected `SkillApprovalsLocator`.
 */
import fs from "node:fs";
import type { NewerFormat } from "../../contracts/persisted-format.js";
import {
  newerApprovalManifestFormat,
  parseApprovalManifest,
  type ApprovalManifest,
} from "../../contracts/skills/approval.js";
import { isSkillApproved, skillApprovalState, type SkillApprovalState } from "../../core/skills/skill-approval.js";
import { isNotFound } from "../fs/errors.js";

/**
 * What reading the approval record gave (T-1616):
 * - `read` — the record (a missing file is an empty record: nothing approved yet).
 * - `newer` — a newer build wrote it (`newerApprovalManifestFormat`, the same judgment the Gateway's start scan
 *   uses). It approves nothing here — a field the newer build added could be one that withdraws an approval — and
 *   it is never written. The places that tell a person or the model say so instead of "broken": deleting it would
 *   lose the approvals made in the newer build, and `/skills approve` cannot fix it in this build.
 * - `broken` — anything else that does not parse.
 */
export type ApprovalRecordRead =
  | { readonly kind: "read"; readonly manifest: ApprovalManifest }
  | { readonly kind: "newer"; readonly newer: NewerFormat }
  | { readonly kind: "broken" };

/** Reads the approval record at `recordFile`. An unreadable file (other than missing) throws — the caller decides. */
export function readApprovalRecord(recordFile: string): ApprovalRecordRead {
  let raw: string;
  try {
    raw = fs.readFileSync(recordFile, "utf-8");
  } catch (error) {
    if (isNotFound(error)) return { kind: "read", manifest: {} };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // A broken file reads as unknown, not as an error: one damaged file must not break every skill lookup.
    void error;
    return { kind: "broken" };
  }
  const manifest = parseApprovalManifest(parsed);
  if (manifest !== undefined) return { kind: "read", manifest };
  const newer = newerApprovalManifestFormat(parsed);
  return newer === undefined ? { kind: "broken" } : { kind: "newer", newer };
}

/** The manifest a read gave, or `undefined` (unknown — approves nothing) for a newer or broken record. */
export function manifestOfRead(read: ApprovalRecordRead): ApprovalManifest | undefined {
  return read.kind === "read" ? read.manifest : undefined;
}

/**
 * The approval record at `recordFile` as a manifest. A missing file is an empty record (nothing approved yet); a
 * newer or broken file is `undefined` (unknown), so a damaged file is never mistaken for "no approvals". An
 * unreadable file (other than missing) throws — the caller decides.
 */
export function readApprovalRecordFile(recordFile: string): ApprovalManifest | undefined {
  return manifestOfRead(readApprovalRecord(recordFile));
}

/** Where one project skill name stands — active folder, draft, and the record read from disk. */
export function readSkillApprovalState(
  store: {
    hasActive(root: string, name: string): boolean;
    hasDraft(root: string, name: string): boolean;
    readApprovalRecord(root: string): ApprovalRecordRead;
  },
  skillsRoot: string,
  skillName: string,
): SkillApprovalState {
  const active = store.hasActive(skillsRoot, skillName);
  const record = active ? store.readApprovalRecord(skillsRoot) : undefined;
  return skillApprovalState({
    active,
    draft: store.hasDraft(skillsRoot, skillName),
    approved: record !== undefined && isSkillApproved(manifestOfRead(record), skillName),
    recordNewer: record?.kind === "newer",
  });
}
