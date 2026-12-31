import fs from "node:fs";
import path from "node:path";
import type { MissingNames } from "../../contracts/skills/builtin-admin.js";
import type { SkillMetadata } from "../../contracts/skills/types.js";

/**
 * Returns true if the skill is eligible to be loaded based on its metadata.
 * Gates on:
 *   - requires.bins: each binary must exist and be executable on PATH
 *   - requires.env:  each env var must be set and non-empty in process.env
 * If neither field is present, the skill is always eligible.
 */
export function isEligible(meta: SkillMetadata): boolean {
  const requires = meta.sponge?.requires;
  if (!requires) return true;

  if (requires.bins) {
    for (const bin of requires.bins) {
      if (!hasBin(bin)) return false;
    }
  }

  if (requires.env) {
    for (const key of requires.env) {
      if (!process.env[key]) return false;
    }
  }

  return true;
}

export function getMissingBins(meta: SkillMetadata): string[] {
  const bins = meta.sponge?.requires?.bins ?? [];
  return bins.filter((bin) => !hasBin(bin));
}

export function getMissingEnvs(meta: SkillMetadata): string[] {
  const envs = meta.sponge?.requires?.env ?? [];
  return envs.filter((key) => !process.env[key]);
}

/** Everything the skill needs and does not have. Both lists are empty exactly when `isEligible` answers true. */
export function getMissingNames(meta: SkillMetadata): MissingNames {
  return { missingBins: getMissingBins(meta), missingEnvs: getMissingEnvs(meta) };
}

function hasBin(bin: string): boolean {
  const PATH = process.env["PATH"] ?? "";
  return PATH.split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
