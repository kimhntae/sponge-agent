/**
 * core/models/picker-models.ts
 *
 * Which models a model picker shows. The Anthropic API lists every Claude version still served, so the picker keeps
 * only the newest versions of each family. This hides models on the screen only: the profile list itself stays whole,
 * because a saved default model, `model.set` and `models.fallbacks` are all checked against it.
 */
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import { compareModelVersions, type ModelVersion } from "./model-version.js";

/** Two, not one: right after a release the version before it must still be one pick away. */
const VERSIONS_SHOWN_PER_FAMILY = 2;

/**
 * `claude-<family>-<major>[-<minor>][-<date>]`. An eight-digit date is never a minor. A name of any other shape is
 * not read, and so is always shown.
 */
const CLAUDE_MODEL_NAME = /^claude-(haiku|sonnet|opus)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/;

type ClaudeVersion = ModelVersion & { readonly family: string };

function readClaudeVersion(model: string): ClaudeVersion | undefined {
  const match = CLAUDE_MODEL_NAME.exec(model);
  if (!match) return undefined;
  return { family: match[1]!, major: Number(match[2]), minor: Number(match[3] ?? 0) };
}

/** Whether at least `VERSIONS_SHOWN_PER_FAMILY` different versions of the same family are newer than `version`. */
function isSuperseded(version: ClaudeVersion, all: readonly ClaudeVersion[]): boolean {
  const newer = all.filter((v) => v.family === version.family && compareModelVersions(v, version) > 0);
  return new Set(newer.map((v) => `${v.major}.${v.minor}`)).size >= VERSIONS_SHOWN_PER_FAMILY;
}

/**
 * The profiles to show in a picker, in the order given. Of the `anthropic` models, each family keeps its two newest
 * versions (a dated and an undated id of one version count once, and both show). The default model and the models
 * named in the config (`configuredIds`) always show, on top of those two. Other providers are left as they are.
 */
export function recentModelsForPicker(
  profiles: readonly ModelProfileEntry[],
  configuredIds: ReadonlySet<string>,
): ModelProfileEntry[] {
  const versionOf = (p: ModelProfileEntry) => (p.provider === "anthropic" ? readClaudeVersion(p.model) : undefined);
  const versions = profiles.flatMap((p) => versionOf(p) ?? []);
  return profiles.filter((p) => {
    if (p.isDefault || configuredIds.has(p.profileId)) return true;
    const version = versionOf(p);
    return version === undefined || !isSuperseded(version, versions);
  });
}
