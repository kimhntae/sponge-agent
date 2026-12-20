import type { ModelProfileEntry } from "../../../../../contracts/gateway/payloads.js";

/**
 * Model choices, with the saved default model marked as the "current setting".
 * - Missing from the candidate list (an alias, or a model dropped from the list): it goes at the top as a
 *   "current setting" entry. Otherwise, pressing Enter alone would silently switch to the first candidate.
 *   A model of a provider that is not picked never gets here: the wizard clears it on leaving the provider step.
 * - Present in the list: that row keeps its place (the cursor starts there) and gets the label appended to its
 *   name, so the screen shows which model is saved. Only the display `model` changes — `profileId`, the value
 *   that gets saved, stays the same. A new array is returned; the input is never mutated.
 */
export function withCurrentModel(
  models: ModelProfileEntry[],
  currentModel: string,
  currentSettingLabel: string,
): ModelProfileEntry[] {
  if (currentModel === "") return models;
  if (models.some((m) => m.profileId === currentModel)) {
    return models.map((m) => (m.profileId === currentModel ? { ...m, model: `${m.model} (${currentSettingLabel})` } : m));
  }
  return [{ profileId: currentModel, provider: currentSettingLabel, model: currentModel, isDefault: true }, ...models];
}
