/**
 * contracts/projects/manifest.ts
 *
 * TypeBox schema for the project manifest (project.json) and boundary validation.
 * External input (disk JSON) is validated only here with Value.Check,
 * and only ProjectManifest type objects flow inward.
 */
import { Type, type Static } from "@sinclair/typebox";
import { LOCALES, LocaleSchema } from "../config/locale.js";
import { isNewerParse, persistedFormat, type NewerFormat } from "../persisted-format.js";

/** Longest project name. `normalizeProjectId` cuts to this length. */
export const MAX_PROJECT_ID_LENGTH = 64;

/**
 * Project name = the ID in the sessionKey slot and the project's folder name. The single source of
 * the naming rule: lowercase letters and digits, with single `_` only between them, up to
 * MAX_PROJECT_ID_LENGTH. The length sits inside the pattern so schema checks and plain regex checks
 * enforce the same rule. `normalizeProjectId` always produces a name that passes it.
 */
export const PROJECT_ID_PATTERN = `^(?=.{1,${MAX_PROJECT_ID_LENGTH}}$)[a-z0-9]+(?:_[a-z0-9]+)*$`;

/** Compiled PROJECT_ID_PATTERN for callers that check a name directly (CLI, wizard, RPC params, store). */
export const PROJECT_ID_RE = new RegExp(PROJECT_ID_PATTERN);

/**
 * Template version of newly created project files — the last row of `TEMPLATE_VERSIONS`, which records what each
 * version changed and which skeleton names it added.
 *
 * ⚠️ **There is no code that moves existing project files to a new version** (decided 2026-10-11).
 * Before release, older-version projects exist only on developers' machines; each bump moves them by hand.
 * An older version shows up only as the health signal `template_outdated` (`core/projects/lint.ts`).
 * **After release, when this value is raised, the migration code is written at that point**
 * — user-written content is never deleted, only appended to, and a copy is kept before any edit.
 * Skeleton names are the exception: whether an older project has received a name is decided by code
 * (`skeletonNames` below), because only the folder can tell whether the name is already the user's.
 */
export { CURRENT_TEMPLATE_VERSION } from "./template-versions.js";

/**
 * Per-project agent settings. Empty since the tool profile was retired (T-1506, 2026-11-25). The object itself
 * stays (required, open) — removing it would change the persisted format further than retiring the field needs.
 * Being open, keys older builds wrote here (`bashMode`, `toolProfile`, `model`, `tone`) still load; nothing reads
 * them.
 */
export const ProjectAgentSchema = Type.Object({});

/**
 * Per-file size budgets (chars). Lint (read), hook (write), and distillation (upkeep) share these.
 * The daily log has none: how much of it reaches the prompt is set by the injection limits in
 * `core/projects/daily-log.ts`, and a second number under them was a warning that almost never fired (T-1428).
 * Never stored: `projectBudgets` derives them from the project's `locale`, so changing `DEFAULT_BUDGETS`
 * reaches existing projects too.
 */
export const ProjectBudgetsSchema = Type.Object({
  projectMd: Type.Number({ minimum: 1 }),
  todoMd: Type.Number({ minimum: 1 }),
  memoryMd: Type.Number({ minimum: 1 }),
});

/**
 * One permanent approval (2026-09-24 project-fs-boundary Phase B D-B5, spec PM-08·PM-13).
 *
 * **Only sponge's internal code writes this** (`app/security/path-grant-store.ts` → `updateManifest`).
 * Model tools cannot write it, because `project.json` sits in a sealed area outside the project
 * folder (`state/projects/<id>/`) (#198, spec WM-02). No path lets the model create approvals itself (PM-03).
 *
 * `path` is the realpath at recording time. If the value re-resolved at decision time differs
 * (symlink swapped), that grant does not apply.
 */
export const ProjectGrantSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    mode: Type.Union([Type.Literal("read"), Type.Literal("write")]),
    grantedAt: Type.String({ minLength: 1 }),
    /** Channel where the approval was given (`cli`, `telegram`, …) — for audit. */
    via: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

/**
 * One persistent browser approval (spec PM-26, T-046): which site the project browser may open without asking,
 * for which kind of window. `site` is a host, or with `domain: true` a registrable domain whose hosts it all
 * covers. Kept apart from `grants`, which name paths: a site never opens a path and a path never opens a site.
 */
export const ProjectBrowserGrantSchema = Type.Object(
  {
    site: Type.String({ minLength: 1 }),
    domain: Type.Boolean(),
    window: Type.Union([Type.Literal("anonymous"), Type.Literal("logged-in")]),
    grantedAt: Type.String({ minLength: 1 }),
    /** Channel where the approval was given (`cli`, `telegram`, …) — for audit. */
    via: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type ProjectBrowserGrant = Static<typeof ProjectBrowserGrantSchema>;

/** The skeleton names an older project has been checked for (`ProjectManifest.skeletonNames`). */
export const SkeletonNamesSchema = Type.Object(
  {
    through: Type.Integer({ minimum: 1 }),
    held: Type.Array(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type SkeletonNamesRecord = Static<typeof SkeletonNamesSchema>;

export const ProjectManifestSchema = Type.Object(
  {
    /**
     * File format version (T-1627). Read, not written: a file without it is version 1. A build that widens a value
     * here (a new grant `mode`) writes a higher one, which this build reads as a newer file
     * (`contracts/persisted-format.ts`) instead of a broken one.
     */
    version: Type.Optional(Type.Literal(1)),
    name: Type.String({ pattern: PROJECT_ID_PATTERN }),
    createdAt: Type.String({ minLength: 1 }),
    templateVersion: Type.Number({ minimum: 1 }),
    agent: ProjectAgentSchema,
    /**
     * The language the project's files were written in, recorded at creation (T-1420). It sizes the budgets
     * (`projectBudgets`) and is not updated when the display language changes later — files already written
     * stay in the language they were written in. Absent: the base budgets — a project created without a
     * language, or a file that holds `budgets` and no `locale` (`budgets` is not read; as an unknown field it
     * makes the file read-only, `contracts/persisted-format.ts`).
     *
     * ⚠️ Persisted format: code from before this field requires `budgets` and has `additionalProperties: false`,
     * so it **cannot load** a `project.json` written by this version. To roll back, restore the numbers first:
     * `jq '.budgets = {"projectMd":20000,"todoMd":8000,"memoryMd":16000,"dailyLog":8000} | del(.locale)'`
     * (double each number for an `"en"` project).
     */
    locale: Type.Optional(LocaleSchema),
    /** Distillation watermark (YYYY-MM-DD). Updated by the Phase 2 distillation cron. */
    distilledUntil: Type.Optional(Type.String()),
    /**
     * Permanent approvals for paths outside the project. Applies only to this project's session (spec PM-09).
     *
     * ⚠️ Persisted format: code from before this field existed has `additionalProperties: false`
     * in its schema, so it **cannot load** a `project.json` that contains this field.
     * To roll back, first strip it with `jq 'del(.grants)'`.
     */
    grants: Type.Optional(Type.Array(ProjectGrantSchema)),
    /**
     * Permanent approvals for sites the project browser opens (spec PM-26, T-046). Applies only to this
     * project's sessions.
     *
     * ⚠️ Persisted format: code from before this field has `additionalProperties: false`, so it **cannot load**
     * a `project.json` that contains it. To roll back, first strip it with `jq 'del(.browserGrants)'`.
     */
    browserGrants: Type.Optional(Type.Array(ProjectBrowserGrantSchema)),
    /**
     * Which skeleton names added after `templateVersion` this project has been checked for (T-1424).
     * `through` is the version up to which the names were decided; `held` lists the ones found already in
     * the project folder — the user's, so sponge does not use them until the user moves them away. Absent:
     * decided up to `templateVersion`. Kept apart from `templateVersion`, which also says how far the
     * project files were migrated (`core/projects/skeleton-names.ts`).
     *
     * ⚠️ Persisted format: code from before this field has `additionalProperties: false`, so it **cannot
     * load** a `project.json` that contains it. To roll back, first strip it with `jq 'del(.skeletonNames)'`.
     */
    skeletonNames: Type.Optional(SkeletonNamesSchema),
  },
  { additionalProperties: false },
);
export type ProjectManifest = Static<typeof ProjectManifestSchema>;
export type ProjectAgent = Static<typeof ProjectAgentSchema>;
export type ProjectBudgets = Static<typeof ProjectBudgetsSchema>;

export const DEFAULT_BUDGETS: ProjectBudgets = {
  projectMd: 20_000,
  todoMd: 8_000,
  memoryMd: 16_000,
};

/**
 * A project's budgets: the base numbers times the `budgetScale` of the language it was created in.
 * The one place the budgets are computed; lint, the write guard, and distillation all read them here.
 */
export function projectBudgets(manifest: Pick<ProjectManifest, "locale">): ProjectBudgets {
  const scale = manifest.locale === undefined ? 1 : LOCALES[manifest.locale].budgetScale;
  return {
    projectMd: DEFAULT_BUDGETS.projectMd * scale,
    todoMd: DEFAULT_BUDGETS.todoMd * scale,
    memoryMd: DEFAULT_BUDGETS.memoryMd * scale,
  };
}

/**
 * `readOnly`: a newer build added fields this build does not know at the file's top level (T-1542,
 * `contracts/persisted-format.ts`); `value` is what this build knows of it and the file must not be written.
 * `newer` on a failure: a newer build wrote it (an unknown field inside an item) and nothing can be read here.
 */
export type ManifestParseResult =
  | { ok: true; value: ProjectManifest; readOnly?: NewerFormat }
  | { ok: false; reason: string; newer?: NewerFormat };

export function validateProjectManifest(raw: unknown): ManifestParseResult {
  const read = projectManifestFormat.parse(raw);
  if (read.ok) return read;
  const newer = isNewerParse(read) ? read : undefined;
  if (newer?.known !== undefined) return { ok: true, value: newer.known, readOnly: newer.newer };
  const first = read.issues[0];
  return {
    ok: false,
    reason: first ? `${first.path}: ${first.message}` : "invalid project manifest",
    ...(newer !== undefined ? { newer: newer.newer } : {}),
  };
}

const projectManifestFormat = persistedFormat(ProjectManifestSchema);
