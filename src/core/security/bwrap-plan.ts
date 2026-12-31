/**
 * core/security/bwrap-plan.ts
 *
 * `SandboxSpec` → Linux bubblewrap launch plan. Pure function: the IO facts it needs (does a path exist and as
 * what, what is inside a folder) are injected, and it returns what to mount, what to create before the shell
 * starts, what to watch, and how to wire the network. `platform/sandbox/spawn-sandboxed.ts` carries it out.
 *
 * ## Mount model — the same answers as `path-boundary.ts` and the Seatbelt profile
 *
 * The base is the host root read-only (`--ro-bind / /`). Every path named by the spec gets the state the spec
 * gives it, and a deeper mount covers a shallower one — that is how "the narrower rule wins" is expressed with
 * mounts. The state of a path:
 *
 * | State | When | Folder | File |
 * |---|---|---|---|
 * | hidden | read-denied (`isReadDenied`: deepest rule wins, a tie denies) | empty `0111` tmpfs, later read-only (traverse only: listing fails, re-allowed paths below stay reachable) | not there at all (see "file rules") |
 * | writable | inside a write root and inside no write carve-out | `--bind` | `--bind` |
 * | read-only | anything else | `--ro-bind` | `--ro-bind` |
 *
 * **A write carve-out wins at any depth**, as in the Seatbelt profile (its deny comes after every allow): a
 * write root inside a carve-out is simply not writable, because `writeAllowed` checks carve-outs first.
 * A mount is emitted only where a path's state differs from its parent's, so the mount list stays short.
 *
 * Stricter than Seatbelt, on purpose and only toward refusal: mounts cannot express "write-only", so a path
 * that is both read-denied and inside a write root is hidden — unreadable and unwritable.
 *
 * ## File rules rebuild their folder (design D12)
 *
 * A mount on a single file does not survive the host replacing that file: renaming over it or unlinking it
 * (sponge's own atomic writes, an editor, git, Claude Code rewriting `~/.claude.json`) detaches the mount in
 * every other namespace, and the live shell then reads or writes the new file freely (measured 2026-10-24).
 * So a file is never mounted on its own. A folder that holds a file rule is covered with a read-only tmpfs,
 * and each entry it had is put back one by one in its own state: folders and files bound, symbolic links
 * recreated as links, read-denied files left out entirely. Whatever the host later replaces in that folder,
 * the detached spot becomes "gone", never "open". The folder's listing is in `rebuilt`: when an entry appears,
 * disappears or is replaced, the caller restarts the shell before its next command.
 *
 * The price: nothing new can be created directly in a rebuilt folder — no new file or folder there, no
 * temp-file-then-rename save of a file there, no rename of its entries. That hits the top of the project
 * folder for sessions that are not the live owner (their personal and instruction files are file rules)
 * and the top of the home folder (`~/.netrc`, `~/.claude.json`), which needs approval to write anyway. The project
 * `skills/` folder was rebuilt in every session too while the skill approval record lived there (T-1187); it is in
 * the state folder since T-1559, so the owner's shell creates, renames and removes skills there freely.
 *
 * ## Paths that do not exist (design D4)
 *
 * A bind needs an existing source; SBPL rules match missing paths, mounts cannot. So for a missing path:
 * - A personal-layer entry or the project skills folder, directly under a write root, that must be protected
 *   (read-denied or carved out): created empty before the shell starts, then handled like any other. These are
 *   sponge's own managed entries; an empty one carries no memory and no instruction. The code cache folders of the
 *   temporary zone (`temp-code-caches.ts`, T-2345) are created the same way: an empty one is what their tools make
 *   themselves, and refusing the plan would stop every shell on a machine that has none yet.
 * - A write root inside a sealed (read-denied) area: created as a folder. That is the project's own shared
 *   folder, which the agent may create anyway (the resolver never puts grants inside a seal).
 * - Any other carve-out the shell could create (its nearest existing ancestor is writable in the sandbox) —
 *   e.g. a deleted `PROJECT.md`: the plan is refused (`missing-protected-path`). Creating an empty instruction
 *   file would change what the session is told.
 * - Anything else (a credential folder that does not exist yet under the read-only root, a re-allow or a
 *   grant whose target is missing): no mount, no creation, and the path goes on `watchMissing`. The shell
 *   cannot create it itself; if something else does, the caller restarts the shell so the new path gets its
 *   mount.
 *
 * ## Closed folders the host removes (T-2345)
 *
 * When the host removes or replaces a mounted folder, the mount goes with it, and in a folder the shell can write the
 * name is free again. Temp cleaners and users do that in `/tmp`. The closed folders placed directly in a writable one are
 * therefore in `guarded`: the caller compares them with what it mounted and restarts the shell before its next command.
 *
 * ## Network (design D5)
 *
 * Every shell gets its own network namespace (`--unshare-all`):
 * - `denyOutboundNetwork` → no connectivity, plus the seccomp filter refusing unix sockets
 *   (`seccomp-unix.ts`). An unsupported architecture refuses the plan instead of dropping the filter.
 * - otherwise, with a gateway port to keep away → slirp4netns with host loopback hidden: the outside is
 *   reachable, the host's 127.0.0.1 (and so the gateway) is not.
 * - otherwise (no gateway, tests) → the host network is shared.
 *
 * The unix-socket filter also goes with `narrowRead`, network or not (T-1178). A narrowed shell (a scheduled run)
 * that reaches the network must still not reach a local daemon through a path socket — an ssh agent signs with
 * the user's keys, the docker socket is root (spec PM-25: no secret store); measured by DK-28. Its DNS needs no unix
 * socket: glibc falls back to the resolver over UDP when nscd or nss-resolve cannot be reached.
 *
 * Seatbelt goes further: it refuses unix sockets in every shell, the live owner's included, and reopens only the DNS
 * resolver's where the shell has the network (`sandbox-profile.ts`, T-2360). Here a live owner's shell gets no filter,
 * with or without slirp4netns.
 *
 * Capabilities are always dropped (`--cap-drop ALL`): a shell started by a root gateway would otherwise keep
 * CAP_DAC_OVERRIDE and list straight through the `0111` tmpfs (measured 2026-10-24).
 *
 * `broadWrite` (bypass) is refused: its location-free persistence patterns and "no unlink of the root's
 * direct children" rule have no mount equivalent (design D7). The caller must refuse the command, never run
 * it unwrapped.
 */
import path from "node:path";
import { isProcPath } from "./proc-path.js";
import { assertAllAxesConsumed } from "./sandbox-axes.js";
import { kernelReadRules } from "./narrow-read.js";
import { KERNEL_CAPABILITIES } from "./kernel-capabilities.js";
import { isReadDenied, isWithin, pathDepth } from "./path-boundary.js";
import { foldersToPin } from "./holder-pins.js";
import { buildUnixSocketDenyFilter } from "./seccomp-unix.js";
import { isTempCodeCacheName } from "./temp-code-caches.js";
import { PERSONAL_LAYER_ENTRIES } from "../projects/personal-layer.js";
import { PROJECT_SKILLS_DIR } from "../projects/instruction-layer.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";

export type PathKind = "file" | "dir" | "missing";

/** One entry of a folder, as `lstat` sees it (a link is not followed). */
export type DirEntry =
  | { readonly name: string; readonly kind: "file" | "dir" | "other" }
  | { readonly name: string; readonly kind: "symlink"; readonly target: string };

export type BwrapEnv = {
  /** `process.arch` spelling — picks the seccomp syscall numbers. */
  readonly arch: string;
  /** Whether a host path exists, and as what (a symlink counts as its target). */
  readonly pathKind: (target: string) => PathKind;
  /** The entries of an existing host folder. */
  readonly listDir: (dir: string) => readonly DirEntry[];
  /**
   * The spawner's private folder, as a real path. The shell never sees it: below a sealed folder it is not there at all,
   * and anywhere else it is covered at the end of the mount list.
   */
  readonly auxDir: string;
};

export type BwrapNetwork = "host" | "none" | "slirp4netns";

export type BwrapCreate = { readonly path: string; readonly kind: "file" | "dir" };

export type BwrapPlan = {
  /** bubblewrap options, without the binary, the fd options the spawner adds, `--` or the command. */
  readonly args: readonly string[];
  /** Entries to create (empty) before the shell starts, parents first. */
  readonly create: readonly BwrapCreate[];
  /** Missing paths whose appearance changes the mounts — the shell must restart when one appears. */
  readonly watchMissing: readonly string[];
  /** Folders rebuilt entry by entry (D12) — the shell must restart when their entries change on the host. */
  readonly rebuilt: readonly string[];
  /**
   * Entries of rebuilt folders that were deliberately left out (read-denied files). Their replacement on the host
   * changes nothing the shell can see, so it is not a reason to restart — `~/.claude.json` is rewritten often.
   */
  readonly unbound: readonly string[];
  /** Mounted folders closed to writes whose parent the shell can write — restart when one is removed or replaced. */
  readonly guarded: readonly string[];
  readonly network: BwrapNetwork;
  /** Raw seccomp program to pass with `--seccomp <fd>`, or null for none. */
  readonly seccomp: Buffer | null;
};

export type BwrapUnsupported =
  | { readonly reason: "bypass" }
  | { readonly reason: "missing-protected-path"; readonly path: string }
  | { readonly reason: "unsupported-arch"; readonly arch: string }
  | { readonly reason: "too-many-entries"; readonly path: string; readonly entries: number };

export type BwrapPlanResult =
  | { readonly ok: true; readonly plan: BwrapPlan }
  | { readonly ok: false; readonly error: BwrapUnsupported };

type State = "hidden" | "writable" | "read-only";

/**
 * bubblewrap refuses more than 9000 arguments in total (`MAX_ARGS`, measured 2026-10-24). The spawner adds its fd
 * options, `--chdir`, `--` and the command, so the plan stays well below. Every rebuilt entry costs three
 * arguments, so a folder with a few thousand top-level entries cannot be rebuilt — the plan is refused with
 * that folder named, instead of bwrap dying before the shell starts.
 */
export const BWRAP_PLAN_MAX_ARGS = 8500;

/**
 * The sandbox's `/dev`: an empty tmpfs with only the devices a shell needs bound in, a private `/dev/shm`, and the
 * fd links. Not `--dev`: that mounts a devpts, which makes an unprivileged bwrap nest a second user namespace — and
 * then the network namespace belongs to an outer user namespace no process lives in, so slirp4netns cannot enter it
 * (measured 2026-10-24 as uid 65534: `setns(CLONE_NEWNET): Operation not permitted`). Commands run without a
 * terminal, so no pts is needed. Shared with the detection probe, so the probe tests what shells get.
 */
export const BWRAP_DEV_ARGS: readonly string[] = [
  "--tmpfs",
  "/dev",
  ...["null", "zero", "full", "random", "urandom", "tty"].flatMap((d) => ["--dev-bind", `/dev/${d}`, `/dev/${d}`]),
  "--tmpfs",
  "/dev/shm",
  "--symlink",
  "/proc/self/fd",
  "/dev/fd",
  "--symlink",
  "/proc/self/fd/0",
  "/dev/stdin",
  "--symlink",
  "/proc/self/fd/1",
  "/dev/stdout",
  "--symlink",
  "/proc/self/fd/2",
  "/dev/stderr",
];

/** Entries sponge may create empty before the shell starts, by name, when they sit directly under a write root. */
const PLACEHOLDERS: ReadonlyMap<string, "file" | "dir"> = new Map<string, "file" | "dir">([
  ...PERSONAL_LAYER_ENTRIES.map((entry) => [entry.name, entry.kind] as const),
  [PROJECT_SKILLS_DIR, "dir"],
]);
const placeholderKind = (name: string): "file" | "dir" | undefined =>
  PLACEHOLDERS.get(name) ?? (isTempCodeCacheName(name) ? "dir" : undefined);

type Op = { readonly depth: number; readonly order: number; readonly args: readonly string[] };

export function buildBwrapPlan(spec: SandboxSpec, env: BwrapEnv): BwrapPlanResult {
  const {
    writePaths,
    denyWritePaths,
    denyReadPaths: _dr,
    allowReadPaths: _ar,
    // Narrowed reads join the read rules by depth (`kernelReadRules`): the narrowed roots are hidden like a seal,
    // the holes are reopened below them. The resolver keeps holes out of seals, so depth alone still lets every
    // seal win. A file hole (`.gitconfig`) inside the hidden home is bound on its own — a hidden folder is never
    // rebuilt. Measured (run T-1166, Linux): when the host replaces that file by rename or deletes it, the running
    // shell keeps seeing the old inode — stale content until the next shell, never an empty spot or a failure — and
    // an in-place edit shows at once. In no case does the rest of the hidden home show through.
    narrowRead: _nr,
    denyOutboundPorts,
    denyOutboundNetwork,
    // Measured (T-879): a zone that is its own bind mount refuses `rmdir`/`rename` (EROFS under a read-only
    // parent, EBUSY under a bind parent). A zone nested inside another write root is NOT its own mount — the
    // parent-state shortcut below would skip it and `mv`/`rmdir` would succeed — so these folders always get
    // their own mount.
    denyUnlinkPaths,
    // Critical paths (T-1753): a writable folder that is a root or a root's direct child gets the same pin as a
    // `denyUnlinkPaths` folder — a mount of its own, so it cannot be removed or renamed. An approved folder such as
    // `~/Documents` is usually its own mount already (its parent, the home, is read-only), but that is the
    // parent-state shortcut below, which a nested write root loses; the pin makes it this axis's guarantee. When a
    // root itself is writable (the home as a write root — possible only with the data folder outside the home),
    // its existing child folders are pinned. Files are not (`unlinkDenyOnFiles`): a writable critical file is a
    // write root under a read-only root and so its own mount already, except directly under a writable root,
    // where it stays removable — as does a child folder made after the shell started (`mountsOnlyExisting`).
    denyUnlinkRoots,
    broadWrite,
    ...rest
  } = spec;
  assertAllAxesConsumed(rest);
  const { denyReadPaths, allowReadPaths } = kernelReadRules(spec);

  if (broadWrite !== null) return { ok: false, error: { reason: "bypass" } };

  let seccomp: Buffer | null = null;
  if (denyOutboundNetwork || spec.narrowRead !== null) {
    seccomp = buildUnixSocketDenyFilter(env.arch);
    if (seccomp === null) return { ok: false, error: { reason: "unsupported-arch", arch: env.arch } };
  }
  const network: BwrapNetwork = denyOutboundNetwork ? "none" : denyOutboundPorts.length === 0 ? "host" : "slirp4netns";

  const writeAllowed = (target: string): boolean =>
    !denyWritePaths.some((carved) => isWithin(target, carved)) &&
    writePaths.some((root) => isWithin(target, root));
  const stateOf = (target: string): State => {
    if (isReadDenied(target, { denyReadPaths, allowReadPaths })) return "hidden";
    return writeAllowed(target) ? "writable" : "read-only";
  };
  const parentOf = (target: string): string => path.dirname(target);

  const create: BwrapCreate[] = [];
  const created = new Map<string, "file" | "dir">();
  const watchMissing: string[] = [];

  // `/proc` is mounted fresh for the shell's own pid namespace (`--proc /proc` below), so a host `/proc` path
  // cannot be placed on it: binding a recorded `/proc/<pid>` grant made bubblewrap fail with `Can't mkdir` and
  // stopped every command of the session (T-316). Such rules are left out — nothing under `/proc` is mounted.
  const isCriticalEntry = (target: string): boolean =>
    denyUnlinkRoots.some((root) => target === root || parentOf(target) === root);
  const criticalChildren = denyUnlinkRoots
    .filter((root) => root !== "/" && stateOf(root) === "writable" && env.pathKind(root) === "dir")
    .flatMap((root) => env.listDir(root).filter((entry) => entry.kind === "dir").map((entry) => path.join(root, entry.name)));
  // Folders between a write root and a write carve-out (T-2065): a mount on the carve-out alone does not stop a rename
  // of the folder above it — the kernel refuses only a folder that is itself a mount point — so each gets its own.
  const holders = new Set(foldersToPin(spec));
  const rulePaths = [
    ...new Set([
      ...writePaths,
      ...denyWritePaths,
      ...denyReadPaths,
      ...allowReadPaths,
      ...denyUnlinkPaths,
      ...criticalChildren,
      ...holders,
    ]),
  ]
    .filter((p) => p !== "/" && !isProcPath(p))
    .sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : a > b ? 1 : 0));

  const kindOf = (target: string): PathKind => created.get(target) ?? env.pathKind(target);
  /** A folder this plan creates is empty on the host until the spawner makes it — it cannot be listed yet. */
  const listedEntries = (dir: string): readonly DirEntry[] => (created.has(dir) ? [] : env.listDir(dir));
  /** Whether the shell could create `target` itself: its nearest existing ancestor is writable in the sandbox. */
  const shellCanCreate = (target: string): boolean => {
    let ancestor = parentOf(target);
    while (kindOf(ancestor) === "missing" && parentOf(ancestor) !== ancestor) ancestor = parentOf(ancestor);
    return stateOf(ancestor) === "writable";
  };

  // Pass 1 — the rule paths that need a mount, with missing ones created, refused or watched (D4).
  const mounted: Array<{ target: string; kind: "file" | "dir"; state: State }> = [];
  for (const target of rulePaths) {
    const desired = stateOf(target);
    if (desired === stateOf(parentOf(target))) {
      // Same state as the parent: no mount needed, except a folder that must refuse removal and rename, which
      // only a mount of its own does. A missing one has nothing to remove. A file cannot be pinned here
      // (`unlinkDenyOnFiles`): skipping it would leave it removable while the spec says otherwise, so the plan
      // is not built at all — the spawner reports a failed start instead of a shell without the pin.
      const zonePin = denyUnlinkPaths.includes(target);
      const criticalPin = desired === "writable" && isCriticalEntry(target);
      if (!zonePin && !criticalPin && !holders.has(target)) continue;
      const pinned = kindOf(target);
      // A critical file is left as it is (see `denyUnlinkRoots` above), and a file holds nothing; only a
      // `denyUnlinkPaths` file refuses the plan.
      if (pinned === "file" && !zonePin) continue;
      if (pinned === "file" && !KERNEL_CAPABILITIES["linux-bwrap"].unlinkDenyOnFiles) {
        throw new Error(`bwrap-plan: cannot pin a file against removal (${target}) — only folders can be pinned`);
      }
      if (pinned !== "dir") continue;
    }

    let kind = kindOf(target);
    if (kind === "missing") {
      const placeholder = placeholderKind(path.basename(target));
      const directlyUnderWriteRoot = writePaths.includes(parentOf(target));
      const isProtected = desired !== "writable";
      const insideSeal = denyReadPaths.some((sealed) => sealed !== target && isWithin(target, sealed));
      if (isProtected && placeholder !== undefined && directlyUnderWriteRoot) {
        kind = placeholder;
      } else if (desired === "writable" && writePaths.includes(target) && insideSeal) {
        kind = "dir";
      } else if (denyWritePaths.includes(target) && shellCanCreate(target)) {
        return { ok: false, error: { reason: "missing-protected-path", path: target } };
      } else {
        watchMissing.push(target);
        continue;
      }
      created.set(target, kind);
      create.push({ path: target, kind });
    }
    mounted.push({ target, kind, state: desired });
  }

  const guarded = mounted
    .filter((m) => m.kind === "dir" && m.state !== "writable" && stateOf(parentOf(m.target)) === "writable")
    .map((m) => m.target);

  // Pass 2 — folders holding a file rule are rebuilt (D12). A hidden folder is already an empty read-only
  // tmpfs, so a file rule inside it needs nothing more.
  const rebuilt = [
    ...new Set(
      mounted.filter((m) => m.kind === "file").map((m) => m.target)
        .map((target) => parentOf(target))
        .filter((dir) => dir !== "/" && stateOf(dir) !== "hidden"),
    ),
  ].sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : a > b ? 1 : 0));
  const rebuiltSet = new Set(rebuilt);
  const ruleSet = new Set(mounted.map((m) => m.target));

  const ops: Op[] = [];
  let order = 0;
  const push = (target: string, args: readonly string[]): void => {
    ops.push({ depth: pathDepth(target), order: order++, args });
  };
  const hiddenDirs: string[] = [];
  const unbound: string[] = [];
  const mountAs = (target: string, kind: "file" | "dir" | "other", state: State): void => {
    switch (state) {
      case "hidden":
        if (kind === "dir") {
          push(target, ["--perms", "0111", "--tmpfs", target]);
          hiddenDirs.push(target);
        }
        // A hidden file is simply not there: it is never mounted on its own (D12), and the folder it sits in
        // is either rebuilt without it or is itself hidden.
        if (kind !== "dir") unbound.push(target);
        break;
      case "writable":
        push(target, ["--bind", target, target]);
        break;
      case "read-only":
        push(target, ["--ro-bind", target, target]);
        break;
      default: {
        const unreachable: never = state;
        throw new Error(`bwrap-plan: unknown state ${String(unreachable)}`);
      }
    }
  };

  for (const dir of rebuilt) {
    push(dir, ["--perms", "0755", "--tmpfs", dir]);
    for (const entry of listedEntries(dir)) {
      const child = path.join(dir, entry.name);
      if (ruleSet.has(child)) continue; // placed by its own rule below
      if (entry.kind === "symlink") {
        push(child, ["--symlink", entry.target, child]);
        continue;
      }
      mountAs(child, entry.kind, stateOf(child));
    }
    // Placeholders created before the shell starts are not in the listing yet; they are rule paths anyway.
  }

  for (const m of mounted) {
    if (rebuiltSet.has(m.target)) continue; // the tmpfs above stands for it; its entries carry its state
    mountAs(m.target, m.kind, m.state);
  }

  // A rule path whose state equals its parent's was skipped in pass 1, but a rebuilt parent no longer shows
  // anything by itself — such a child must be put back too.
  for (const target of rulePaths) {
    if (ruleSet.has(target) || !rebuiltSet.has(parentOf(target))) continue;
    const kind = kindOf(target);
    if (kind === "missing") continue;
    mountAs(target, kind, stateOf(target));
  }

  // Folders between a hidden folder and a path re-opened deeper inside it (the data folder → `projects/` → the
  // current project): bubblewrap would create them as listable `0755` mount points. They are made traverse-only
  // instead, so listing `projects/` fails like the sealed folder above it.
  const targets = new Set(ops.map((op) => op.args[op.args.length - 1]));
  for (const op of [...ops]) {
    const target = op.args[op.args.length - 1] as string;
    const sealed = hiddenDirs.filter((dir) => dir !== target && isWithin(target, dir)).sort((a, b) => pathDepth(b) - pathDepth(a))[0];
    if (sealed === undefined) continue;
    for (let dir = parentOf(target); dir !== sealed && isWithin(dir, sealed); dir = parentOf(dir)) {
      if (targets.has(dir)) continue;
      targets.add(dir);
      push(dir, ["--perms", "0111", "--dir", dir]);
    }
  }

  ops.sort((a, b) => a.depth - b.depth || a.order - b.order);

  // The sealed folder is an empty tmpfs, so the spawner's folder is gone with it. A mount of its own would only make
  // bubblewrap create the folder names on the way to it inside the seal.
  const coverAux = stateOf(env.auxDir) !== "hidden";

  const args = [
    "--unshare-all",
    ...(network === "host" ? ["--share-net"] : []),
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/",
    "/",
    ...BWRAP_DEV_ARGS,
    "--proc",
    "/proc",
    ...ops.flatMap((op) => op.args),
    // The spawner's folder last, so the shell never sees its seccomp program.
    ...(coverAux ? ["--perms", "0111", "--tmpfs", env.auxDir] : []),
    // Remount after every mount point inside these tmpfs folders has been created.
    ...[...hiddenDirs, ...rebuilt, ...(coverAux ? [env.auxDir] : [])].flatMap((dir) => ["--remount-ro", dir]),
  ];

  if (args.length > BWRAP_PLAN_MAX_ARGS) {
    const counts = rebuilt.map((dir) => ({ dir, entries: listedEntries(dir).length }));
    const largest = counts.sort((a, b) => b.entries - a.entries)[0];
    return {
      ok: false,
      error: { reason: "too-many-entries", path: largest?.dir ?? "/", entries: largest?.entries ?? 0 },
    };
  }

  return { ok: true, plan: { args, create, watchMissing, rebuilt, unbound, guarded, network, seccomp } };
}

/**
 * Whether bubblewrap would rebuild `dir` (D12): some file rule of the spec sits directly in it. A rebuilt folder
 * takes no new entries, so a "whole folder" approval for it could not make a new file succeed (spec PM-07) —
 * the approval side asks this before offering one. `isDirectory` is the one IO fact; a path that is not a
 * directory (missing ones included) counts as a file, the cautious side.
 */
export function wouldRebuild(dir: string, spec: SandboxSpec, isDirectory: (target: string) => boolean): boolean {
  return [...spec.denyWritePaths, ...spec.denyReadPaths].some(
    (rule) => path.dirname(rule) === dir && !isDirectory(rule),
  );
}

/** One line for logs and refusals — never includes file contents. */
export function describeBwrapUnsupported(error: BwrapUnsupported): string {
  switch (error.reason) {
    case "bypass":
      return "bypass sessions cannot run shell commands under the Linux sandbox";
    case "missing-protected-path":
      return `protected path is missing and the shell could create it: ${error.path}`;
    case "unsupported-arch":
      return `no seccomp filter for architecture "${error.arch}"`;
    case "too-many-entries":
      return `${error.path} has too many entries (${error.entries}) to rebuild under bubblewrap`;
    default: {
      const unreachable: never = error;
      return String(unreachable);
    }
  }
}
