/**
 * contracts/projects/file-contract.ts
 *
 * File contract types: for each file sponge creates and manages in a project folder, the facts code
 * reads — its name, required headings, how much it may hold, and whether it is injected.
 * Pure types — the data and decision functions live in `core/projects/file-contracts.ts`.
 *
 * What a file holds and who writes it are comments on each contract, not fields: who may write is
 * decided by the path checks (`core/security/path-tier.ts`) and the dedicated tools, and a field nothing
 * reads would only restate that decision where it can drift unnoticed.
 */
import type { ProjectBudgets } from "./manifest.js";

/**
 * Upper limits.
 *
 * - `soft`: writes still succeed when exceeded; a health signal is raised instead.
 *   The value comes from `projectBudgets` (in characters): the base budgets times the project's language factor.
 * - `hard`: writes are refused or rolled back when exceeded. The value is held by the
 *   contract itself — it does not vary per project. Two shapes: a table file counts rows per table,
 *   a line file counts lines and the length of each line.
 * - `harness`: no budget and no health signal. sponge writes the file, and the code that writes or injects
 *   it bounds what reaches the prompt (the daily log's injection limits in `core/projects/daily-log.ts`,
 *   the daily summary's fixed cut in `core/projects/daily-summary.ts`). A budget on top of those limits
 *   could only repeat them (T-1428).
 */
export type FileContractCap =
  | { readonly kind: "soft"; readonly budgetKey: keyof ProjectBudgets }
  | { readonly kind: "hard"; readonly maxRowsPerTable: number }
  | { readonly kind: "hard"; readonly maxLines: number; readonly maxLineChars: number }
  | { readonly kind: "harness" };

export interface FileContract {
  /** Name relative to the folder the file lives in — the project folder, or the shared zone for `USER.md`. */
  readonly name: string;
  /**
   * Headings that must exist, each as the whole line it occupies (e.g. `## Identity`) — if one
   * disappears, the file is treated as broken. One spelling per heading, English for every user.
   */
  readonly requiredHeadings: readonly string[];
  readonly cap: FileContractCap;
  /**
   * Whether sponge hands this file's content to sessions as part of their system instructions. Required,
   * so a new file states it. Everything injected that is not personal memory is an instruction file a
   * scheduled run cannot change (spec PM-25: "if more files are passed on, this range grows with them") —
   * `core/projects/instruction-layer.ts` derives that list from this field.
   */
  readonly injected: boolean;
}

/** One skeleton name directly under the project folder — defined beside the version table that lists them. */
export type { ReservedEntry } from "./template-versions.js";
