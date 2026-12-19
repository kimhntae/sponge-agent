/**
 * core/security/approval-folder.ts
 *
 * Which folder an approval window may offer to open as a whole (spec PM-09) — a pure function. The
 * caller injects the two facts that need IO (is this an existing directory, where is the user's home).
 *
 * A folder is offered only when approving it would **actually work** (spec PM-07) and cannot reach
 * anything the single path could not be trusted with. The rules, each one a reason to offer nothing:
 *
 * | # | Offer nothing when | Why |
 * |---|---|---|
 * | 1 | any access is a deletion | a folder write grant covers deleting everything below it |
 * | 2 | an access is an existing directory itself | approving it already covers the whole folder |
 * | 2 | the accesses do not share one parent | there is no single folder to name |
 * | 3 | the parent is not an existing directory | nothing to grant (and the grant would go stale) |
 * | 4 | the parent is the filesystem root, the user's home or above it, or inside the project home | a click must not open the whole home; the project home is never "outside" |
 * | 5 | the tier of the parent is not `ask` for the strongest access (or its read is `hard`) | sealed zones, credentials and `write-covers-sealed` fall to `hard`; `free` needs no approval |
 *
 * The tier is decided by the same `decidePathTier` that judges every call, so the offer and the later
 * verdict cannot disagree.
 *
 * On top of those rules the kernel backend can make an approval unrealizable (spec PM-07): what each backend
 * cannot do is declared once with its other facts (`KERNEL_CAPABILITIES`, `kernel-capabilities.ts`), and
 * `offerApprovalFolder` / `singlePathGrantableOn` read the two columns that matter here through
 * `BACKEND_APPROVAL_LIMITS` — the assembly only passes the detected backend. The declaration is keyed by every
 * backend, so a new backend is a compile error until its limits are stated, instead of silently counting as
 * "no limits".
 */
import path from "node:path";
import { isWithin } from "./path-boundary.js";
import { decidePathTier } from "./path-tier.js";
import { wouldRebuild } from "./bwrap-plan.js";
import { KERNEL_CAPABILITIES } from "./kernel-capabilities.js";
import type { ApprovalAccess } from "../../contracts/security/approval.js";
import type { SandboxBackend, SandboxSpec } from "../../contracts/security/sandbox.js";
import type { GrantMode, PathGrantView } from "../../contracts/security/path-tier.js";

export type ApprovalFolderEnv = {
  readonly spec: SandboxSpec;
  readonly view: PathGrantView;
  /** The user's home directory (not the project home). */
  readonly homeDir: string;
  /** Whether the path is an existing directory — the one fact that needs IO. */
  readonly isDirectory: (target: string) => boolean;
};

export type ApprovalFolderOffer = { readonly folder: string; readonly mode: GrantMode };

export function pickApprovalFolder(
  accesses: readonly ApprovalAccess[],
  env: ApprovalFolderEnv,
): ApprovalFolderOffer | undefined {
  if (accesses.length === 0) return undefined;
  if (accesses.some((a) => a.mode === "delete")) return undefined;
  if (accesses.some((a) => env.isDirectory(a.path))) return undefined;

  const parents = new Set(accesses.map((a) => path.dirname(path.resolve(a.path))));
  if (parents.size !== 1) return undefined;
  const folder = [...parents][0];
  if (folder === undefined) return undefined;

  if (!env.isDirectory(folder)) return undefined;
  if (path.dirname(folder) === folder) return undefined;
  const home = path.resolve(env.homeDir);
  if (isWithin(home, folder)) return undefined; // the user's home or one of its ancestors
  if (isWithin(folder, env.view.home)) return undefined;

  const mode: GrantMode = accesses.some((a) => a.mode === "write") ? "write" : "read";
  if (decidePathTier({ path: folder, mode: "read" }, env.spec, env.view).tier === "hard") return undefined;
  if (decidePathTier({ path: folder, mode }, env.spec, env.view).tier !== "ask") return undefined;
  return { folder, mode };
}

/** What a kernel backend cannot realize after an approval — the reasons an otherwise valid offer is withheld. */
export type BackendApprovalLimits = {
  /**
   * A folder that directly holds a file rule is rebuilt, and a rebuilt folder takes no new entries — so approving
   * it whole could not make a new file succeed (PM-07, T-026 D12).
   */
  readonly rebuildsFileRuleFolders: boolean;
  /**
   * Only existing paths are mounted, so a shell write to an outside path that does not exist yet cannot be opened
   * by approving that path alone (PM-05 accepted limit, T-026 D11). File tools are unaffected.
   */
  readonly mountsOnlyExisting: boolean;
};

function approvalLimitsOf(backend: SandboxBackend): BackendApprovalLimits {
  const { rebuildsFileRuleFolders, mountsOnlyExisting } = KERNEL_CAPABILITIES[backend];
  return { rebuildsFileRuleFolders, mountsOnlyExisting };
}

/** The approval-relevant columns of `KERNEL_CAPABILITIES`, per backend. */
export const BACKEND_APPROVAL_LIMITS: Readonly<Record<SandboxBackend, BackendApprovalLimits>> = {
  "macos-seatbelt": approvalLimitsOf("macos-seatbelt"),
  "linux-bwrap": approvalLimitsOf("linux-bwrap"),
};

/** `backend` is the detected kernel backend; omitted means none was detected, which adds no limit. */
export type KernelApprovalFolderEnv = ApprovalFolderEnv & { readonly backend?: SandboxBackend };

/** `pickApprovalFolder`, minus a folder the backend could not open after approval. */
export function offerApprovalFolder(
  accesses: readonly ApprovalAccess[],
  env: KernelApprovalFolderEnv,
): ApprovalFolderOffer | undefined {
  const offer = pickApprovalFolder(accesses, env);
  if (offer === undefined || env.backend === undefined) return offer;
  const limits = BACKEND_APPROVAL_LIMITS[env.backend];
  if (limits.rebuildsFileRuleFolders && wouldRebuild(offer.folder, env.spec, env.isDirectory)) return undefined;
  return offer;
}

/** Whether approving this one path could make the access succeed (the approval side's `singlePathGrantable`). */
export type SinglePathGrantable = (kind: "path" | "bash", access: ApprovalAccess) => boolean;

/**
 * The single-path check for `backend`, or `undefined` when every path can be granted: no backend, a backend that
 * mounts missing paths, or no `pathExists` fact (without it nothing can be judged, so nothing is withheld).
 */
export function singlePathGrantableOn(
  backend: SandboxBackend | undefined,
  pathExists: ((target: string) => boolean) | undefined,
): SinglePathGrantable | undefined {
  if (backend === undefined || pathExists === undefined) return undefined;
  if (!BACKEND_APPROVAL_LIMITS[backend].mountsOnlyExisting) return undefined;
  return (kind, access) => kind !== "bash" || access.mode === "read" || pathExists(access.path);
}
