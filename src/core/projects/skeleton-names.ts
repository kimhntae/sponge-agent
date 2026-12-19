/**
 * core/projects/skeleton-names.ts
 *
 * Whether an older project has received the skeleton names added after it was created — pure, no IO.
 * The record is `ProjectManifest.skeletonNames`; `app/projects/skeleton-names.ts` reads the folder and writes it.
 *
 * ## The rule
 *
 * A name added at a version later than the project's (`TEMPLATE_VERSIONS`) was never made by sponge in that
 * project. So the first time the project is checked for it:
 *
 * - the name is not in the project folder → it is sponge's from now on (made when first needed, like `archive/`);
 * - it is there → it is the user's. It is **held**: the feature that uses the name stays off in this project
 *   until the user moves the entry away, and everything else runs as the new version. The structure review
 *   proposes the move, to a destination this file computes by rule — the same folder gives the same plan.
 *
 * The check is recorded once (`through`), because afterwards the folder can no longer tell: once a held name
 * is released and sponge makes it, the entry there is sponge's although an older version is still stored.
 * `templateVersion` is left alone — it also says how far the project files were migrated.
 *
 * Names are compared as the filesystem does (letter case and Unicode form ignored — `pathKey`).
 */
import path from "node:path";
import type { ReservedEntry } from "../../contracts/projects/file-contract.js";
import type { ProjectManifest, SkeletonNamesRecord } from "../../contracts/projects/manifest.js";
import type { StructureOpDraft } from "../../contracts/projects/structure-review.js";
import { CURRENT_TEMPLATE_VERSION, TEMPLATE_VERSIONS, templateVersionOfName } from "../../contracts/projects/template-versions.js";
import { isReservedEntryName } from "./file-contracts.js";
import { pathKey, type HomeSurvey } from "./structure-review.js";

type NamesManifest = Pick<ProjectManifest, "templateVersion" | "skeletonNames">;

/** The version up to which the project's skeleton names have been decided. */
function decidedThrough(manifest: NamesManifest): number {
  return Math.max(manifest.templateVersion, manifest.skeletonNames?.through ?? 0);
}

/** Skeleton entries added after the project's decided version, up to `current`. */
function undecidedEntries(manifest: NamesManifest, current: number): ReservedEntry[] {
  const from = decidedThrough(manifest);
  return TEMPLATE_VERSIONS.filter((row) => row.version > from && row.version <= current).flatMap((row) => row.added);
}

/**
 * Whether the held names include this name, compared as the filesystem compares names (`pathKey`) — the one
 * test every guard uses to ask "is this name the user's in this project". The record keeps the canonical
 * spelling while the entry on disk may differ in case (`Structure.md`), so a plain `includes` would split
 * the guards' answers.
 */
export function holdsSkeletonName(held: readonly string[], name: string): boolean {
  const key = pathKey(name);
  return held.some((heldName) => pathKey(heldName) === key);
}

/**
 * Whether an absolute path is a held entry directly under the project folder, or anything inside it. Only the
 * first segment below `home` is looked at: a held name deeper down (`notes/STRUCTURE.md`) is an ordinary user
 * path and was never skeleton. The home itself and paths outside it are never held — this answers for this
 * project only, so another project's path or a granted folder keeps the skeleton rules.
 */
export function isHeldEntryPath(absolutePath: string, home: string, held: readonly string[]): boolean {
  if (held.length === 0 || !path.isAbsolute(absolutePath)) return false;
  const relative = path.relative(path.resolve(home), path.resolve(absolutePath));
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  const first = relative.split(/[/\\]/)[0]!;
  return holdsSkeletonName(held, first);
}

/**
 * The record after checking the names not decided yet against the names directly under the project folder,
 * or `undefined` when there is nothing to decide (then nothing is written — a project whose version already
 * has every name never gets the field).
 */
export function decideSkeletonNames(
  manifest: NamesManifest,
  topLevelNames: readonly string[],
  current: number = CURRENT_TEMPLATE_VERSION,
): SkeletonNamesRecord | undefined {
  const pending = undecidedEntries(manifest, current);
  if (pending.length === 0) return undefined;
  const present = new Set(topLevelNames.map(pathKey));
  const held = [...(manifest.skeletonNames?.held ?? [])];
  for (const entry of pending) if (present.has(pathKey(entry.name)) && !held.includes(entry.name)) held.push(entry.name);
  return { through: current, held };
}

/**
 * Whether sponge may use this skeleton name in the project. A name not decided yet counts as not usable:
 * the caller decides first (`decideSkeletonNames`). A name that is not skeleton is not this rule's business.
 */
export function isSkeletonNameUsable(manifest: NamesManifest, name: string): boolean {
  const version = templateVersionOfName(name);
  if (version === undefined || version <= manifest.templateVersion) return true;
  const record = manifest.skeletonNames;
  if (record === undefined || version > record.through) return false;
  return !record.held.includes(name);
}

/**
 * The names the project's user holds: the recorded ones, and — when the check has not run yet — the undecided
 * names already in the folder. The health signal reads this; it writes nothing.
 */
export function heldSkeletonNames(
  manifest: NamesManifest,
  topLevelNames: readonly string[],
  current: number = CURRENT_TEMPLATE_VERSION,
): string[] {
  const held = decideSkeletonNames(manifest, topLevelNames, current)?.held ?? manifest.skeletonNames?.held ?? [];
  // A name the project's version already covers is sponge's whatever the record says (the version was raised by hand).
  return held.filter((name) => (templateVersionOfName(name) ?? 0) > manifest.templateVersion);
}

/** The record with the name released (its entry was moved away) or held again (the move was undone). */
export function releaseSkeletonName(record: SkeletonNamesRecord, name: string): SkeletonNamesRecord {
  return { ...record, held: record.held.filter((held) => held !== name) };
}
export function holdSkeletonName(record: SkeletonNamesRecord, name: string): SkeletonNamesRecord {
  return record.held.includes(name) ? record : { ...record, held: [...record.held, name] };
}

/** Most suffixes tried for a destination; the folder is surveyed, so a real one is never this crowded. */
const MAX_SUFFIX = 999;

/**
 * Where a held entry moves: a folder `X` to `X-1`, a file `X.md` into a new folder, `X-1/X.md` — a file may
 * not land directly under the project folder (spec WM-03). The first suffix that is free and not skeleton wins.
 */
export function heldEntryDestination(
  name: string,
  kind: "file" | "dir",
  taken: (key: string) => boolean,
): string | undefined {
  const dot = name.lastIndexOf(".");
  const stem = kind === "file" && dot > 0 ? name.slice(0, dot) : name;
  for (let suffix = 1; suffix <= MAX_SUFFIX; suffix += 1) {
    const folder = `${stem}-${suffix}`;
    if (taken(pathKey(folder)) || isReservedEntryName(folder)) continue;
    return kind === "file" ? `${folder}/${name}` : folder;
  }
  return undefined;
}

/**
 * The moves that release the held names, one per held entry found directly under the project folder, in the
 * order of `held`. Destinations come from `heldEntryDestination` and never collide with each other or with
 * anything surveyed.
 */
export function heldEntryMoves(held: readonly string[], survey: HomeSurvey, reason: string): StructureOpDraft[] {
  const taken = new Set(survey.entries.filter((entry) => !entry.path.includes("/")).map((entry) => pathKey(entry.path)));
  const moves: StructureOpDraft[] = [];
  for (const name of held) {
    const entry = survey.entries.find((candidate) => !candidate.path.includes("/") && pathKey(candidate.path) === pathKey(name));
    if (!entry) continue;
    const to = heldEntryDestination(entry.path, entry.kind, (key) => taken.has(key));
    if (to === undefined) continue;
    taken.add(pathKey(to.split("/")[0]!));
    moves.push({ kind: "move", from: entry.path, to, reason });
  }
  return moves;
}
