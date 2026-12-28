/**
 * contracts/security/path-tier.ts
 *
 * Contract for the three path tiers (free, ask, hard block) and approval (grant) — pure types.
 *
 * The tier is decided by **one** function, `decidePathTier` in `core/security/path-tier.ts`.
 * The file tool policy and the bash gate call that same function, while the kernel profile and claudecode
 * settings take the **same `SandboxSpec`** it sees (the write list with grants merged). The point of this
 * contract: all four consumers see one answer (project-fs-boundary Phase B D-B1, permission spec §3).
 */
import type { SandboxSpec } from "./sandbox.js";

/**
 * - `free`: allowed without asking (inside home, valid grants, reading user skills, reading guide docs,
 *   reading bundled skills)
 * - `ask`: asks the user when an approval surface is available
 * - `hard`: denied with no approval window; no grant, setting, or mode opens it (spec PM-06, PM-03)
 */
export type PathTier = "free" | "ask" | "hard";

/**
 * A session's whole path boundary: the two inputs of `decidePathTier`, always passed together so a consumer cannot
 * judge one session's lists with another's view.
 */
export type PathBoundary = {
  /**
   * Boundary seen by the kernel, claudecode, and file tools.
   * Valid write grants are merged into `writePaths`.
   */
  readonly spec: SandboxSpec;
  /** Remaining inputs for the tier decision (home, read grants, store state). */
  readonly grants: PathGrantView;
};

/**
 * Identifies which rule decided the tier (for logs). **Does not include the path.**
 *
 * - `shared-read`: a read-only zone outside home, readable without approval (user skills, guide docs,
 *   bundled skills). Guide docs stay closed to sessions with third-party input (spec PM-21); bundled
 *   skills are open to every session, third-party input included (spec PM-22).
 *   `app/security/sandbox-resolver.ts` decides which files belong to this zone.
 * - `grant`: a path on the session's write list or read grants — an approved path (and the session's
 *   other write roots).
 * - `temp-zone`: inside the temporary zone (spec PM-23). The resolver also merges it into the write
 *   list, so without this label the log could not tell it from an approved path. An approved path
 *   inside the zone gets this label too: the zone comes first in spec §3, so it is why nothing asked.
 * - `shared-own`: a write inside this project's own shared folder — the one place inside the sealed
 *   data directory, other than home, where a write is allowed (spec PM-19).
 * - `read-personal`: personal memory or the user profile, in a session that may not read them
 *   (`personalReadAllowed` — scheduled runs and third-party input sessions, spec PM-15, PM-25). The kernel
 *   refuses the same paths through `denyReadPaths`; this label only gives the refusal its own reason.
 * - `write-instruction`: an instruction file (`instructionLayerPaths`) in a session that may not change
 *   what later sessions obey (spec PM-25). Same kernel carve-out as `write-carved-out`, its own reason.
 * - `write-personal`: personal memory or the user profile, in a session that may not write them (spec
 *   PM-15, PM-25). Same kernel carve-out and the same reason text as `write-carved-out`; the label lets
 *   the cron precheck tell a persistent-layer write from a write to sponge's config or state.
 * - `write-carved-out`: paths cut out so writes stay closed even with approval
 *   (sponge's config, state, hook folders, guide docs, bundled skills)
 * - `write-user-skills`: a write inside the user skills folder (spec PM-06). Same hard tier as
 *   `write-sealed`, its own reason: user skills change only through an approved draft.
 * - `write-shared-other`: a write elsewhere in the shared zone — another project's shared folder, the
 *   zone folder itself, or a file directly under it (spec PM-19). Only for sessions that have their own
 *   shared folder (`ownSharedDir`); for the others these writes stay `write-sealed`, since "write only to
 *   your own shared folder" would be false for them.
 * - `write-sealed`: a write **inside** a read-denied zone (re-allows are ignored)
 * - `write-covers-sealed`: a write to an ancestor that **contains** a read-denied zone. Opening it
 *   would let the kernel write allowlist cover the sealed and credential paths.
 * - `write-covers-carved-out`: deleting or moving a folder that **contains** a path cut out of writes (guide docs,
 *   bundled skills, T-2065). Only the `delete` access: writing into such a folder stays what it was, and the paths
 *   cut out stay closed by `write-carved-out`.
 * - `gateway-process-path`: a path that names the Gateway's own process (`/proc`, `/dev/fd`, the standard
 *   stream nodes — `isProcessRelativePath`) opened by a file tool, which runs inside the Gateway. Checked
 *   before every other rule in every mode, so no grant, home or bypass opens it (T-319). The bash gate
 *   never gets it: a shell sees its own process there.
 * - `unnamed-path`: a path under a folder where the system opens files without their ordinary name
 *   (`PathGrantView.unnamedRoots`, macOS `/.vol` and the like). What it opens cannot be told from the name, so no
 *   rule below can answer for it: refused for every opener in every mode, bypass and grants included (T-2064).
 * - `third-party-outside`: outside home, but this session does not ask about outside paths
 *   (`outsideAskable: false`, spec PM-17). Unlike sealed paths, the path itself can be opened, but
 *   **in this session** no approval can open it.
 * - `third-party-shared`: a refused read, write or delete in the shared zone (user skills folder
 *   included) by a session that does not ask about outside paths (spec PM-17, PM-18). The tier is the
 *   seal's; only the name changes, so the reason says "not in this conversation" rather than "sponge
 *   internal data" — the zone does open in the owner's own sessions. Re-allowed reads (user skills)
 *   stay `shared-read`.
 * - `bypass`: outside home, but bypass is on in this session, so the path is not prompted (spec PM-14).
 *   Writes and deletes on persistence paths are the exception: they do not fall under this rule and
 *   stay `outside`, so they still prompt.
 */
export type PathTierRule =
  | "home"
  | "grant"
  | "temp-zone"
  | "shared-read"
  | "shared-own"
  | "read-personal"
  | "read-denied"
  | "write-instruction"
  | "write-personal"
  | "write-carved-out"
  | "write-user-skills"
  | "write-shared-other"
  | "write-sealed"
  | "write-covers-sealed"
  | "write-covers-carved-out"
  | "third-party-outside"
  | "third-party-shared"
  | "shell-proc-write"
  | "gateway-process-path"
  | "unnamed-path"
  | "bypass"
  | "outside";

export type PathTierDecision = { readonly tier: PathTier; readonly rule: PathTierRule };

/**
 * The access kind of a grant. A write grant also includes reading the same path (spec PM-09).
 * Deletion is a write.
 */
export type GrantMode = "read" | "write";

export type PathGrant = { readonly path: string; readonly mode: GrantMode };

/**
 * Holds what the tier decision needs beyond `SandboxSpec`.
 *
 * Write grants are not here; they are already merged into `SandboxSpec.writePaths`
 * (the kernel must receive that list too).
 * Only read grants are carried separately, because kernel reads are a deny-list, so an outside
 * read grant never needs to be expressed in the kernel.
 */
export type PathGrantView = {
  /** Home = the current project directory, as a normalized absolute path. */
  readonly home: string;
  /**
   * This project's shared folder, as a normalized absolute path — writes inside it are free
   * (spec PM-19). `null` when this session may not write there: third-party-input sessions
   * (spec PM-16), and projects whose name is reserved in the shared zone.
   *
   * **Required field.** A default would have to be either "closed" (a new assembly site silently
   * loses the shared folder) or a path (it silently opens one); the code that builds this object
   * must decide.
   */
  readonly ownSharedDir: string | null;
  /**
   * Where the shared zone and the user skills folder are, as normalized absolute paths. Only used to
   * give refused writes there their own reason (`write-shared-other`, `write-user-skills`); the tier is
   * the seal's either way. Set for every session, third-party input included.
   *
   * **Required field**, for the reason `ownSharedDir` is: an assembly site that forgot it would silently
   * fall back to the generic sealed reason.
   */
  readonly sharedZone: { readonly dir: string; readonly userSkillsDir: string };
  /**
   * Read grant roots valid for this session. Write grants that do not apply as writes in this session
   * are demoted here.
   */
  readonly readGrants: readonly string[];
  /**
   * Skeleton names this project's user holds (`SkeletonNames.held`, T-1424): an entry under such a name directly
   * under `home` is the user's, so the guards that protect the skeleton by name — delete protection, the
   * workspace rules, the pre-exec injection block — leave it alone (T-1431). Present only when non-empty.
   * Unset is the closed side: no name is held, every skeleton name stays protected — so a missing or invalid
   * record, a decision that could not be written (the resolver gets `undefined` in both) and an assembly that
   * does not wire it all keep today's verdicts. An IO error while reading `project.json` is not one of these:
   * it is thrown and no view is built.
   */
  readonly heldSkeletonNames?: readonly string[];
  /**
   * The grant store holds no usable record: `project.json` is missing, does not parse or fails validation.
   * In that case an `ask` tier is **denied** without asking. A failure to interpret the decision input is
   * fail-closed (requirement §5). An IO error while reading the file never gets here: it is thrown and no
   * view is built.
   */
  readonly degraded: boolean;
  /**
   * Does this session treat access outside home as **approvable**? If `false`, outside access is
   * denied without asking (`third-party-outside`).
   *
   * Sessions whose output can reach third parties (third-party-input sessions) are `false`: a file read
   * outside home that the owner approved would become a leak path, and asking for approval of access
   * that could never be granted, even if approved, is a false promise (spec PM-17, PM-07).
   * **Required field.** If the code that builds this object omits the decision, compilation must fail.
   */
  readonly outsideAskable: boolean;
  /**
   * Only a `live-owner` session with bypass on is non-null (spec PM-14, 2026-09-28). **Required field** —
   * as with `outsideAskable`, omitting it must be a compile error (a default would fail open).
   */
  readonly bypass: BypassView | null;
  /**
   * The temporary zone's roots as realpaths (spec PM-23: `/tmp` and `$TMPDIR`), listing **only the roots
   * the resolver actually put on the write list**; empty when none. In the tier it changes only the logged rule
   * (`temp-zone` instead of `grant`): the same paths are already free through the write list. The delete guard
   * does decide by it: the names protected directly under a work root are not protected under these roots
   * (`core/security/delete-guard.ts`, T-2362).
   * **Required field** — the tier function must not guess the zone from a constant: an injected root,
   * the macOS realpath, and an environment where the zone stays closed would all be misread.
   */
  readonly tempZones: readonly string[];
  /**
   * What `$TMPDIR` is in this session's shell: the agents' own folder inside a zone (T-2345), or without one the member
   * of `tempZones` that came from `$TMPDIR` (T-077). Unset when there is neither, or the root was not opened. The bash
   * gate expands a leading `$TMPDIR` / `${TMPDIR}` in a command to it, so it judges the file the shell will use, and
   * a removal of the zone root itself reaches the zone-folder approval. Optional: unset only means no expansion — the gate then
   * sees no path, as before, and the kernel still refuses removing the root (`SandboxSpec.denyUnlinkPaths`).
   */
  readonly tmpdirZone?: string;
  /**
   * Folders below which a path names a file by number or a special prefix instead of its ordinary name
   * (`unnamedRoots` in `platform/sandbox/normalize.ts`); every path there is refused (`unnamed-path`). Unset or
   * empty means the platform has none — the resolver, the one assembly site, always sets it.
   */
  readonly unnamedRoots?: readonly string[];
  /**
   * The refused paths (`SandboxSpec.denyWritePaths` and `denyReadPaths`) on a volume that ignores letter case, so the
   * tier refuses them under any spelling (`core/security/folded-path.ts`, T-2344). Unset or empty means names are
   * compared as written — the resolver, the one assembly site, always sets it.
   */
  readonly foldedPaths?: readonly FoldedPath[];
  /**
   * The recorded grants this session applies, as comparable forms (`approvedPathKey`, T-2347): another spelling of an
   * approved file is the same approval. Only grants whose every spelling the file system confirmed to open that file,
   * so an approval never opens another one. Unset means grants are compared as written, which only asks more.
   */
  readonly foldedGrants?: { readonly write: readonly string[]; readonly read: readonly string[] };
  /**
   * Realpaths this session is refused for a reason of their own (spec PM-25): personal memory and the user
   * profile it may not read, and the instruction files it may not change. The resolver puts the same paths
   * in `SandboxSpec.denyReadPaths` / `denyWritePaths`, which already make them hard; these lists only pick
   * the reason (`read-personal`, `write-instruction`, `write-personal`).
   *
   * **Optional on purpose**, unlike the fields above: leaving it out cannot open anything — the tier stays
   * hard through the spec, only the reason falls back to the generic one.
   */
  readonly carveOuts?: {
    readonly personalRead: readonly string[];
    readonly instructionWrite: readonly string[];
    /**
     * Personal memory this session may not write (`write-personal`). Optional for the same reason as
     * `carveOuts`: without it the write is still hard, only labelled `write-carved-out`.
     */
    readonly personalWrite?: readonly string[];
  };
};

/** A path and its comparable form (`foldPathName` in `core/security/folded-path.ts`). */
export type FoldedPath = { readonly path: string; readonly key: string };

/**
 * The decision input for a session with bypass on. Writes and deletes on persistence paths still
 * prompt under bypass (decision G).
 */
export type BypassView = {
  /**
   * The home- and system-based persistence path list, resolved to absolute paths and realpaths
   * (the result of `buildPersistenceRoots` in `core/security/persistence-paths.ts`).
   * Location-independent segments (such as `.git/hooks`) are not here; `isPersistencePath` checks
   * that file's constants directly.
   */
  readonly persistenceRoots: readonly string[];
  /** How persistence paths are recognized under another spelling (T-2347). Unset means names are compared as written. */
  readonly folded?: FoldedPersistence;
};

export type FoldedPersistence = {
  /** Comparable forms (`foldPathName`) of the `persistenceRoots` on a volume that ignores letter case. */
  readonly roots: readonly string[];
  /**
   * Whether the location-independent segments are compared in that form too. Their volume is not known in advance, so
   * this is on wherever a volume can ignore letter case: on one that does not, another name is asked about for nothing.
   */
  readonly segments: boolean;
};
