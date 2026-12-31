/**
 * The picker rows' plain-text pieces, kept apart from the Ink components that draw them.
 *
 * The slash-command handlers (`entrypoints/cli/session-commands.ts`) print the same pieces as text when there is no
 * picker; importing them from here keeps that code, and the CLI window's assembly, free of Ink — they print text and
 * never draw (T-1573).
 */

import { approvalLine, approvalName } from "../../../../core/security/approval-display.js";
import { fillTemplate } from "../../../../core/text/template.js";

export const DESCRIPTION_MAX = 80;

/**
 * Flattens a description into one line. Draft descriptions are untrusted text written by the model.
 * Multi-line or long strings could push the list layout out of place, so whitespace is
 * collapsed and the length is cut; controls and characters nobody sees are left out (`approvalName`).
 */
export function oneLineDescription(description: string | undefined): string {
  if (!description) return "";
  const flat = approvalName(description, Number.MAX_SAFE_INTEGER);
  return flat.length > DESCRIPTION_MAX ? `${flat.slice(0, DESCRIPTION_MAX)}…` : flat;
}

/**
 * The words a built-in skill's row shows: the catalog's sentence for that name, otherwise the first line of the
 * skill's own description. An own-property check, as a skill may be named like an `Object` member.
 */
export function builtinDescription(
  name: string,
  catalog: Readonly<Record<string, string>>,
  fallback: string | undefined,
): string {
  if (Object.hasOwn(catalog, name)) return catalog[name] ?? "";
  return oneLineDescription(fallback?.trim().split("\n")[0]);
}

/** What a bundled skill lacks. A skill that lacks either is not used even when on. */
export type MissingRequirements = { readonly bins: readonly string[]; readonly envs: readonly string[] };

/**
 * What a bundled skill's row says about the skill of the same name that replaces it: used instead, or not used either
 * because it lacks something (`unmet`). `undefined` when nothing replaces it.
 */
export function shadowedNote(
  shadowedBy: "user" | "project" | undefined,
  unmet: boolean,
  copy: {
    readonly shadowedShared: string;
    readonly shadowedProject: string;
    readonly shadowedSharedUnmet: string;
    readonly shadowedProjectUnmet: string;
  },
): string | undefined {
  if (shadowedBy === undefined) return undefined;
  if (shadowedBy === "user") return unmet ? copy.shadowedSharedUnmet : copy.shadowedShared;
  return unmet ? copy.shadowedProjectUnmet : copy.shadowedProject;
}

/** The line under the list for a skill that lacks something: every missing program, then every variable. */
export function missingDetail(
  name: string,
  missing: MissingRequirements,
  copy: { readonly setupDetail: string; readonly missingPrograms: string; readonly missingVars: string },
): string {
  const part = (template: string, names: readonly string[]) =>
    names.length > 0 ? [fillTemplate(template, { names: names.map((n) => approvalLine(n)).join(", ") })] : [];
  const what = [...part(copy.missingPrograms, missing.bins), ...part(copy.missingVars, missing.envs)].join(", ");
  return fillTemplate(copy.setupDetail, { name: approvalLine(name), missing: what });
}

/** The `[telegram]` mark of a row; the CLI's own conversations carry none. Not copy: it is the channel's id. */
export function channelMark(channel: string | undefined): string {
  return channel === undefined || channel === "cli" ? "" : `  [${channel}]`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The closing time in the terminal's local time, `YYYY-MM-DD HH:mm`. Not copy: digits and separators
 * read the same in every language. A value that is not a date is shown as received.
 */
export function formatClosedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
