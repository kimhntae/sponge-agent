/**
 * platform/sandbox/normalize.ts
 *
 * Normalizes sandbox paths to their symlink-resolved real paths.
 *
 * **Why it is needed**: SBPL's `subpath` matches the **resolved target path**, not a literal
 * string. macOS's `os.tmpdir()` returns `/var/folders/…`, which is a symlink to
 * `/private/var/folders/…`. Without normalization, putting it into the profile means the allow
 * rules **match nothing at all**. The shell passes command output through temp files, so the
 * whole shell stops working at that moment.
 *
 * This is the other side of the same property that symlinks cannot bypass the boundary
 * (requirement §1.4-1).
 *
 * ## Other names macOS gives one file (T-2064)
 *
 * The judgment compares names, so every name that opens a file must become one name here — or be refused. Measured on
 * macOS 15.8 (2026-12-15); none of these is a symlink, so realpath leaves each as it is:
 * - `/System/Volumes/Data/Users/…` is `/Users/…`: the writable volume is joined into the system one by firmlinks.
 *   `ordinaryName` maps it, and `realpathOrSelf` applies that to every path it resolves. A kernel rule written with the
 *   `/System/Volumes/Data` name matches nothing, so the spec lists need the ordinary name as well.
 * - `/.vol/<device>/<inode>`, `/.nofollow/<path>` and `/.resolve/<n>/<path>` open the file too. Their ordinary name is
 *   unknown (or spelled in an undocumented grammar), so they are never resolved: `unnamedRoots` lists them, a link walk
 *   stops there, and the path tier refuses them (`unnamed-path`).
 *
 * Off macOS both lists are empty and nothing changes.
 *
 * Letter case is not settled here: a part that does not exist yet has no spelling on disk, and a deletion keeps its last
 * entry as written. The path tier compares those with the refused paths (`core/security/folded-path.ts`, T-2344);
 * `ignoresLetterCase` only tells it on which volumes. For the recorded approvals `everyLetterCaseOpens` does (T-2347).
 *
 * ## A link whose target does not exist yet (T-2066)
 *
 * Opening such a link for writing creates the target, so its path is the target's, not the link's own name:
 * `work/l -> ~/.ssh/new` judged as `work/l` would be a free write inside the project that plants a sealed file.
 * `realpathOrSelf` therefore follows a link wherever realpath gave up. Declaring, running, the bash gate, the recorded
 * grants and the spec lists all resolve through it, so the judged path and the written path stay one.
 */
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { hasParentEntry, isProcessRelativePath } from "../../core/security/proc-path.js";
import { isWithin } from "../../core/security/path-boundary.js";
import { assertAllAxesConsumed } from "../../core/security/sandbox-axes.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";
import { errorCode } from "../../contracts/errors.js";

/** Where macOS mounts the writable volume whose folders also appear under `/` (`/usr/share/firmlinks`). */
const MACOS_DATA_VOLUME = "/System/Volumes/Data";
const MACOS_UNNAMED_ROOTS: readonly string[] = ["/.vol", "/.nofollow", "/.resolve"];
const NO_ROOTS: readonly string[] = [];

/** Folders below which a path opens a file without telling its ordinary name; none off macOS. See the file header. */
export function unnamedRoots(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "darwin" ? MACOS_UNNAMED_ROOTS : NO_ROOTS;
}

/**
 * The name a file has from `/`, for a real path given under the macOS data volume; any other path is returned as is.
 *
 * The file system proves it, not a list of folders: some folder on the way must be the same entry (device and inode)
 * under both names, and the short name must be a real path itself — `/home` leads to the same folder only because it is
 * a symlink, so there the long name is the real one. Looking from the leaf up lets a file that cannot be read still be
 * named by a folder above it.
 */
export function ordinaryName(real: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "darwin" || !real.startsWith(`${MACOS_DATA_VOLUME}/`)) return real;
  for (let long = real; long !== MACOS_DATA_VOLUME; long = path.dirname(long)) {
    if (isSameEntry(long, long.slice(MACOS_DATA_VOLUME.length))) return real.slice(MACOS_DATA_VOLUME.length);
  }
  return real;
}

/** Whether `short` is a real path of its own and the same entry as `long`. Anything unreadable means no. */
function isSameEntry(long: string, short: string): boolean {
  try {
    if (realpathSync.native(short) !== short) return false;
    const [a, b] = [statSync(long, { bigint: true }), statSync(short, { bigint: true })];
    return a.dev === b.dev && a.ino === b.ino;
  } catch (error: unknown) {
    if (errorCode(error) !== undefined) return false;
    throw error;
  }
}

/** Which entry a path names, itself and not a link's target; `null` when there is none or it cannot be read. */
export type LookUpEntry = (target: string) => { readonly dev: bigint; readonly ino: bigint } | null;

function lookUpEntry(target: string): ReturnType<LookUpEntry> {
  try {
    const { dev, ino } = lstatSync(target, { bigint: true });
    return { dev, ino };
  } catch (error: unknown) {
    if (errorCode(error) !== undefined) return null;
    throw error;
  }
}

/**
 * Whether the volume holding a real path opens a name whatever its letter case (T-2344). Off macOS always no.
 *
 * The file system answers: the nearest existing entry is looked up again with its letters' case swapped. An entry
 * without letters says nothing, so the folder above it is asked. The volume's top folder has its name in the volume it
 * is mounted on, so it says nothing about this one: then the answer is yes, which only refuses more.
 */
export function ignoresLetterCase(
  target: string,
  platform: NodeJS.Platform = process.platform,
  lookUp: LookUpEntry = lookUpEntry,
): boolean {
  if (platform !== "darwin") return false;
  for (let entry = target, folder = path.dirname(entry); folder !== entry; entry = folder, folder = path.dirname(entry)) {
    const found = lookUp(entry);
    if (found === null) continue;
    if (lookUp(folder)?.dev !== found.dev) return true;
    const name = path.basename(entry);
    const swapped = swapLetterCase(name);
    if (swapped === name) continue;
    const other = lookUp(path.join(folder, swapped));
    return other !== null && other.dev === found.dev && other.ino === found.ino;
  }
  return true;
}

/**
 * Whether every spelling of a path that differs only in letter case opens that same path (T-2347). Off macOS always no.
 *
 * For approvals, where a wrong yes opens a file nobody approved: unlike `ignoresLetterCase`, anything the file system
 * does not confirm is a no. Every existing entry with letters must be the same entry under its swapped name. A name that
 * cannot be asked about — not there yet, or without ASCII letters — counts only on a volume another entry confirmed.
 */
export function everyLetterCaseOpens(
  target: string,
  platform: NodeJS.Platform = process.platform,
  lookUp: LookUpEntry = lookUpEntry,
): boolean {
  if (platform !== "darwin") return false;
  const confirmed = new Set<bigint>();
  const unasked = new Set<bigint>();
  for (let entry = target, folder = path.dirname(entry); folder !== entry; entry = folder, folder = path.dirname(entry)) {
    // An entry's name belongs to the volume of the folder that holds it, not to the one mounted on it.
    const volume = lookUp(folder)?.dev;
    if (volume === undefined) continue;
    const found = lookUp(entry);
    const name = path.basename(entry);
    const swapped = swapLetterCase(name);
    if (found === null || swapped === name) {
      unasked.add(volume);
      continue;
    }
    const other = lookUp(path.join(folder, swapped));
    if (other === null || other.dev !== found.dev || other.ino !== found.ino) return false;
    confirmed.add(volume);
  }
  return [...unasked].every((volume) => confirmed.has(volume));
}

/** ASCII letters only: every volume that ignores letter case ignores theirs, and their count never changes. */
function swapLetterCase(name: string): string {
  return name.replace(/[a-z]/gi, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
}

/**
 * Converts a path to its real path, under its ordinary name (`ordinaryName`).
 *
 * **Ancestors can exist even when the leaf does not.** Writing a file that does not yet exist
 * (`write_file`) is the normal case, but `realpathSync` succeeds only when the entire path exists.
 * If normalization were abandoned because one leaf is missing, then whenever the **parent directory
 * goes through a symlink**, such as macOS's `/var`→`/private/var`, the declared path of a new file
 * would differ as a string from the `SandboxSpec.writePaths` that were already normalized with
 * realpath. The pure string comparison (`isWithin`) in `core/security/path-boundary.ts` would then
 * fail to match it, and a legitimate write would be rejected (measured 2026-08-22, discovered as a
 * write/edit path declaration failure in `fs-tools.test.ts`).
 *
 * So the function realpaths **only up to the nearest existing ancestor** and re-joins the
 * non-existent segments after it with their original names. The original intent for fully
 * nonexistent paths (e.g. an uncreated `~/.aws`) is kept: they are not dropped from the list, and
 * the existing ancestor only yields a more accurate value. If they are created later, the joined
 * result is the valid real path.
 *
 * A missing segment may itself be a link, to something that does not exist: it is replaced by its target, again and
 * again, up to `MAX_LINK_HOPS` links. A chain that does not end within that (a loop) keeps the link's own name, under
 * its resolved folder. That name cannot be opened: every link counted here is one the kernel counts too, and its limit
 * is not higher, so it answers `ELOOP`. A name from the middle of the chain is never returned — with fewer links left
 * it could open.
 *
 * A `..` in the missing part is folded by the join onto the resolved parent, so what follows it may be an
 * existing path again that was never resolved (`/nonexist/../etc/hosts` would stay `/etc/hosts`, not macOS's
 * `/private/etc/hosts`, and miss the realpath'd lists). So when the parent held a `..`, the joined path — which
 * no longer does — is resolved once more (T-707). The kernel would fail such a lookup, but the same command can
 * create the missing folder first.
 */
export function realpathOrSelf(target: string): string {
  return resolveMissing(target, { linksLeft: MAX_LINK_HOPS }) ?? resolveMissing(target, null) ?? target;
}

/**
 * The work of `realpathOrSelf`. `budget` is shared by the whole walk; `null` means links are not followed at all.
 * Returns `null` when the budget runs out.
 */
function resolveMissing(target: string, budget: { linksLeft: number } | null): string | null {
  try {
    return ordinaryName(realpathSync.native(target));
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return target; // filesystem root — cannot go any higher
    const folder = resolveMissing(parent, budget);
    if (folder === null) return null;
    const joined = path.join(folder, path.basename(target));
    if (hasParentEntry(parent)) return resolveMissing(joined, budget);
    const next = budget === null ? null : readLinkOrNull(joined);
    if (budget === null || next === null) return joined;
    if (budget.linksLeft <= 0) return null;
    budget.linksLeft--;
    return resolveMissing(linkTarget(joined, next), budget);
  }
}

/** A link's target as an absolute path, not normalized: a `..` in it means the parent of what precedes it resolves to. */
function linkTarget(link: string, next: string): string {
  if (path.isAbsolute(next)) return next;
  const folder = path.dirname(link);
  return `${folder === "/" ? "" : folder}/${next}`;
}

/**
 * Upper bound on links followed by one `processRelativeHop` or `realpathOrSelf` call, shared by every level of the walk
 * (parents included), like the kernel's per-lookup limit (Linux 40, macOS 32). Any chain the kernel would follow when the
 * path is opened is followed here too; a longer one fails to open with `ELOOP` anyway.
 */
export const MAX_LINK_HOPS = 40;

/** Reads a link's target as written, or `null` when the entry is not a link. Injected so tests can model Linux. */
export type ReadLink = (target: string) => string | null;

/**
 * The first point on a path's link chain that names the looking process (`isProcessRelativePath`), or `null`.
 *
 * `realpathOrSelf` cannot tell this: it resolves as the Gateway, so `/tmp/x -> /dev/stderr` becomes whatever file or
 * pipe the Gateway's own stderr is, and opening the link writes there (T-319). A file tool judges the returned hop
 * instead of the realpath, so the path tier seals it.
 *
 * The path is walked from the root one entry at a time, the way the kernel looks it up, and **every** parent goes
 * through the same rule (T-343): resolving a parent with the Gateway's realpath would turn a link anywhere above
 * the leaf, such as `/tmp/p -> /proc/self` under `/tmp/p/fd/2`, into the Gateway's own `/proc/<pid>/fd`. Once an
 * entry is process-relative the rest is joined onto it and nothing below it is read.
 *
 * A path under an `unnamedRoots` folder stops the walk the same way (T-2064): its ordinary name is unknown, so the
 * path tier must see that root and refuse it, whatever the rest of the path would resolve to.
 */
export function processRelativeHop(
  lexical: string,
  readLink: ReadLink = readLinkOrNull,
  unnamed: readonly string[] = unnamedRoots(),
): string | null {
  const stops: StopsAt = (entry) => isProcessRelativePath(entry) || unnamed.some((root) => isWithin(entry, root));
  const walked = walkShellPath(lexical, readLink, { linksLeft: MAX_LINK_HOPS }, stops);
  return walked !== "loop" && walked.stopped ? walked.path : null;
}

/** Whether the walk must stop at an entry: past it, what this process resolves is not what the judgment needs. */
type StopsAt = (entry: string) => boolean;

interface Walked {
  readonly path: string;
  readonly stopped: boolean;
}

/**
 * Walks `target` entry by entry: the parent first, then the entry joined onto the walked parent, then — when that
 * entry is a link — its target. A link target is appended to the link's folder as written, not normalized, so a
 * `..` inside it means the parent of what the entries before it resolved to (kernel meaning). `"loop"` when the
 * shared link budget runs out.
 */
function walkShellPath(
  target: string,
  readLink: ReadLink,
  budget: { linksLeft: number },
  stops: StopsAt,
): Walked | "loop" {
  const parent = path.dirname(target);
  if (parent === target) return { path: target, stopped: stops(target) };
  const walkedParent = walkShellPath(parent, readLink, budget, stops);
  if (walkedParent === "loop") return "loop";
  const entry = path.join(walkedParent.path, path.basename(target));
  if (stops(entry)) return { path: entry, stopped: true };
  // A `..` can climb out of a process-relative parent (`/proc/self/../..`); what it reaches is an ordinary entry.
  // A spent budget refuses the next entry without reading it: the answer is `null` and the caller falls back to
  // realpath, which is right for an ordinary entry, and a link there would fail to open with `ELOOP` anyway.
  if (budget.linksLeft <= 0) return "loop";
  const next = readLink(entry);
  if (next === null) return { path: entry, stopped: false };
  budget.linksLeft--;
  return walkShellPath(linkTarget(entry, next), readLink, budget, stops);
}

/** The link's target as written, or `null` when the entry is not a link or cannot be read (missing, no access). */
function readLinkOrNull(target: string): string | null {
  try {
    return readlinkSync(target);
  } catch (error: unknown) {
    // Any fs error code (EINVAL: not a link, ENOENT, EACCES, ENOTDIR): there is no further hop to follow, which is
    // the answer, not a failure. Judged by `code`, not `instanceof Error`: fs errors can come from another realm
    // (vitest's module runner), where `instanceof` is false and the error would escape.
    if (errorCode(error) !== undefined) return null;
    throw error;
  }
}

/** Whether anything exists at the path (a symlink counts as its target). Any failure to stat it means no. */
export function pathExists(target: string): boolean {
  try {
    statSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Whether the path is an existing directory (a symlink to one counts). Any failure to stat it means no. */
export function isExistingDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Whether the path is a regular file its owner, group or others may execute (a link to one counts). */
export function isExecutableFile(target: string): boolean {
  try {
    const stat = statSync(target);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * The first point on a path's link chain, the path itself included, that `accepts` takes; `undefined` when the chain
 * ends, loops or passes `MAX_LINK_HOPS` without one. Folders on the way are resolved, the last entry keeps its name —
 * so the caller sees under which name a chain enters a folder, which the realpath no longer tells.
 */
export function firstLinkHop(target: string, accepts: (hop: string) => boolean): string | undefined {
  let hop = realpathParentOrSelf(target);
  for (let followed = 0; followed <= MAX_LINK_HOPS; followed++) {
    if (accepts(hop)) return hop;
    const next = readLinkOrNull(hop);
    if (next === null) return undefined;
    hop = realpathParentOrSelf(linkTarget(hop, next));
  }
  return undefined;
}

/**
 * Converts only the **parent** to its real path; the last entry keeps its own name.
 *
 * Deleting or moving a path acts on the **entry itself**, not on what it points to: `rm` and
 * `unlink` remove the link, never the target. If the last entry were resolved too, naming a link
 * placed outside the boundary that points inside would be judged on the inner path while the
 * outside entry is what actually disappears — a boundary escape. The parent still has to be
 * resolved (macOS `/tmp` → `/private/tmp`, `/var` → `/private/var`) or the string comparison
 * against the realpath'd `SandboxSpec` lists never matches.
 *
 * Two callers share this one definition: the delete-file declaration (`fs/shared.ts`) and the bash
 * gate, which cannot tell a removal from a write and so judges every literal in this shape.
 */
export function realpathParentOrSelf(target: string): string {
  const parent = path.dirname(target);
  if (parent === target) return target; // filesystem root
  return path.join(realpathOrSelf(parent), path.basename(target));
}

/**
 * The shape of a path **as a shell command sees it**, for judging it, recording its grant and reading that
 * grant back (all three must agree, or an approved access is asked again — spec PM-07).
 *
 * For an ordinary path this is `realpathOrSelf` (`"full"`) or `realpathParentOrSelf` (`"parent"`) unchanged. A
 * path that names the looking process (`isProcessRelativePath`: `/proc`, `/dev/fd`, the standard streams) is
 * only normalized, never resolved: resolving it here would follow `/proc/self` or the stream to the Gateway's own
 * entry or file descriptor, while the sandboxed shell has its own procfs and its own streams (T-316, T-318).
 *
 * The same holds when a link chain reaches such a path (T-338), at any depth (T-343): `/tmp/x -> /dev/stderr` is the
 * shell's stderr, not the Gateway's log file that realpath would return, and `/tmp/p/fd/2` under
 * `/tmp/p -> /proc/self` is the shell's own fd. So the path is walked link by link (`processRelativeHop`) and stops
 * at the first process-relative hop — for `"full"` on the whole path, for `"parent"` on the parent only (the last
 * entry keeps its name, as in `realpathParentOrSelf`). The caller judges that hop with the same predicates as a
 * literal. File tools keep `realpathOrSelf` on purpose — for them `/proc/self` really is the Gateway, which the
 * path tier seals for them outright (T-319).
 *
 * Only a path without a `..` entry is taken as process-relative as written. With one, the text fold could pass a
 * link (`/tmp/l/../../dev/stderr` with `l` a link opens an ordinary file wherever `l` points), so it is walked like
 * any other path and the walk stops at a process-relative hop if it really reaches one (T-727).
 */
export function resolveShellPath(target: string, shape: "full" | "parent"): string {
  if (!hasParentEntry(target) && isProcessRelativePath(target)) return path.posix.normalize(target);
  const parent = path.dirname(target);
  if (parent === target) return target; // filesystem root
  if (shape === "parent") {
    const parentHop = processRelativeHop(parent);
    return parentHop === null ? realpathParentOrSelf(target) : path.posix.join(parentHop, path.basename(target));
  }
  const hop = processRelativeHop(target);
  return hop === null ? realpathOrSelf(target) : path.posix.normalize(hop);
}

/**
 * Normalizes every path in the spec. Idempotent.
 *
 * ⚠️ This function **builds a new object**. If an axis is not mapped here, that axis disappears
 * with no type error and no runtime error. `assertAllAxesConsumed` turns that omission into a
 * compile error.
 */
export function normalizeSandboxSpec(spec: SandboxSpec): SandboxSpec {
  const {
    writePaths: _w,
    denyWritePaths: _dw,
    denyReadPaths: _dr,
    allowReadPaths: _ar,
    denyOutboundPorts: _dp, // An IP:port, not a path — not subject to realpath normalization
    denyOutboundNetwork: _dn, // A flag, not a path — passed through
    denyUnlinkPaths: _du, // Paths — normalized below
    denyUnlinkRoots: _dur, // Paths — normalized below
    broadWrite: _bw, // denyWrite is paths (normalized below); denyWriteSegments is not
    narrowRead: _nr, // Paths — normalized below
    ...rest
  } = spec;
  assertAllAxesConsumed(rest);

  return {
    writePaths: dedupe(spec.writePaths.map(realpathOrSelf)),
    denyWritePaths: dedupe(spec.denyWritePaths.map(realpathOrSelf)),
    denyReadPaths: dedupe(spec.denyReadPaths.map(realpathOrSelf)),
    allowReadPaths: dedupe(spec.allowReadPaths.map(realpathOrSelf)),
    denyOutboundPorts: spec.denyOutboundPorts,
    denyOutboundNetwork: spec.denyOutboundNetwork,
    denyUnlinkPaths: dedupe(spec.denyUnlinkPaths.map(realpathOrSelf)),
    denyUnlinkRoots: dedupe(spec.denyUnlinkRoots.map(realpathOrSelf)),
    broadWrite:
      spec.broadWrite === null
        ? null
        : {
            denyWrite: dedupe(spec.broadWrite.denyWrite.map(realpathOrSelf)),
            denyWriteSegments: spec.broadWrite.denyWriteSegments,
          },
    narrowRead:
      spec.narrowRead === null
        ? null
        : {
            denyRoots: dedupe(spec.narrowRead.denyRoots.map(realpathOrSelf)),
            allowRoots: dedupe(spec.narrowRead.allowRoots.map(realpathOrSelf)),
          },
  };
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}
