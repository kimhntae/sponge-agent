/**
 * core/models/detect-default-model-mismatch.ts — Whether the saved default model is missing from the list,
 * and which model is used instead.
 *
 * The substitute is the one a run actually uses: `pickDefaultProfile`. The notice once picked its own substitute
 * and so could name a different model from the one that ran (T-336).
 */
import type { ModelProfileEntry, DefaultModelMismatch } from "../../contracts/gateway/payloads.js";
import { pickDefaultProfile } from "./default-profile.js";

export function detectDefaultModelMismatch(
  profiles: ModelProfileEntry[],
  savedDefaultModel: string | null | undefined,
): DefaultModelMismatch {
  if (!savedDefaultModel) return { matched: true };
  const savedMatch = profiles.find((p) => p.profileId === savedDefaultModel);
  if (savedMatch) return { matched: true };
  const fallback = pickDefaultProfile(profiles, savedDefaultModel);
  if (!fallback) return { matched: true };
  return { matched: false, savedProfileId: savedDefaultModel, fallbackProfileId: fallback.profileId };
}

export type MismatchBlockCheck =
  | { blocked: false }
  | { blocked: true; mismatch: DefaultModelMismatch & { matched: false } };

/**
 * The block rule alone, for a mismatch already decided — the channels pass the profile accessor's
 * `defaultModelMismatch`, so the decision is made in one place (T-346).
 */
export function blockOnFirstMessage(mismatch: DefaultModelMismatch, isFirstMessage: boolean): MismatchBlockCheck {
  if (mismatch.matched || !isFirstMessage) return { blocked: false };
  return { blocked: true, mismatch };
}
