/**
 * app/projects/structure-review-text.ts
 *
 * What the user reads about the weekly structure review (spec WM-04): the one-line notice, the plan,
 * and the outcome of applying, rejecting and undoing it. Paths and the model's reasons are inserted
 * unchanged — they are file names and text the user must be able to recognise.
 *
 * One operation is always one line, and its number is the number `/structure apply` takes.
 * The text is plain: a channel that sends markup escapes it itself.
 *
 * The words are in `contracts/copy/<locale>/structure-review.json`; this file only binds them. `planTitle`
 * and `notice` count changes, so they are plural entries.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import type { StructureSkipReason } from "../../contracts/projects/structure-review.js";

/** Why `/structure rename` left a destination as it was. */
export type StructureRenameRefusal = "not_move" | "depended" | "taken" | "invalid";
import { fillPlural } from "../../core/text/plural.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].structureReview;
  return {
    none: c.none,
    undoHint: c.undoHint,
    unfinished: c.unfinished,
    changed: c.changed,
    planTitle: (count: number): string => fillPlural(locale, c.planTitle, count, { count }),
    planFooter: c.planFooter,
    archive: (path: string): string => fillTemplate(c.archive, { path }),
    move: (from: string, to: string): string => fillTemplate(c.move, { from, to }),
    mkdir: (path: string): string => fillTemplate(c.mkdir, { path }),
    rowAdd: (folder: string, purpose: string): string =>
      purpose ? fillTemplate(c.rowAdd, { folder, purpose }) : fillTemplate(c.rowAddBare, { folder }),
    rowRemove: (folder: string): string => fillTemplate(c.rowRemove, { folder }),
    withReason: (line: string, reason: string): string => (reason ? fillTemplate(c.withReason, { line, reason }) : line),
    badNumbers: (count: number): string => fillTemplate(c.badNumbers, { count }),
    saveFailed: c.saveFailed,
    appliedTitle: (done: number, skipped: number): string =>
      skipped === 0 ? fillTemplate(c.appliedTitleAllDone, { done }) : fillTemplate(c.appliedTitle, { done, skipped }),
    appliedFooter: c.appliedFooter,
    done: c.done,
    movedTo: (dest: string): string => fillTemplate(c.movedTo, { dest }),
    skipped: (why: string): string => fillTemplate(c.skipped, { why }),
    failed: (why: string): string => fillTemplate(c.failed, { why }),
    rejected: c.rejected,
    nothingToUndo: c.nothingToUndo,
    undoneTitle: (undone: number, skipped: number): string =>
      skipped === 0 ? fillTemplate(c.undoneTitleAll, { undone }) : fillTemplate(c.undoneTitle, { undone, skipped }),
    undone: c.undone,
    kept: (why: string): string => fillTemplate(c.kept, { why }),
    usage: c.usage,
    notice: (project: string, count: number): string => fillPlural(locale, c.notice, count, { project, count }),
    reasons: c.reasons satisfies Record<StructureSkipReason, string>,
    heldMoveReason: c.heldMoveReason,
    renamed: (number: number, to: string): string => fillTemplate(c.renamed, { number, to }),
    renameRefused: (number: number, why: string): string => fillTemplate(c.renameRefused, { number, why }),
    renameReasons: c.renameReasons satisfies Record<StructureRenameRefusal, string>,
  };
}

const BY_LOCALE = mapLocales(build);

export const structureReviewText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];
