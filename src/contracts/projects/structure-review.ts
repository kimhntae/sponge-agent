/**
 * contracts/projects/structure-review.ts
 *
 * Contract of the weekly structure review (spec WM-04): the change plan, the files the review keeps
 * outside the project folder, and the `/structure` command.
 *
 * **The plan is data.** A plan is a list of four kinds of operation and nothing else; what the user
 * is shown and what is carried out are the same stored list, and no model reads it again in between.
 * Two shapes exist on purpose:
 *
 *  - the **draft** is what the model returns. It has no fingerprint and no dependency field — a
 *    model that sends either is rejected, so it cannot vouch for a file it has not seen.
 *  - the **stored operation** is a draft operation that passed the structural checks
 *    (`core/projects/structure-review.ts`), with the fingerprint the harness took from its own survey.
 *
 * There is no delete operation and no way to spell one: the union is closed.
 *
 * The caps are here rather than beside the other file caps because the schemas need them and
 * `contracts` cannot import `core`; `core/projects/file-contracts.ts` re-exports them.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord, type ParseResult } from "../parse.js";
import { persistedFormat, persistedFormatWith } from "../persisted-format.js";

/** Most operations one plan holds: what a user can read and choose from on one screen. */
export const STRUCTURE_REVIEW_MAX_OPS = 30;
/** Cap, in characters, of the one-line texts in a plan (the reason and a table row's purpose). */
export const STRUCTURE_REVIEW_TEXT_MAX_CHARS = 80;
/** Cap, in characters, of a path in a plan. */
export const STRUCTURE_REVIEW_PATH_MAX_CHARS = 240;

/**
 * Whether a string is a plan path: relative to the project folder, `/`-separated, with no empty, `.`
 * or `..` segment, no backslash, and no control or invisible formatting character (a right-to-left
 * override would make the path shown to the user read differently from the one carried out).
 *
 * Shape only. Whether the path may be touched (skeleton, dot names, the archive) is decided in `core`.
 */
export function isStructurePlanPath(value: string): boolean {
  if (value.length === 0 || value.length > STRUCTURE_REVIEW_PATH_MAX_CHARS) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("\\")) return false;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** Whether a string fits a one-line text field of a plan. */
export function isStructurePlanText(value: string): boolean {
  return value.length <= STRUCTURE_REVIEW_TEXT_MAX_CHARS && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

const PathSchema = Type.String({ minLength: 1, maxLength: STRUCTURE_REVIEW_PATH_MAX_CHARS });
const TextSchema = Type.String({ maxLength: STRUCTURE_REVIEW_TEXT_MAX_CHARS });
const closed = { additionalProperties: false } as const;

const ArchiveDraftSchema = Type.Object({ kind: Type.Literal("archive"), path: PathSchema, reason: TextSchema }, closed);
const MoveDraftSchema = Type.Object(
  { kind: Type.Literal("move"), from: PathSchema, to: PathSchema, reason: TextSchema },
  closed,
);
const MkdirDraftSchema = Type.Object({ kind: Type.Literal("mkdir"), path: PathSchema, reason: TextSchema }, closed);
const StructureRowDraftSchema = Type.Object(
  {
    kind: Type.Literal("structureRow"),
    action: Type.Union([Type.Literal("add"), Type.Literal("remove")]),
    folder: PathSchema,
    purpose: Type.Optional(TextSchema),
    reason: TextSchema,
  },
  closed,
);

/** One operation as the model proposes it. */
export const StructureOpDraftSchema = Type.Union([
  ArchiveDraftSchema,
  MoveDraftSchema,
  MkdirDraftSchema,
  StructureRowDraftSchema,
]);
export type StructureOpDraft = Static<typeof StructureOpDraftSchema>;

/** The model's whole answer. */
export const StructurePlanDraftSchema = Type.Object(
  { ops: Type.Array(StructureOpDraftSchema, { minItems: 1, maxItems: STRUCTURE_REVIEW_MAX_OPS }) },
  closed,
);
export type StructurePlanDraft = Static<typeof StructurePlanDraftSchema>;

/**
 * What a source looked like when the harness surveyed it. A file is its size and modification time;
 * a folder is the count, total size, latest modification time and a hash over the name, size and
 * time of each file it holds. Applying a plan compares these and skips an operation whose source no longer matches.
 */
export const StructureFingerprintSchema = Type.Union([
  Type.Object({ kind: Type.Literal("file"), size: Type.Number(), mtimeMs: Type.Number() }, closed),
  Type.Object(
    {
      kind: Type.Literal("dir"),
      entries: Type.Integer({ minimum: 0 }),
      size: Type.Number(),
      mtimeMs: Type.Number(),
      names: Type.String(),
    },
    closed,
  ),
]);
export type StructureFingerprint = Static<typeof StructureFingerprintSchema>;

/** Numbers (1-based, as shown to the user) of the operations this one cannot run without. */
const DependsOnSchema = Type.Array(Type.Integer({ minimum: 1, maximum: STRUCTURE_REVIEW_MAX_OPS }), {
  maxItems: STRUCTURE_REVIEW_MAX_OPS,
});

/** One operation that passed the structural checks. `archive` and `move` carry their source's fingerprint. */
export const StructureOpSchema = Type.Union([
  Type.Object(
    { ...ArchiveDraftSchema.properties, source: StructureFingerprintSchema, dependsOn: DependsOnSchema },
    closed,
  ),
  Type.Object(
    { ...MoveDraftSchema.properties, source: StructureFingerprintSchema, dependsOn: DependsOnSchema },
    closed,
  ),
  Type.Object({ ...MkdirDraftSchema.properties, dependsOn: DependsOnSchema }, closed),
  Type.Object({ ...StructureRowDraftSchema.properties, dependsOn: DependsOnSchema }, closed),
]);
export type StructureOp = Static<typeof StructureOpSchema>;

/**
 * The one proposal waiting for the user. `shownAt` is set when the user was shown this very
 * proposal; a proposal that was never shown cannot be applied or rejected by number.
 */
export const StructureProposalSchema = Type.Object(
  {
    version: Type.Literal(1),
    createdAt: Type.String({ minLength: 1 }),
    shownAt: Type.Optional(Type.String({ minLength: 1 })),
    ops: Type.Array(StructureOpSchema, { minItems: 1, maxItems: STRUCTURE_REVIEW_MAX_OPS }),
  },
  closed,
);
export type StructureProposal = Static<typeof StructureProposalSchema>;

/** Why an operation was not carried out, or not undone. */
export const STRUCTURE_SKIP_REASONS = [
  "changed",
  "missing",
  "dest_exists",
  "dependency",
  "already",
  "cap",
  "blocked",
  "io",
  "not_empty",
] as const;
export type StructureSkipReason = (typeof STRUCTURE_SKIP_REASONS)[number];

/**
 * Where one operation of an application stands. `pending` is written before anything moves, so a
 * record whose process died still says which operations may have happened.
 */
export const STRUCTURE_APPLIED_STATUSES = ["pending", "done", "skipped", "failed", "undone"] as const;

/** A union of string literals that keeps the literal types (a mapped `Type.Literal` list widens to `string`). */
const literals = <T extends string>(values: readonly T[]) =>
  Type.Unsafe<T>(Type.Union(values.map((value) => Type.Literal(value))));

export const StructureAppliedOpSchema = Type.Object(
  {
    /** The number the user chose it by. */
    number: Type.Integer({ minimum: 1, maximum: STRUCTURE_REVIEW_MAX_OPS }),
    op: StructureOpSchema,
    status: literals(STRUCTURE_APPLIED_STATUSES),
    reason: Type.Optional(literals(STRUCTURE_SKIP_REASONS)),
    /** Where the source went (`move`, `archive`). */
    dest: Type.Optional(PathSchema),
    /** Folders this operation made, outermost first; undo removes the ones that are empty. */
    createdDirs: Type.Optional(Type.Array(PathSchema, { maxItems: 64 })),
    /** What the moved entry looked like right after the move; undo skips it if it has changed since. */
    moved: Type.Optional(StructureFingerprintSchema),
  },
  closed,
);
export type StructureAppliedOp = Static<typeof StructureAppliedOpSchema>;

/** The last application. `finished` is false from the first write until every operation has an outcome. */
export const StructureAppliedRecordSchema = Type.Object(
  {
    version: Type.Literal(1),
    appliedAt: Type.String({ minLength: 1 }),
    finished: Type.Boolean(),
    undone: Type.Boolean(),
    ops: Type.Array(StructureAppliedOpSchema, { minItems: 1, maxItems: STRUCTURE_REVIEW_MAX_OPS }),
    /** `STRUCTURE.md` before and after the row operations; absent when no row was written. */
    structureDoc: Type.Optional(Type.Object({ before: Type.String(), after: Type.String() }, closed)),
  },
  closed,
);
export type StructureAppliedRecord = Static<typeof StructureAppliedRecordSchema>;

/** When the review last reached an answer for this project (ISO time). */
export const StructureReviewStateSchema = Type.Object(
  { version: Type.Literal(1), lastReviewedAt: Type.Optional(Type.String({ minLength: 1 })) },
  closed,
);
export type StructureReviewState = Static<typeof StructureReviewStateSchema>;

function opPaths(op: StructureOpDraft): string[] {
  if (op.kind === "move") return [op.from, op.to];
  if (op.kind === "structureRow") return [op.folder];
  return [op.path];
}

function opTexts(op: StructureOpDraft): string[] {
  return op.kind === "structureRow" && op.purpose !== undefined ? [op.reason, op.purpose] : [op.reason];
}

/** Path and text shapes of one operation — the part a JSON schema cannot say. */
export function isWellFormedStructureOp(op: StructureOpDraft): boolean {
  return opPaths(op).every(isStructurePlanPath) && opTexts(op).every(isStructurePlanText);
}

function fail<T>(message: string): ParseResult<T> {
  return { ok: false, issues: [{ path: "", message }] };
}

function parseWith<T extends { ops: readonly StructureOpDraft[] }>(
  schema: Parameters<typeof Value.Check>[0],
  input: unknown,
): ParseResult<T> {
  if (!Value.Check(schema, input)) {
    return { ok: false, issues: [...Value.Errors(schema, input)].map((e) => ({ path: e.path, message: e.message })) };
  }
  const value = input as T;
  return value.ops.every(isWellFormedStructureOp) ? { ok: true, value } : fail("malformed path or text");
}

/**
 * The model's answer, one operation at a time: operations that are well-formed are kept and the
 * rest are counted, so one bad line does not cost the user the whole proposal. Only the first
 * `STRUCTURE_REVIEW_MAX_OPS` entries are looked at. Fails when the answer is not `{ ops: [...] }`.
 */
export function parseStructurePlanDraftOps(
  input: unknown,
): ParseResult<{ ops: StructureOpDraft[]; dropped: number; truncated: boolean }> {
  if (!isRecord(input)) return fail("not an object");
  const keys = Object.keys(input);
  const raw = input["ops"];
  if (keys.length !== 1 || !Array.isArray(raw)) return fail("expected exactly one field, ops (an array)");
  const head = raw.slice(0, STRUCTURE_REVIEW_MAX_OPS);
  const ops: StructureOpDraft[] = [];
  for (const candidate of head) {
    if (Value.Check(StructureOpDraftSchema, candidate) && isWellFormedStructureOp(candidate)) ops.push(candidate);
  }
  return { ok: true, value: { ops, dropped: head.length - ops.length, truncated: raw.length > head.length } };
}

export function parseStructureProposal(input: unknown): ParseResult<StructureProposal> {
  return parseWith<StructureProposal>(StructureProposalSchema, input);
}

export function parseStructureAppliedRecord(input: unknown): ParseResult<StructureAppliedRecord> {
  if (!Value.Check(StructureAppliedRecordSchema, input)) {
    return {
      ok: false,
      issues: [...Value.Errors(StructureAppliedRecordSchema, input)].map((e) => ({ path: e.path, message: e.message })),
    };
  }
  const wellFormed = input.ops.every(
    (entry) =>
      isWellFormedStructureOp(entry.op) &&
      (entry.dest === undefined || isStructurePlanPath(entry.dest)) &&
      (entry.createdDirs ?? []).every(isStructurePlanPath),
  );
  return wellFormed ? { ok: true, value: input } : fail("malformed path or text");
}

export function parseStructureReviewState(input: unknown): ParseResult<StructureReviewState> {
  if (Value.Check(StructureReviewStateSchema, input)) return { ok: true, value: input };
  return {
    ok: false,
    issues: [...Value.Errors(StructureReviewStateSchema, input)].map((e) => ({ path: e.path, message: e.message })),
  };
}

/**
 * What the user asked `/structure` to do. `numbers` absent means every operation. `rename` gives the move
 * numbered `number` another destination before it is applied.
 */
export type StructureCommand =
  | { readonly kind: "show" }
  | { readonly kind: "apply"; readonly numbers?: readonly number[] }
  | { readonly kind: "reject" }
  | { readonly kind: "undo" }
  | { readonly kind: "rename"; readonly number: number; readonly to: string };

/**
 * Checks the arguments of `rename`: a plan number and a destination path (shape only — whether the path may
 * be used is decided against the folder when the destination is changed).
 */
export function parseStructureRename(number: unknown, to: unknown): ParseResult<{ number: number; to: string }> {
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > STRUCTURE_REVIEW_MAX_OPS) {
    return fail("the number must be an integer within the plan");
  }
  if (typeof to !== "string" || !isStructurePlanPath(to.trim())) return fail("the destination must be a path inside the project");
  return { ok: true, value: { number, to: to.trim() } };
}

/**
 * Checks a list of chosen numbers: integers from 1 to the cap, each once. A list that fails is an
 * error and never falls back to "all" — a typo must not apply operations nobody chose.
 */
export function parseStructureSelection(input: unknown): ParseResult<number[]> {
  if (!Array.isArray(input) || input.length === 0 || input.length > STRUCTURE_REVIEW_MAX_OPS) {
    return fail("expected a non-empty list of numbers");
  }
  const numbers: number[] = [];
  for (const item of input) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > STRUCTURE_REVIEW_MAX_OPS) {
      return fail("numbers must be integers within the plan");
    }
    if (numbers.includes(item)) return fail("a number is listed twice");
    numbers.push(item);
  }
  return { ok: true, value: numbers };
}

/**
 * Parses the text after `/structure`. Both channels call this one function, so `apply 1,3` means the
 * same thing on each.
 */
export function parseStructureCommand(args: string): ParseResult<StructureCommand> {
  const text = args.trim();
  if (text === "") return { ok: true, value: { kind: "show" } };
  if (text === "reject") return { ok: true, value: { kind: "reject" } };
  if (text === "undo") return { ok: true, value: { kind: "undo" } };
  if (text === "apply") return { ok: true, value: { kind: "apply" } };
  const rename = /^rename\s+(\d{1,3})\s+(\S.*)$/s.exec(text);
  if (rename) {
    const parsed = parseStructureRename(Number(rename[1]), rename[2]);
    return parsed.ok ? { ok: true, value: { kind: "rename", ...parsed.value } } : parsed;
  }
  const match = /^apply\s+(\d{1,3}(?:\s*,\s*\d{1,3})*)$/.exec(text);
  if (!match) return fail("unknown subcommand");
  const selection = parseStructureSelection(match[1]!.split(",").map((part) => Number(part.trim())));
  return selection.ok ? { ok: true, value: { kind: "apply", numbers: selection.value } } : selection;
}

/**
 * What the command surfaces call. Every method returns the text to show, already in the display
 * language: the channels print it and decide nothing (`app/projects/structure-review-service.ts`).
 */
export interface StructureReviewAdmin {
  show(projectId: string): string;
  apply(projectId: string, numbers?: readonly number[]): string;
  reject(projectId: string): string;
  undo(projectId: string): string;
  /** Gives the waiting move `number` the destination `to`; moves nothing. */
  rename(projectId: string, number: number, to: string): string;
  /** The text for a command that could not be parsed. */
  usage(): string;
}

/** How the store reads its three files — the newer-file rule included (`contracts/persisted-format.ts`). */
export const structureReviewStateFormat = persistedFormat(StructureReviewStateSchema);
export const structureProposalFormat = persistedFormatWith(StructureProposalSchema, parseStructureProposal);
export const structureAppliedRecordFormat = persistedFormatWith(StructureAppliedRecordSchema, parseStructureAppliedRecord);
