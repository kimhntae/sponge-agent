/**
 * contracts/tools/retired-tools.ts — Tools an upgrade removed, kept so `sponge doctor` can point users at
 * text of theirs that still names one.
 *
 * sponge keeps no compatibility code for a removed tool. Scheduled instructions, skills and `memory.md`
 * that the user (or the model) wrote earlier still name it, and nothing else on an installed machine tells
 * the user so — after T-1179 removed `skill_run`, a real scheduled job kept calling it and gave up.
 * `sponge doctor` (`entrypoints/sponge/commands/doctor.ts`) reads this list.
 *
 * Removing a tool means adding a row here: `test/tooling/retired-tools.test.ts` compares the current tool
 * names (`model-copy/tools.json`) with a snapshot and fails when a name vanished without a row.
 *
 * The one-line replacement shown to the user is display copy, so it lives in the catalogs
 * (`contracts/copy/<locale>/sponge.json` → `doctor.replacements.<name>`). `name` is typed by those keys:
 * a row without its replacement sentence does not compile.
 */
import type { Catalog } from "../copy/catalogs.js";

export type RetiredToolName = keyof Catalog["sponge"]["doctor"]["replacements"];

export interface RetiredTool {
  /** The tool's internal name, as the model saw it (without the MCP bridge prefix). */
  readonly name: RetiredToolName;
  /** Day the removal reached `main`, `YYYY-MM-DD`. */
  readonly retiredOn: string;
  /** The TODO row that removed it. */
  readonly retiredBy: string;
}

export const RETIRED_TOOLS: readonly RetiredTool[] = [
  { name: "skill_run", retiredOn: "2026-11-09", retiredBy: "T-1179" },
];
