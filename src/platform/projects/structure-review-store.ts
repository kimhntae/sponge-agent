/**
 * platform/projects/structure-review-store.ts
 *
 * File IO of the weekly structure review's three files (spec WM-04): when the review last reached
 * an answer, the proposal that waits for the user, and the last application. They live in the
 * project's state folder, outside the project folder — the agent cannot read or edit them, so the
 * plan the user is shown is the plan the harness stored. Paths come from `core/config/data-layout.ts`.
 *
 * **A file that cannot be read as what it should be is treated as absent**, with one warning. That
 * covers broken JSON, a shape the schema rejects, and a proposal or record edited by hand so that
 * an operation points at the skeleton or outside the project folder (`isStoredOpSafe`). The
 * weekly structure review job reads these on every round; one damaged file must not stop it.
 *
 * Reading never moves a file. A write follows the shared policy (`platform/fs/json-file.ts`): a file that
 * reads as broken (unsafe operations included) is moved aside to `<file>.corrupt-<ms>` first — the applied
 * record is what undo needs — and a file that cannot be read at all is not written over (returns false).
 * A write that fails leaves the previous file as it was (temp file, then rename) and returns false.
 *
 * A file a newer build wrote is neither moved nor written (T-1542): it reads as its known view when it has
 * one (otherwise as absent), its writes return false, and it is never told as damage — the Gateway's start scan
 * tells the owner about it.
 *
 * The owner hears about a damaged file through `onProblem` (T-1318): once when a broken file is moved aside
 * (at the write — reading never moves it), and each time an unreadable one is met (the receiver tells the
 * owner once per gateway start).
 */
import fs from "node:fs";
import path from "node:path";
import type { StructureReviewLayout } from "../../core/config/data-layout.js";
import {
  structureAppliedRecordFormat,
  structureProposalFormat,
  structureReviewStateFormat,
  type StructureAppliedRecord,
  type StructureProposal,
  type StructureReviewState,
} from "../../contracts/projects/structure-review.js";
import { isNewerParse, type PersistedFormat } from "../../contracts/persisted-format.js";
import { isStoredOpSafe } from "../../core/projects/structure-review.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { UserStoreProblemListener } from "../../contracts/projects/user-store-problem.js";

export interface StructureReviewStoreOptions {
  readonly layoutOf: (projectId: string) => StructureReviewLayout;
  readonly logger?: StructuredLogger;
  /** Replaces the atomic write (tests). */
  readonly writeFile?: (file: string, content: string) => void;
  /** Clock for the names of quarantined copies. Defaults to the system clock. */
  readonly now?: () => number;
  /** Told about a moved-aside or unreadable file (T-1318). */
  readonly onProblem?: UserStoreProblemListener;
}

const UNSAFE_OPERATION = "unsafe_operation";

/**
 * A stored plan whose operations point at the skeleton or outside the project folder reads as broken. The known
 * view of a newer file is held to the same check: an unsafe one is dropped, not offered.
 */
function withSafeOps<T>(format: PersistedFormat<T>, safe: (value: T) => boolean): PersistedFormat<T> {
  return {
    parse: (input) => {
      const parsed = format.parse(input);
      if (parsed.ok) return safe(parsed.value) ? parsed : { ok: false, issues: [{ path: "/ops", message: UNSAFE_OPERATION }] };
      if (isNewerParse(parsed) && parsed.known !== undefined && !safe(parsed.known)) {
        return { ok: false, issues: parsed.issues, newer: parsed.newer };
      }
      return parsed;
    },
  };
}

const proposalFormat = withSafeOps(structureProposalFormat, (proposal) => proposal.ops.every(isStoredOpSafe));
const appliedFormat = withSafeOps(structureAppliedRecordFormat, (record) =>
  record.ops.every((entry) => isStoredOpSafe(entry.op)),
);

export class StructureReviewStore {
  private readonly write: (file: string, content: string) => void;

  constructor(private readonly options: StructureReviewStoreOptions) {
    this.write = options.writeFile ?? writeFileAtomic;
  }

  readState(projectId: string): StructureReviewState | undefined {
    return this.read(projectId, this.options.layoutOf(projectId).stateFile, structureReviewStateFormat);
  }

  writeState(projectId: string, state: StructureReviewState): boolean {
    return this.save(projectId, this.options.layoutOf(projectId).stateFile, state, structureReviewStateFormat);
  }

  readProposal(projectId: string): StructureProposal | undefined {
    return this.read(projectId, this.options.layoutOf(projectId).proposalFile, proposalFormat);
  }

  writeProposal(projectId: string, proposal: StructureProposal): boolean {
    return this.save(projectId, this.options.layoutOf(projectId).proposalFile, proposal, proposalFormat);
  }

  /** Removes the waiting proposal. Returns false only when a file is there and could not be removed. */
  deleteProposal(projectId: string): boolean {
    try {
      fs.rmSync(this.options.layoutOf(projectId).proposalFile, { force: true });
      return true;
    } catch (error) {
      this.warn("proposal.json", error instanceof Error ? error.name : "unknown");
      return false;
    }
  }

  readApplied(projectId: string): StructureAppliedRecord | undefined {
    return this.read(projectId, this.options.layoutOf(projectId).appliedFile, appliedFormat);
  }

  writeApplied(projectId: string, record: StructureAppliedRecord): boolean {
    return this.save(projectId, this.options.layoutOf(projectId).appliedFile, record, appliedFormat);
  }

  private read<T>(projectId: string, file: string, format: PersistedFormat<T>): T | undefined {
    const read = readJsonFile(file, format);
    if (read.kind === "ok") return read.value;
    if (read.kind === "newer") {
      this.options.logger?.warn("project.structure_review.newer_format", { file: path.basename(file) });
      return read.known;
    }
    if (read.kind !== "absent") this.warn(path.basename(file), reasonOf(read.kind, read.reason));
    if (read.kind === "unreadable") this.report(projectId, "unreadable", file);
    return undefined;
  }

  private save<T>(projectId: string, file: string, value: T, format: PersistedFormat<T>): boolean {
    const gate = prepareJsonWrite(file, format, (this.options.now ?? Date.now)());
    if (gate.kind === "refuse") {
      this.options.logger?.warn("project.structure_review.state_write_refused", { file: path.basename(file) });
      if (gate.cause === "unreadable") this.report(projectId, "unreadable", file);
      return false;
    }
    if (gate.backupPath !== undefined) {
      this.options.logger?.warn("project.structure_review.state_quarantined", {
        file: path.basename(file),
        reason: reasonOf("corrupt", gate.corruptReason ?? ""),
        backupPath: path.basename(gate.backupPath),
      });
      this.report(projectId, "corrupt", gate.backupPath);
    }
    try {
      this.write(file, JSON.stringify(value, null, 2));
      return true;
    } catch (error) {
      this.options.logger?.warn("project.structure_review.state_write_failed", {
        file: path.basename(file),
        error: error instanceof Error ? error.name : "unknown",
      });
      return false;
    }
  }

  private report(projectId: string, kind: "corrupt" | "unreadable", file: string): void {
    this.options.onProblem?.({ store: "structureReview", kind, projectId, path: file });
  }

  private warn(file: string, reason: string): void {
    this.options.logger?.warn("project.structure_review.state_unreadable", { file, reason });
  }
}

/** The warning's reason: the kind only — a parse message could quote the stored paths. */
function reasonOf(kind: "corrupt" | "unreadable", reason: string): string {
  return reason.endsWith(UNSAFE_OPERATION) ? UNSAFE_OPERATION : kind;
}
