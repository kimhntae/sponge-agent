/**
 * Key handling shared by the list pickers (skill, session, model). The pickers differ only in their rows;
 * how a key moves, selects or closes is this one pure transition, so the three cannot drift apart.
 * A picker with an extra rule (the model picker's forced choice) filters the key before calling `pickerStep`.
 */

export type PickerKey = "up" | "down" | "enter" | "escape";

export type PickerStep =
  | { readonly kind: "move"; readonly index: number }
  | { readonly kind: "select"; readonly index: number }
  | { readonly kind: "close" };

/** The subset of Ink's key flags a picker reads. */
export type PickerKeyFlags = {
  readonly upArrow: boolean;
  readonly downArrow: boolean;
  readonly return: boolean;
  readonly escape: boolean;
};

/** Maps Ink's key flags to a picker key; any other key is ignored by the pickers. */
export function pickerKeyOf(key: PickerKeyFlags): PickerKey | undefined {
  if (key.upArrow) return "up";
  if (key.downArrow) return "down";
  if (key.return) return "enter";
  if (key.escape) return "escape";
  return undefined;
}

/**
 * Picker transition for a single key (pure function). Clamps at the ends without wrapping.
 * On an empty list, Enter has nothing to select, so it closes the picker.
 */
export function pickerStep(index: number, key: PickerKey, length: number): PickerStep {
  switch (key) {
    case "up":     return { kind: "move", index: Math.max(0, index - 1) };
    case "down":   return { kind: "move", index: Math.max(0, Math.min(length - 1, index + 1)) };
    case "enter":  return length > 0 ? { kind: "select", index } : { kind: "close" };
    case "escape": return { kind: "close" };
  }
}
