/** T-2164 — the `anthropic` list of a real install (13 models) and the six a model picker shows of it. */
import type { ModelProfileEntry } from "../../src/contracts/gateway/payloads.js";

export const profileOf = (model: string, provider = "anthropic", isDefault = false): ModelProfileEntry => ({
  profileId: model,
  provider,
  model,
  isDefault,
});

/** In the order the accessor lists them: by family, then version. */
export const CLAUDE_13: readonly string[] = [
  "claude-haiku-4-5-20251001",
  "claude-haiku-5-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
  "claude-opus-4-5-20251101",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-opus-5-6",
];

export const SHOWN_6: readonly string[] = [
  "claude-haiku-4-5-20251001",
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-opus-5-6",
];

/** `SHOWN_6` plus older models, in list order. */
export const shownWith = (...older: string[]): string[] =>
  CLAUDE_13.filter((id) => SHOWN_6.includes(id) || older.includes(id));

export const claude13 = (): ModelProfileEntry[] => CLAUDE_13.map((id) => profileOf(id));
export const idsOf = (profiles: readonly ModelProfileEntry[]): string[] => profiles.map((p) => p.profileId);
