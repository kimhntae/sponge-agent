/**
 * contracts/projects/registry.ts
 *
 * Project registry (~/.sponge/state/projects.json) TypeBox schema and boundary validation.
 * The registry is the single source of truth for "which projects sponge manages, and which
 * project each chat room last selected."
 */
import { Type, type Static } from "@sinclair/typebox";
import { PROJECT_ID_PATTERN, PROJECT_ID_RE } from "./manifest.js";
import { isNewerParse, persistedFormat, type NewerFormat } from "../persisted-format.js";

export const ProjectRegistryEntrySchema = Type.Object(
  {
    /** Absolute path of the project directory (~/.sponge/projects/<name>). */
    dir: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export const ProjectRegistrySchema = Type.Object(
  {
    /**
     * File format version (T-1627). Read, not written: a file without it is version 1. A build that widens a value
     * here writes a higher one, which this build reads as a newer file (`contracts/persisted-format.ts`).
     */
    version: Type.Optional(Type.Literal(1)),
    /**
     * Project name -> entry. Keys are not limited by the schema on purpose: a patterned key only reaches
     * `patternProperties`, so values under a non-matching key went unchecked. Every value is checked here,
     * and `validateProjectRegistry` sets apart the keys that break the naming rule.
     */
    projects: Type.Record(Type.String(), ProjectRegistryEntrySchema),
    /**
     * Last selected project per channel and chat room (D7).
     * Key examples: "cli:default", "telegram:dm:12345"
     */
    lastProject: Type.Record(Type.String(), Type.String({ pattern: PROJECT_ID_PATTERN })),
  },
  { additionalProperties: false },
);
export type ProjectRegistry = Static<typeof ProjectRegistrySchema>;

export function emptyProjectRegistry(): ProjectRegistry {
  return { projects: {}, lastProject: {} };
}

/** A registry entry whose key breaks the project naming rule, set apart from the usable projects. */
export interface InvalidRegistryEntry {
  name: string;
  dir: string;
}

/**
 * `readOnly`: a newer build wrote the file with fields this build does not know at its top level (T-1542,
 * `contracts/persisted-format.ts`); `value` is what this build knows of it and the file must not be written.
 * `newer` on a failure: a newer build wrote it and nothing of it can be read here — not a broken file.
 */
export type RegistryParseResult =
  | { ok: true; value: ProjectRegistry; invalidEntries: InvalidRegistryEntry[]; readOnly?: NewerFormat }
  | { ok: false; reason: string; newer?: NewerFormat };

/**
 * The registered project names, or why the registry could not be read (T-1617). An unreadable registry is not the
 * same answer as no projects: "no projects" leads a surface to offer creating one over a file it cannot read.
 */
export type ProjectNamesResult = { ok: true; value: string[] } | { ok: false; reason: string };

/**
 * Checks the registry shape, then drops the projects whose key breaks the naming rule and returns them
 * as `invalidEntries`. One bad key does not reject the whole file: that would hide every project. Left in,
 * a key like `my-app` would be normalized to `my_app` in session keys, so the project folder and its
 * session state would silently split. The set-apart entries stay in the file: the store writes them back with every
 * save (T-1627), so a newer build that widens the naming rule finds them again. The input object is not changed.
 */
export function validateProjectRegistry(raw: unknown): RegistryParseResult {
  const read = projectRegistryFormat.parse(raw);
  if (read.ok) return usableRegistry(read.value);
  const newer = isNewerParse(read) ? read : undefined;
  if (newer?.known !== undefined) return { ...usableRegistry(newer.known), readOnly: newer.newer };
  const first = read.issues[0];
  return {
    ok: false,
    reason: first ? `${first.path}: ${first.message}` : "invalid project registry",
    ...(newer !== undefined ? { newer: newer.newer } : {}),
  };
}

const projectRegistryFormat = persistedFormat(ProjectRegistrySchema);

function usableRegistry(raw: ProjectRegistry): Extract<RegistryParseResult, { ok: true }> {
  const projects: ProjectRegistry["projects"] = {};
  const invalidEntries: InvalidRegistryEntry[] = [];
  for (const [name, entry] of Object.entries(raw.projects)) {
    if (PROJECT_ID_RE.test(name)) projects[name] = entry;
    else invalidEntries.push({ name, dir: entry.dir });
  }
  return { ok: true, value: { ...raw, projects }, invalidEntries };
}
