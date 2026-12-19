/**
 * core/security/browser-keys.ts
 *
 * Whether keys sent now would go to the field they are meant for (spec PM-29, T-2003). Keys go to whatever holds the
 * focus, and a page can move the focus or rename the field after the user's yes (measured, Chrome 158 — typing into
 * "search" was approved and Enter pressed the "pay" button). The tool asks right before the text and again right before
 * Enter; the page only reports what holds the focus (`page-scripts.ts` `FOCUS_SCRIPT`), and the rule is here alone.
 *
 * | Window | Keys are sent when |
 * |---|---|
 * | anonymous | the focus is not in a frame — nothing was approved there, so any field of the page will do |
 * | logged-in | the chosen field has the focus and is still what the user approved, or the page drew that same field anew |
 *
 * "What the user approved" is the field's tag, input type, role and name. The name comes from the field's attributes and
 * its `<label>`, never from what is typed in it, so typing does not change it. The page address is not compared: a search
 * field may rewrite it while one types.
 *
 * A page that replaces the field with a new one (a framework redrawing it) leaves the chosen element out of the document.
 * The new one passes only when it was not on the last read and all four facts are the same; a field without a name cannot
 * be recognised again and is refused. The refusal costs one read: the field that takes the keys is then chosen and asked.
 *
 * **Inside a frame** (T-1983) the focus must also be in that frame, seen from every document around it: a field there still
 * says it has the focus after the focus has moved to the page outside, where the keys would go (measured, Chrome 158). This
 * holds in an anonymous window too.
 *
 * **An element that was pressed to type into it** (T-1983, `pressed`) holds no focus itself: the page moves it to a field of
 * its own. In either window keys are sent only when that field is a `receiver` — the element's own (around it, in it or
 * laid inside its box) or one out of sight, also in a frame out of sight. A password field, a button or a field that shows
 * elsewhere is not one: the user approved typing into what they saw.
 *
 * Pure.
 */
import type { BrowserWindowKind } from "../../contracts/security/browser-grants.js";
import type { FocusCheck, FocusHolder, NamedElement } from "../../contracts/tools/browser.js";

/** The field the user approved, as it was described when asked. */
export type ApprovedField = {
  readonly tag: string;
  readonly inputType?: string;
  readonly role?: string;
  readonly fieldName?: string;
};

export type KeysDecision =
  | { readonly verdict: "send" }
  /** `frame`: the keys would leave the page. `elsewhere`: another element has them. `by`: which. */
  | { readonly verdict: "frame" | "elsewhere"; readonly by: NamedElement }
  /** The chosen field is in a frame and the focus is outside it, on `by` (T-1983). */
  | { readonly verdict: "left"; readonly by: NamedElement }
  /** The chosen field has the focus but is not what was approved. `by`: what it is now. */
  | { readonly verdict: "renamed"; readonly by: NamedElement }
  /** Nothing to judge with: never sent. */
  | { readonly verdict: "unknown" };

export function decideKeys(input: {
  readonly window: BrowserWindowKind;
  readonly focus: FocusCheck;
  readonly approved?: ApprovedField;
  /** The element takes text only after a press (T-1983). */
  readonly pressed?: boolean;
}): KeysDecision {
  const { focus, approved } = input;
  if (!focus.ok) return { verdict: focus.reason, by: focus.by };
  if (input.pressed === true) {
    if (focus.holder === undefined) return { verdict: "unknown" };
    return focus.holder.place === "receiver" ? { verdict: "send" } : { verdict: "elsewhere", by: focus.holder.by };
  }
  if (input.window === "anonymous") return { verdict: "send" };
  const holder = focus.holder;
  if (holder === undefined || approved === undefined) return { verdict: "unknown" };
  const same = sameField(holder, approved);
  switch (holder.place) {
    case "chosen":
      return same ? { verdict: "send" } : { verdict: "renamed", by: asNow(holder) };
    case "redrawn":
      return same && holder.name !== "" ? { verdict: "send" } : { verdict: "elsewhere", by: holder.by };
    case "receiver":
    case "elsewhere":
      return { verdict: "elsewhere", by: holder.by };
  }
}

function sameField(holder: FocusHolder, approved: ApprovedField): boolean {
  return (
    holder.tag === approved.tag &&
    holder.inputType === approved.inputType &&
    holder.role === approved.role &&
    holder.name === (approved.fieldName ?? "")
  );
}

function asNow(holder: FocusHolder): NamedElement {
  return {
    tag: holder.inputType === undefined ? holder.tag : `${holder.tag}:${holder.inputType}`,
    ...(holder.role === undefined ? {} : { role: holder.role }),
    label: holder.name,
  };
}
