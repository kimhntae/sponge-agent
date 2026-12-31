/**
 * T-1627 — the literal values each persisted file's schema accepts, per file version.
 *
 * Rule 2 of `src/contracts/persisted-format.ts`: widening a value raises the file's `version`, so a build that
 * predates the value reads the file as newer (read-only) instead of broken. This table makes that rule fail loudly:
 * a literal added without a new version row fails here. **Rows are never edited** — a new value means a new
 * version and a new row; the old row stays as the record of what that version held.
 *
 * Rule 1 exception: inside the items of a list file (`cron.json` jobs, `conversations.json` items) a value may be
 * widened without a bump — an older build keeps such an item in the file and does not use it, and a bump would make
 * it use none of the file. Those item paths are `itemPaths` and are not walked. `conversations.json` is left out
 * altogether: its envelope holds no literal besides `version`, and its items are all exempt.
 * One row edited twice (T-1914, T-2014): `missed-notifications.json` version 1 gained the file kind inside an item's `files` without a bump. An
 * older build already reads a file whose item carries the new `files` field as newer (an unknown field), which is what
 * a bump would buy, and a bump would also shut a rolled-back build out of inboxes that hold no files.
 * T-2014 edited the same row the same way: an item gained the new field `format`.
 * Not listed: `sessions.json` (no schema-level literals, open entries).
 * `skill-approvals.json` is listed (T-1657): its top level is an open name map, so its version field is `$version`.
 */
import { SecretListFileSchema, SecretValuesFileSchema } from "../../src/contracts/secrets/secret-files.js";
import { Type, type TSchema } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { knownVersionOf, versionKeyOf } from "../../src/contracts/persisted-format.js";
import { ApprovalManifestSchema, SkillApprovalEntrySchema } from "../../src/contracts/skills/approval.js";
import { PersistedCronJobsFileSchema } from "../../src/contracts/cron/persisted.js";
import { CronLastRunFileSchema } from "../../src/contracts/cron/last-run.js";
import { WatchCursorFileSchema } from "../../src/contracts/cron/watch-cursor.js";
import { SiteExperienceFileSchema } from "../../src/contracts/browser/site-experience.js";
import { ProfileStateSchema } from "../../src/contracts/models/profile-state.js";
import { ProjectManifestSchema } from "../../src/contracts/projects/manifest.js";
import { ProjectRegistrySchema } from "../../src/contracts/projects/registry.js";
import { MissedInboxFileSchema } from "../../src/contracts/projects/missed-inbox-file.js";
import { RollbackCandidateFileSchema } from "../../src/contracts/projects/rollback-candidate.js";
import {
  StructureAppliedRecordSchema,
  StructureProposalSchema,
  StructureReviewStateSchema,
} from "../../src/contracts/projects/structure-review.js";
import { SystemJobStateFileSchema } from "../../src/contracts/system-jobs/job.js";

/** Path → sorted literal values. Paths use `/*` for list items and map values. */
type Literals = Record<string, readonly (string | number | boolean)[]>;

type FileEntry = {
  readonly file: string;
  readonly schema: TSchema;
  /** Rule 1 item paths, not walked. */
  readonly itemPaths?: readonly string[];
  /** Version → the literals that version holds. Empty for a schema without a version and without literals. */
  readonly literals: Readonly<Record<number, Literals>>;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every literal in `schema` by path, the root version field (`version` or `$version`) left out (it is the version itself), `itemPaths` not walked. */
function literalsOf(schema: TSchema, itemPaths: readonly string[] = []): Literals {
  const found = new Map<string, Set<string | number | boolean>>();
  const versionKey = versionKeyOf(schema);
  const walk = (node: unknown, at: string): void => {
    if (!isObject(node) || itemPaths.includes(at)) return;
    const value = node["const"];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      found.set(at, (found.get(at) ?? new Set()).add(value));
    }
    for (const key of ["anyOf", "allOf", "oneOf"]) {
      const list = node[key];
      if (Array.isArray(list)) for (const branch of list) walk(branch, at);
    }
    const properties = node["properties"];
    if (isObject(properties)) {
      for (const [name, child] of Object.entries(properties)) {
        if (at === "" && name === versionKey) continue;
        walk(child, `${at}/${name}`);
      }
    }
    const items = node["items"];
    if (Array.isArray(items)) for (const item of items) walk(item, `${at}/*`);
    else walk(items, `${at}/*`);
    const pattern = node["patternProperties"];
    if (isObject(pattern)) for (const child of Object.values(pattern)) walk(child, `${at}/*`);
    walk(node["additionalProperties"], `${at}/*`);
  };
  walk(schema, "");
  const out: Record<string, (string | number | boolean)[]> = {};
  for (const [at, values] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    out[at] = [...values].sort((a, b) => String(a).localeCompare(String(b)));
  }
  return out;
}

/** Why `entry` breaks rule 2, or `undefined` when it keeps it. */
function ruleBreak(entry: FileEntry): string | undefined {
  const now = literalsOf(entry.schema, entry.itemPaths);
  const version = knownVersionOf(entry.schema);
  if (version === undefined) {
    if (Object.keys(now).length === 0) return undefined;
    return `${entry.file} has values but no version: add version reading first (absent = 1), then record its row`;
  }
  const row = entry.literals[version];
  if (row === undefined) return `${entry.file} is at version ${version}, which has no row: add the row for it`;
  if (JSON.stringify(row) === JSON.stringify(now)) return undefined;
  return (
    `${entry.file} changed its values at version ${version} — raise its version and add a new row ` +
    `(rows are never edited). Now: ${JSON.stringify(now)}`
  );
}

const FILES: readonly FileEntry[] = [
  {
    file: "cron.json",
    schema: PersistedCronJobsFileSchema,
    itemPaths: ["/jobs/*"],
    literals: { 2: {} },
  },
  {
    file: "cron-last-run.json",
    schema: CronLastRunFileSchema,
    literals: { 1: { "/runs/*/outcome": ["aborted", "completed", "failed", "started", "undelivered"] } },
  },
  { file: "cron-watch.json", schema: WatchCursorFileSchema, literals: { 1: {} } },
  {
    file: "browser sites",
    schema: SiteExperienceFileSchema,
    literals: { 1: { "/sites/*/lastBlock/window": ["anonymous", "logged-in"] } },
  },
  { file: "profiles.json", schema: ProfileStateSchema, literals: {} },
  {
    file: "project.json",
    schema: ProjectManifestSchema,
    literals: {
      1: {
        "/browserGrants/*/window": ["anonymous", "logged-in"],
        "/grants/*/mode": ["read", "write"],
        "/locale": ["en", "ko"],
      },
    },
  },
  { file: "secrets.json", schema: SecretListFileSchema, literals: { 1: { "/secrets/*/place": ["file", "keychain"] } } },
  { file: "secret-values.json", schema: SecretValuesFileSchema, literals: { 1: {} } },
  { file: "projects.json", schema: ProjectRegistrySchema, literals: { 1: {} } },
  { file: "skill-approvals.json", schema: ApprovalManifestSchema, literals: { 1: {} } },
  {
    file: "missed-notifications.json",
    schema: MissedInboxFileSchema,
    literals: {
      // T-1914 added `/items/*/files/*/kind` and T-2014 `/items/*/format` without a bump — the one edited row (see the header).
      1: {
        "/damage/*/kind": ["corrupt", "unreadable"],
        "/items/*/files/*/kind": ["document", "photo"],
        "/items/*/format": ["markdown"],
        "/items/*/kind": ["cronResult", "notice", "securityAlert"],
      },
    },
  },
  { file: "rollback candidates", schema: RollbackCandidateFileSchema, literals: { 1: {} } },
  {
    file: "structure-review/proposal.json",
    schema: StructureProposalSchema,
    literals: {
      1: {
        "/ops/*/action": ["add", "remove"],
        "/ops/*/kind": ["archive", "mkdir", "move", "structureRow"],
        "/ops/*/source/kind": ["dir", "file"],
      },
    },
  },
  {
    file: "structure-review/applied.json",
    schema: StructureAppliedRecordSchema,
    literals: {
      1: {
        "/ops/*/moved/kind": ["dir", "file"],
        "/ops/*/op/action": ["add", "remove"],
        "/ops/*/op/kind": ["archive", "mkdir", "move", "structureRow"],
        "/ops/*/op/source/kind": ["dir", "file"],
        "/ops/*/reason": ["already", "blocked", "cap", "changed", "dependency", "dest_exists", "io", "missing", "not_empty"],
        "/ops/*/status": ["done", "failed", "pending", "skipped", "undone"],
      },
    },
  },
  { file: "structure-review/state.json", schema: StructureReviewStateSchema, literals: { 1: {} } },
  {
    file: "system-jobs.json",
    schema: SystemJobStateFileSchema,
    literals: { 1: { "/jobs/*/lastResult/outcome": ["done", "failed", "nothing"] } },
  },
];

describe("T-1627 persisted values are fixed per file version", () => {
  it.each(FILES.map((entry) => [entry.file, entry] as const))("PFL-1 %s — its values match its version's row", (_file, entry) => {
    expect(ruleBreak(entry)).toBeUndefined();
  });

  const v1 = (properties: Record<string, TSchema>): TSchema =>
    Type.Object({ version: Type.Literal(1), ...properties }, { additionalProperties: false });
  const kinds = (...values: string[]): TSchema => Type.Union(values.map((value) => Type.Literal(value)));

  it("PFL-2 a value added without a version bump fails and says to raise the version", () => {
    const entry: FileEntry = {
      file: "fake.json",
      schema: v1({ kind: kinds("a", "b", "c") }),
      literals: { 1: { "/kind": ["a", "b"] } },
    };
    expect(ruleBreak(entry)).toMatch(/raise its version and add a new row/);
  });

  it("PFL-3 a schema with values and no version fails and says to read a version first", () => {
    const entry: FileEntry = {
      file: "fake.json",
      schema: Type.Object({ kind: kinds("a") }),
      literals: {},
    };
    expect(ruleBreak(entry)).toMatch(/no version: add version reading first/);
  });

  it("PFL-4 a value widened inside a rule-1 list item passes without a bump", () => {
    const schema = v1({ jobs: Type.Array(Type.Object({ kind: kinds("a", "b", "new") })) });
    expect(ruleBreak({ file: "fake.json", schema, itemPaths: ["/jobs/*"], literals: { 1: {} } })).toBeUndefined();
  });

  it("PFL-5 the same value outside the item paths fails (envelope, notification kind, grant mode)", () => {
    const schema = v1({
      mode: kinds("x", "new"),
      items: Type.Array(Type.Object({ kind: kinds("a", "new") })),
      grants: Type.Optional(Type.Array(Type.Object({ mode: kinds("r", "new") }))),
    });
    const row = { "/grants/*/mode": ["r"], "/items/*/kind": ["a"], "/mode": ["x"] };
    expect(ruleBreak({ file: "fake.json", schema, literals: { 1: row } })).toMatch(/raise its version/);
  });

  it("PFL-6 a bump with a new row passes; the old row stays", () => {
    const schema = Type.Object({ version: Type.Union([Type.Literal(1), Type.Literal(2)]), kind: kinds("a", "b") });
    const entry: FileEntry = { file: "fake.json", schema, literals: { 1: { "/kind": ["a"] }, 2: { "/kind": ["a", "b"] } } };
    expect(ruleBreak(entry)).toBeUndefined();
  });

  it("PFL-7 a version without a row fails", () => {
    const entry: FileEntry = { file: "fake.json", schema: v1({ kind: kinds("a") }), literals: {} };
    expect(ruleBreak(entry)).toMatch(/has no row/);
  });

  it("T-1657 RV-16 skill-approvals.json is in the table at version 1 and its `$version` literal is not a value", () => {
    const entry = FILES.find((f) => f.file === "skill-approvals.json");
    expect(entry?.schema).toBe(ApprovalManifestSchema);
    expect(literalsOf(ApprovalManifestSchema)).toEqual({});
    expect(entry && ruleBreak(entry)).toBeUndefined();
  });

  it("T-1657 RV-17 a value added inside an approval entry without raising `$version` fails", () => {
    const schema = Type.Object(
      { $version: Type.Optional(Type.Literal(1)) },
      {
        additionalProperties: Type.Object(
          { ...SkillApprovalEntrySchema.properties, kind: kinds("x") },
          { additionalProperties: false },
        ),
      },
    );
    expect(ruleBreak({ file: "skill-approvals.json", schema, literals: { 1: {} } })).toMatch(/raise its version and add a new row/);
  });
});
