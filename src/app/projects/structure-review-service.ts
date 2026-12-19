/**
 * app/projects/structure-review-service.ts
 *
 * Shows, applies, rejects and undoes the structure proposal of one project (spec WM-04). This is the
 * whole of `/structure`: both channels call these four methods and print what they return.
 *
 * **No model runs here.** A proposal is a stored list of operations; applying it is walking that
 * list. The class has no model dependency at all, so a Gateway without a provider can still apply
 * or undo what is waiting (`structure-proposer.ts` is the half that needs one).
 *
 * ## What holds whatever the stored files say
 *
 * - **Only a proposal the user was shown is applied.** `show` marks the proposal; a proposal the
 *   weekly round replaced since carries no mark, so `apply` and `reject` show it instead of acting.
 *   Without this, numbers the user chose on Sunday could act on a different plan on Monday.
 * - **A source that changed since it was surveyed is not moved.** Each operation carries the
 *   fingerprint the survey took; a mismatch is skipped and reported. Nothing is overwritten: an
 *   occupied destination is skipped too.
 * - **The record is written before anything moves**, with every operation `pending`, and again
 *   after each one. The proposal is removed right after that first write — a process that dies
 *   midway leaves a record to undo, not a proposal to apply twice. While a record is unfinished a
 *   new application is refused.
 * - **Undo never overwrites either.** It walks the last record backwards and puts back what has not
 *   changed since; anything else stays where it is and is reported. `STRUCTURE.md` is restored only
 *   when it still reads exactly as the application left it.
 * - **Every operation is checked again here** (`isStoredOpSafe`) and by the mover's own boundary, so
 *   a stored plan that was tampered with still cannot reach the skeleton or leave the folder.
 * - **A move from a skeleton name runs only while the user holds that name** (`skeletonNames`): the
 *   entry there is then the user's, not sponge's. Once moved, the name is released and sponge may use
 *   it; an undo that puts the entry back holds it again.
 * - **A held `STRUCTURE.md` is the user's file, so table rows never touch it.** Applying or undoing rows
 *   neither reads nor writes it while the user holds that name, or while that cannot be told; the rows
 *   are reported as blocked. A plan stored before the name was held is the one way such rows get here.
 * - **Every move that succeeded is told to the running skeleton checks** (`declaredMoves`, T-1776), right after it,
 *   and so is each empty folder an undo removed. Otherwise a command running meanwhile would end with what the undo
 *   took out of `archive/` put back there.
 * - **A destination changed by the user (`rename`) passes the same checks** as one the review chose,
 *   against the folder as it is now, before the proposal is rewritten. Nothing moves until `apply`.
 *
 * Everything is synchronous: two commands for one project cannot interleave.
 *
 * Logs carry event names and counts only — never a path or a reason sentence.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type {
  StructureAppliedOp,
  StructureAppliedRecord,
  StructureOp,
  StructureProposal,
  StructureReviewAdmin,
  StructureSkipReason,
} from "../../contracts/projects/structure-review.js";
import { applyStructureRows, type StructureRowSkip } from "../../core/projects/structure-doc.js";
import {
  applyOrder,
  archiveDestination,
  holdableSkeletonName,
  isHoldableSkeletonPath,
  isStoredOpSafe,
  pathKey,
  sameFingerprint,
} from "../../core/projects/structure-review.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { HomeMoveFailure, HomeMoverPort } from "../../platform/projects/home-mover.js";
import type { StructureReviewStore } from "../../platform/projects/structure-review-store.js";
import type { DeclaredMoves } from "./declared-moves.js";
import type { SkeletonNames } from "./skeleton-names.js";
import { structureReviewText, type StructureRenameRefusal } from "./structure-review-text.js";

/** The paths an operation reads or writes, comparable (`pathKey`). */
function opPathKeys(op: StructureOp): string[] {
  if (op.kind === "move") return [pathKey(op.from), pathKey(op.to)];
  if (op.kind === "structureRow") return [];
  return [pathKey(op.path)];
}

export interface StructureReviewServiceDeps {
  readonly store: Pick<
    StructureReviewStore,
    "readProposal" | "writeProposal" | "deleteProposal" | "readApplied" | "writeApplied"
  >;
  /** The mover bound to one project's folder. */
  readonly moverFor: (projectId: string) => HomeMoverPort;
  /** Body of the project's `STRUCTURE.md`, or `undefined` when there is none. */
  readonly readStructure: (projectId: string) => string | undefined;
  /** Replaces `STRUCTURE.md` (the caller takes its usual pre-write copy). */
  readonly writeStructure: (projectId: string, content: string) => void;
  /** The instance the skeleton checks read. */
  readonly declaredMoves: Pick<DeclaredMoves, "entryMoved" | "emptyFolderRemoved">;
  readonly now: () => Date;
  readonly locale: Locale;
  readonly logger?: StructuredLogger;
  /** The project's held skeleton names. Absent: none are held, so no move from a skeleton name runs. */
  readonly skeletonNames?: Pick<SkeletonNames, "held" | "release" | "hold">;
}

/** Whether `STRUCTURE.md` is the user's: held, or not known (`undefined`) — rows then leave it alone. */
function structureHeld(held: readonly string[] | undefined): boolean {
  return held === undefined || held.includes("STRUCTURE.md");
}

const ROW_SKIP: Record<StructureRowSkip, StructureSkipReason> = {
  already: "already",
  cap: "cap",
  invalid: "blocked",
  no_table: "blocked",
};

const MOVE_SKIP: Record<HomeMoveFailure, StructureSkipReason> = {
  outside: "blocked",
  symlink: "blocked",
  missing: "missing",
  dest_exists: "dest_exists",
  not_empty: "not_empty",
  io: "io",
};

export class StructureReviewService implements StructureReviewAdmin {
  private readonly text: ReturnType<typeof structureReviewText>;

  constructor(private readonly deps: StructureReviewServiceDeps) {
    this.text = structureReviewText(deps.locale);
  }

  usage(): string {
    return this.text.usage;
  }

  show(projectId: string): string {
    const proposal = this.deps.store.readProposal(projectId);
    const record = this.deps.store.readApplied(projectId);
    const notes: string[] = [];
    if (record && !record.finished) notes.push(this.text.unfinished);
    if (!proposal) {
      if (record && record.finished && !record.undone) notes.push(this.text.undoHint);
      return [this.text.none, ...notes].join("\n");
    }
    this.markShown(projectId, proposal);
    return [this.renderPlan(proposal), ...notes].join("\n\n");
  }

  apply(projectId: string, numbers?: readonly number[]): string {
    const { store } = this.deps;
    const previous = store.readApplied(projectId);
    if (previous && !previous.finished) return this.text.unfinished;
    const proposal = store.readProposal(projectId);
    if (!proposal) return this.text.none;
    if (proposal.shownAt === undefined) return this.showChanged(projectId, proposal);

    const chosen = numbers ?? proposal.ops.map((_op, index) => index + 1);
    if (chosen.length === 0 || chosen.some((number) => !Number.isInteger(number) || number < 1 || number > proposal.ops.length)) {
      return this.text.badNumbers(proposal.ops.length);
    }
    const selected = new Set(chosen);
    const held = this.heldNames(projectId);
    const heldKeys = new Set((held ?? []).map(pathKey));
    /** A move from a skeleton name is for a name the user holds right now, and nothing else. */
    const heldMove = (op: StructureOp): boolean => op.kind === "move" && isHoldableSkeletonPath(op.from);
    const entries: StructureAppliedOp[] = applyOrder(
      proposal.ops.flatMap((op, index) => (selected.has(index + 1) ? [{ op, number: index + 1 }] : [])),
    ).map(({ op, number }) => ({ number, op, status: "pending" }));

    const appliedAt = this.deps.now();
    const record: StructureAppliedRecord = {
      version: 1,
      appliedAt: appliedAt.toISOString(),
      finished: false,
      undone: false,
      ops: entries,
    };
    // The record first: from here on, whatever happens to this process, what may have moved is written down.
    if (!store.writeApplied(projectId, record)) return this.text.saveFailed;
    store.deleteProposal(projectId);

    const mover = this.deps.moverFor(projectId);
    const save = (): void => {
      store.writeApplied(projectId, record);
    };
    /** A dependency is met when its operation was carried out, or was already true. */
    const met = (number: number): boolean => {
      const dependency = entries.find((entry) => entry.number === number);
      return dependency?.status === "done" || (dependency?.status === "skipped" && dependency.reason === "already");
    };
    const skip = (entry: StructureAppliedOp, reason: StructureSkipReason): void => {
      entry.status = reason === "io" ? "failed" : "skipped";
      entry.reason = reason;
    };

    for (const entry of entries) {
      const { op } = entry;
      if (op.kind === "structureRow") continue;
      if (!isStoredOpSafe(op)) skip(entry, "blocked");
      else if (heldMove(op) && !heldKeys.has(pathKey(op.kind === "move" ? op.from : ""))) skip(entry, "blocked");
      else if (!op.dependsOn.every(met)) skip(entry, "dependency");
      else if (op.kind === "mkdir") {
        const made = mover.makeDir(op.path);
        if (made.ok) {
          entry.status = "done";
          entry.createdDirs = made.createdDirs;
        } else skip(entry, made.reason === "dest_exists" ? "already" : MOVE_SKIP[made.reason]);
      } else {
        const from = op.kind === "archive" ? op.path : op.from;
        const dest = op.kind === "archive" ? archiveDestination(op.path, appliedAt) : op.to;
        const current = mover.fingerprint(from);
        if (current === undefined) skip(entry, "missing");
        else if (!sameFingerprint(current, op.source)) skip(entry, "changed");
        else if (mover.exists(dest)) skip(entry, "dest_exists");
        else {
          const moved = mover.move(from, dest);
          if (moved.ok) {
            this.deps.declaredMoves.entryMoved(projectId, from, dest, current.kind);
            entry.status = "done";
            entry.dest = dest;
            entry.createdDirs = moved.createdDirs;
            const after = mover.fingerprint(dest);
            if (after) entry.moved = after;
            if (heldMove(op)) this.releaseName(projectId, from);
          } else {
            // The destination was free a moment ago, so "exists" here means a file sits where a parent folder must be.
            skip(entry, moved.reason === "dest_exists" ? "blocked" : MOVE_SKIP[moved.reason]);
          }
        }
      }
      save();
    }

    this.applyRows(projectId, record, met, skip, save, structureHeld(held));
    record.finished = true;
    save();

    const done = entries.filter((entry) => entry.status === "done").length;
    this.deps.logger?.info("project.structure_review.applied", {
      projectId,
      done,
      skipped: entries.filter((entry) => entry.status === "skipped").length,
      failed: entries.filter((entry) => entry.status === "failed").length,
    });
    return this.renderOutcome(record, this.text.appliedTitle(done, entries.length - done), done > 0 ? this.text.appliedFooter : undefined);
  }

  reject(projectId: string): string {
    const proposal = this.deps.store.readProposal(projectId);
    if (!proposal) return this.text.none;
    if (proposal.shownAt === undefined) return this.showChanged(projectId, proposal);
    this.deps.store.deleteProposal(projectId);
    this.deps.logger?.info("project.structure_review.rejected", { projectId, ops: proposal.ops.length });
    return this.text.rejected;
  }

  undo(projectId: string): string {
    const { store } = this.deps;
    const record = store.readApplied(projectId);
    if (!record || record.undone) return this.text.nothingToUndo;
    const mover = this.deps.moverFor(projectId);
    const appliedAt = new Date(record.appliedAt);
    const outcomes = new Map<number, { undone: boolean; reason?: StructureSkipReason }>();
    const save = (): void => {
      store.writeApplied(projectId, record);
    };

    // `STRUCTURE.md` was written last, so it goes back first — and only if nobody has touched it since.
    const rows = record.ops.filter((entry) => entry.op.kind === "structureRow" && entry.status === "done");
    if (rows.length > 0) {
      const doc = record.structureDoc;
      const held = structureHeld(this.heldNames(projectId));
      const restorable = !held && doc !== undefined && this.deps.readStructure(projectId) === doc.after;
      let restored = false;
      if (restorable) {
        try {
          this.deps.writeStructure(projectId, doc.before);
          restored = true;
        } catch (error) {
          this.deps.logger?.warn("project.structure_review.structure_write_failed", {
            projectId,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      }
      for (const entry of rows) {
        if (restored) entry.status = "undone";
        const reason: StructureSkipReason = held ? "blocked" : restorable ? "io" : "changed";
        outcomes.set(entry.number, restored ? { undone: true } : { undone: false, reason });
      }
      save();
    }

    for (const entry of [...record.ops].reverse()) {
      const { op } = entry;
      if (op.kind === "structureRow") continue;
      if (op.kind === "mkdir") {
        if (entry.status !== "done") continue;
        outcomes.set(entry.number, this.removeMade(mover, entry, [...(entry.createdDirs ?? [])]));
        save();
        continue;
      }
      const from = op.kind === "archive" ? op.path : op.from;
      const dest = entry.dest ?? (op.kind === "archive" ? archiveDestination(op.path, appliedAt) : op.to);
      let moved = entry.moved;
      if (entry.status === "pending") {
        // The process died around this operation. It happened if the source is gone and what sits at
        // the destination is the very entry the survey saw (a rename keeps size and times).
        if (mover.exists(from) || !sameFingerprint(mover.fingerprint(dest), op.source)) continue;
        moved = op.source;
      } else if (entry.status !== "done") continue;

      const current = mover.fingerprint(dest);
      let outcome: { undone: boolean; reason?: StructureSkipReason };
      if (current === undefined) outcome = { undone: false, reason: "missing" };
      else if (!sameFingerprint(current, moved)) outcome = { undone: false, reason: "changed" };
      else if (mover.exists(from)) outcome = { undone: false, reason: "dest_exists" };
      else {
        const back = mover.move(dest, from);
        if (back.ok) this.deps.declaredMoves.entryMoved(projectId, dest, from, current.kind);
        outcome = back.ok ? { undone: true } : { undone: false, reason: MOVE_SKIP[back.reason] };
      }
      if (outcome.undone) {
        entry.status = "undone";
        if (op.kind === "move" && isHoldableSkeletonPath(op.from)) this.holdName(projectId, op.from);
        // Folders made for this move go too, innermost first, when nothing else is in them.
        for (const dir of [...(entry.createdDirs ?? [])].reverse()) {
          if (mover.removeEmptyDir(dir).ok) this.deps.declaredMoves.emptyFolderRemoved(projectId, dir);
        }
      }
      outcomes.set(entry.number, outcome);
      save();
    }

    record.undone = true;
    record.finished = true;
    save();
    const undone = [...outcomes.values()].filter((outcome) => outcome.undone).length;
    this.deps.logger?.info("project.structure_review.undone", { projectId, undone, kept: outcomes.size - undone });

    const lines = record.ops
      .filter((entry) => outcomes.has(entry.number))
      .sort((a, b) => a.number - b.number)
      .map((entry) => {
        const outcome = outcomes.get(entry.number)!;
        const state = outcome.undone ? this.text.undone : this.text.kept(this.text.reasons[outcome.reason ?? "io"]);
        return `${entry.number}. ${this.describe(entry.op)} — ${state}`;
      });
    if (lines.length === 0) return this.text.nothingToUndo;
    return [this.text.undoneTitle(undone, outcomes.size - undone), ...lines].join("\n");
  }

  /**
   * Gives a waiting move another destination, chosen by the user before applying. The new destination must
   * pass what the review checks when it stores a plan, against the folder as it is now; a move another
   * operation relies on keeps its destination. The proposal stays shown — the user is looking at it.
   */
  rename(projectId: string, number: number, to: string): string {
    const { store } = this.deps;
    const proposal = store.readProposal(projectId);
    if (!proposal) return this.text.none;
    if (proposal.shownAt === undefined) return this.showChanged(projectId, proposal);
    if (!Number.isInteger(number) || number < 1 || number > proposal.ops.length) return this.text.badNumbers(proposal.ops.length);
    const op = proposal.ops[number - 1]!;
    const refuse = (why: StructureRenameRefusal): string => this.text.renameRefused(number, this.text.renameReasons[why]);
    if (op.kind !== "move") return refuse("not_move");
    if (proposal.ops.some((other) => other.dependsOn.includes(number))) return refuse("depended");

    const dest = to.normalize("NFC");
    const changed = { ...op, to: dest };
    const fileAtTop = op.source.kind === "file" && !dest.includes("/");
    if (!isStoredOpSafe(changed) || fileAtTop) return refuse("invalid");
    const destKey = pathKey(dest);
    const overlaps = (key: string): boolean => key === destKey || key.startsWith(`${destKey}/`) || destKey.startsWith(`${key}/`);
    const others = proposal.ops.filter((_other, index) => index !== number - 1).flatMap(opPathKeys);
    if (overlaps(pathKey(op.from)) || others.some(overlaps) || this.deps.moverFor(projectId).exists(dest)) return refuse("taken");

    const ops = proposal.ops.map((other, index) => (index === number - 1 ? changed : other));
    if (!store.writeProposal(projectId, { ...proposal, ops })) return this.text.saveFailed;
    this.deps.logger?.info("project.structure_review.renamed", { projectId });
    return [this.text.renamed(number, dest), this.renderPlan({ ...proposal, ops })].join("\n\n");
  }

  /**
   * The held skeleton names; `undefined` when the record cannot be used or written. An IO error is thrown —
   * `apply` and `undo` ask before they move or write anything. Absent `skeletonNames`: none held.
   */
  private heldNames(projectId: string): readonly string[] | undefined {
    return this.deps.skeletonNames ? this.deps.skeletonNames.held(projectId) : [];
  }

  private releaseName(projectId: string, path: string): void {
    const name = holdableSkeletonName(path);
    if (name !== undefined) this.deps.skeletonNames?.release(projectId, name);
  }

  private holdName(projectId: string, path: string): void {
    const name = holdableSkeletonName(path);
    if (name !== undefined) this.deps.skeletonNames?.hold(projectId, name);
  }

  /** Removes the folders a `mkdir` made, innermost first; stops at the first one that is not empty. */
  private removeMade(
    mover: HomeMoverPort,
    entry: StructureAppliedOp,
    createdDirs: string[],
  ): { undone: boolean; reason?: StructureSkipReason } {
    for (const dir of createdDirs.reverse()) {
      const removed = mover.removeEmptyDir(dir);
      if (!removed.ok && removed.reason !== "missing") return { undone: false, reason: MOVE_SKIP[removed.reason] };
    }
    entry.status = "undone";
    return { undone: true };
  }

  /** Applies the chosen table rows in one edit of the current `STRUCTURE.md`. */
  private applyRows(
    projectId: string,
    record: StructureAppliedRecord,
    met: (number: number) => boolean,
    skip: (entry: StructureAppliedOp, reason: StructureSkipReason) => void,
    save: () => void,
    held: boolean,
  ): void {
    const rows = record.ops.filter((entry) => entry.op.kind === "structureRow");
    if (rows.length === 0) return;
    const ready: StructureAppliedOp[] = [];
    for (const entry of rows) {
      if (held || !isStoredOpSafe(entry.op)) skip(entry, "blocked");
      else if (!entry.op.dependsOn.every(met)) skip(entry, "dependency");
      else ready.push(entry);
    }
    const before = ready.length > 0 ? this.deps.readStructure(projectId) : undefined;
    if (ready.length > 0 && before === undefined) for (const entry of ready) skip(entry, "blocked");
    if (ready.length > 0 && before !== undefined) {
      const changes = ready.flatMap((entry) =>
        entry.op.kind === "structureRow"
          ? [{ action: entry.op.action, folder: entry.op.folder, ...(entry.op.purpose === undefined ? {} : { purpose: entry.op.purpose }) }]
          : [],
      );
      const result = applyStructureRows(before, changes);
      let written = result.content === before;
      if (!written) {
        try {
          this.deps.writeStructure(projectId, result.content);
          written = true;
          record.structureDoc = { before, after: result.content };
        } catch (error) {
          this.deps.logger?.warn("project.structure_review.structure_write_failed", {
            projectId,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      }
      ready.forEach((entry, index) => {
        const outcome = result.outcomes[index]!;
        if (!outcome.applied) skip(entry, ROW_SKIP[outcome.reason]);
        else if (written) entry.status = "done";
        else skip(entry, "io");
      });
    }
    save();
  }

  private markShown(projectId: string, proposal: StructureProposal): void {
    if (proposal.shownAt !== undefined) return;
    this.deps.store.writeProposal(projectId, { ...proposal, shownAt: this.deps.now().toISOString() });
  }

  private showChanged(projectId: string, proposal: StructureProposal): string {
    this.markShown(projectId, proposal);
    return [this.text.changed, this.renderPlan(proposal)].join("\n\n");
  }

  private describe(op: StructureOp): string {
    if (op.kind === "archive") return this.text.archive(op.path);
    if (op.kind === "move") return this.text.move(op.from, op.to);
    if (op.kind === "mkdir") return this.text.mkdir(op.path);
    return op.action === "add" ? this.text.rowAdd(op.folder, op.purpose ?? "") : this.text.rowRemove(op.folder);
  }

  private renderPlan(proposal: StructureProposal): string {
    return [
      this.text.planTitle(proposal.ops.length),
      ...proposal.ops.map((op, index) => `${index + 1}. ${this.text.withReason(this.describe(op), op.reason)}`),
      "",
      this.text.planFooter,
    ].join("\n");
  }

  private renderOutcome(record: StructureAppliedRecord, title: string, footer: string | undefined): string {
    const lines = [...record.ops]
      .sort((a, b) => a.number - b.number)
      .map((entry) => {
        let state: string;
        if (entry.status === "done") state = entry.op.kind === "archive" && entry.dest ? this.text.movedTo(entry.dest) : this.text.done;
        else if (entry.status === "failed") state = this.text.failed(this.text.reasons[entry.reason ?? "io"]);
        else state = this.text.skipped(this.text.reasons[entry.reason ?? "io"]);
        return `${entry.number}. ${this.describe(entry.op)} — ${state}`;
      });
    return [title, ...lines, ...(footer ? ["", footer] : [])].join("\n");
  }
}
