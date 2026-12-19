/**
 * core/projects/instruction-layer.ts
 *
 * The project's **instruction layer** — files every later session of the project reads as
 * instructions: the files sponge injects into a session's system instructions (`PROJECT.md`,
 * `STRUCTURE.md`) and the project skills (`skills/`).
 *
 * Unlike the personal layer (`personal-layer.ts`), it is not private: group conversations read
 * `PROJECT.md` too. What sets it apart is the direction of harm — whatever lands here is obeyed by the
 * owner's later sessions. A scheduled run reads outside text unattended, so an instruction hidden in
 * that text must not be written here (spec PM-25). Who may write it is decided in
 * `core/security/trust-capabilities.ts`; this module only names the entries.
 *
 * The file entries are **derived**, not listed: every managed file whose contract says `injected: true`,
 * minus the personal layer (PM-15 already keeps it from scheduled runs, and it has its own carve-out).
 * A hand-written list once named only `PROJECT.md` and `skills`, so `STRUCTURE.md` — injected into every
 * owner session — stayed writable by scheduled runs. Marking a new file injected now protects it too.
 */
import path from "node:path";
import { INJECTED_FILE_NAMES } from "./file-contracts.js";
import { isPersonalFileName } from "./personal-layer.js";
import { isHeldEntryPath } from "./skeleton-names.js";

/** The project skills folder — its skills are listed in every session's instructions. */
export const PROJECT_SKILLS_DIR = "skills";

/** Names of the instruction layer directly under the project folder, files first. */
export function instructionLayerEntries(): string[] {
  return [...INJECTED_FILE_NAMES.filter((name) => !isPersonalFileName(name)), PROJECT_SKILLS_DIR];
}

/**
 * Absolute paths of the instruction layer, resolved against the project directory.
 *
 * Used by the boundary (`SandboxSpec.denyWritePaths`). The entries need not exist yet — the decision
 * is a string comparison, and normalization realpaths only the existing ancestors.
 *
 * `held` are the skeleton names this project's user holds (T-1431, `PathGrantView.heldSkeletonNames`). A held
 * entry is the user's own file: sponge neither reads nor injects it (an older project's `STRUCTURE.md`, T-1432),
 * so it is no instruction and is left out (T-1442). Omitted, nothing is left out — a caller that forgets the
 * names keeps the wider refusal, never a wider opening.
 */
export function instructionLayerPaths(projectDir: string, held: readonly string[] = []): string[] {
  return instructionLayerEntries()
    .map((name) => path.join(projectDir, name))
    .filter((entryPath) => !isHeldEntryPath(entryPath, projectDir, held));
}
