/**
 * The one judgement of whether a string can name a new project, apart from what the registry holds.
 * The store's `createProject` and the Telegram "create it?" question both call it, so the question is
 * never asked for a name the creation would refuse (T-901). A name that is taken or has a leftover
 * folder needs the store, so those refusals stay in `createProject`.
 */
import { PROJECT_ID_RE } from "../../contracts/projects/manifest.js";
import { isReservedProjectName } from "../config/data-layout.js";

export type ProjectNameRuleRefusal = { readonly kind: "reserved" } | { readonly kind: "invalid_name" };

/** Reserved names are checked first: a reserved name also follows the pattern, and the reason must say reserved. */
export function projectNameRuleRefusal(name: string): ProjectNameRuleRefusal | undefined {
  if (isReservedProjectName(name)) return { kind: "reserved" };
  if (!PROJECT_ID_RE.test(name)) return { kind: "invalid_name" };
  return undefined;
}
