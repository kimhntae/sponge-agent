/**
 * core/projects/personal-layer.ts
 *
 * Single definition of personal-layer entries. Pure — no IO.
 *
 * ## Why this file exists
 *
 * The personal layer (`memory.md`·`todo.md`·`memory/`) used to be written out separately in several
 * places. Every consumer now derives from `PERSONAL_LAYER_ENTRIES`:
 *   - `PRIVATE_FILE_RE` in `write-guard.ts` (via `personalLayerAlternation`)
 *   - `RESERVED_ENTRIES` in `file-contracts.ts`, from which `delete-guard.ts` builds its protected list
 *   - the boundary's absolute-path lists (`personalLayerPaths`, used by `app/security/sandbox-resolver.ts`)
 *   - the bwrap placeholder list in `bwrap-plan.ts`
 *
 * When the expressions diverge, editing only one side causes an incident — a failure mode this
 * repo has already hit (2026-08-22: `PRIVATE_FILE_RE` misjudged `skills/memory/` as part of the
 * personal layer). Deriving everything from here removes the divergence itself.
 *
 * ## Why entries distinguish file from directory
 *
 * In a regex alternation (`personalLayerAlternation`), a directory only means something **together with its
 * separator** — writing just `memory` would also match `memory.md` and `memoryX`. An absolute-path
 * list needs no such distinction (`isWithin` requires a boundary character). So the kind is carried
 * as data, and each derivation function interprets it on its own.
 */
import path from "node:path";
import type { InputTrust, SessionTrust } from "../../contracts/projects/context.js";
import { escapeRegExp } from "../text/escape-regexp.js";
import { trustCapabilities } from "../security/trust-capabilities.js";

export type PersonalLayerEntry = {
  readonly name: string;
  readonly kind: "file" | "dir";
};

/**
 * Personal-layer entries — **this list is the only definition.**
 *
 * `as const satisfies` keeps the literal names so that `PersonalFileName` is derived from here
 * instead of being written out again next to the writer.
 */
export const PERSONAL_LAYER_ENTRIES = [
  { name: "memory.md", kind: "file" },
  { name: "todo.md", kind: "file" },
  { name: "memory", kind: "dir" },
] as const satisfies readonly PersonalLayerEntry[];

/** Personal-layer files directly under the project folder (`memory.md`·`todo.md`). */
export type PersonalFileName = Extract<(typeof PERSONAL_LAYER_ENTRIES)[number], { kind: "file" }>["name"];

const PERSONAL_FILE_NAMES: ReadonlySet<string> = new Set(
  PERSONAL_LAYER_ENTRIES.filter((entry) => entry.kind === "file").map((entry) => entry.name),
);

/** Exact-name check (case-sensitive) — the runtime half of the type split between store and writer. */
export function isPersonalFileName(name: string): name is PersonalFileName {
  return PERSONAL_FILE_NAMES.has(name);
}

/**
 * Absolute paths of the personal layer, resolved against the project directory.
 *
 * Used by the boundary (`SandboxSpec.denyWritePaths`). The files need not exist yet — the decision
 * is a string comparison, and normalization (`platform/sandbox/normalize.ts`) only realpaths the
 * existing ancestors, then appends the rest as is.
 */
export function personalLayerPaths(projectDir: string): string[] {
  return PERSONAL_LAYER_ENTRIES.map((entry) => path.join(projectDir, entry.name));
}

/**
 * Regex alternation fragment — `memory\.md|todo\.md|memory[/\\]`.
 *
 * `PRIVATE_FILE_RE` in `write-guard.ts` inserts it **only into the target part**. The surrounding
 * pattern (the project path segments) stays literal, because a rationale comment for the
 * 2026-08-22 incident is attached to it; assembling it would make that comment refer to something
 * that no longer exists.
 */
export function personalLayerAlternation(): string {
  return PERSONAL_LAYER_ENTRIES.map((entry) =>
    entry.kind === "dir"
      ? `${escapeRegExp(entry.name)}[/\\\\]`
      : escapeRegExp(entry.name),
  ).join("|");
}

/**
 * Whether a session may **read** the personal layer (memory, todo, daily logs) — the one rule for all three.
 *
 * Only the owner talking live (`live-owner`) reads it (spec PM-25, PM-15). Two axes both have to hold:
 * the output must reach the owner alone (`OutputReach` — otherwise reading is itself a leak), and the owner must be
 * the one feeding input right now (`InputTrust`). A scheduled run's output also goes only to the owner, but its
 * input is a re-injected instruction plus whatever it fetched, so it is given no personal memory at all: hidden
 * instructions in fetched text cannot be told to send what is never in reach.
 *
 * Writes are the separate decision `personalWrite` in `core/security/trust-capabilities.ts`. A missing coordinate is lowered to `NARROWEST_TRUST` by
 * the caller (fail-closed).
 */
export function personalReadAllowed(session: SessionTrust): boolean {
  return session.reach === "owner-only" && trustCapabilities(session.trust).personalRead;
}

/**
 * Absolute paths the **kernel** must refuse to read for this input trust — the whole personal layer, for every
 * session that is not a live owner.
 *
 * Only `trust` is known where the boundary is built (not `reach`). That is enough: the one trust with the
 * `personalRead` capability (`live-owner`) always pairs with `owner-only` output, so a trust without it refuses
 * exactly what `personalReadAllowed` refuses. The files need not
 * exist yet (see `personalLayerPaths`).
 */
export function personalLayerReadDenyPaths(projectDir: string, trust: InputTrust): string[] {
  return trustCapabilities(trust).personalRead ? [] : personalLayerPaths(projectDir);
}
