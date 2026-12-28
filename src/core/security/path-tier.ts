/**
 * core/security/path-tier.ts
 *
 * Three-tier path decision — a pure function. No IO (project-fs-boundary Phase B D-B1).
 *
 * Mirrors the priority order of permission spec §3 in code:
 *
 * | Spec §3 | Here |
 * |---|---|
 * | (no spec clause — T-319) The Gateway's own process, opened by a file tool → deny | `/proc`·`/dev/fd`·standard streams with `opener: "gateway"` → **hard** `gateway-process-path`, before everything, every mode |
 * | 1. A path that does not tell its ordinary name (macOS `/.vol` and the like, T-2064) → deny | under `view.unnamedRoots` → **hard** `unnamed-path`, before everything below, every opener and mode |
 * | (no spec clause — T-2344) Another spelling of a refused path, where the volume ignores letter case → deny | under `view.foldedPaths` → the **hard** rule of the listed spelling |
 * | 1. Sealed zone → deny | read `read-denied` · write `write-sealed`·`write-covers-sealed` → **hard** |
 * | 2. Scheduled run: personal memory and profile reads, instruction file and personal memory writes → deny (PM-25, PM-15) | `view.carveOuts` → **hard** `read-personal`·`write-instruction`·`write-personal`, checked first so the reason (or label) is specific |
 * | 2. Writes to managed files and personal memory → deny | `isWriteCarvedOut` (`denyWritePaths` and the bun modules of a temporary zone) → **hard** `write-carved-out` |
 * | 2. Deleting or moving a folder that holds one of them → deny | `delete` only → **hard** `write-covers-carved-out`, after the seal rules so their names win; inside home too, except home itself (the delete guard refuses that with its own reason) |
 * | 3. Inside home → allow | `home` → free |
 * | 3-2. Shared zone → allow (PM-18, PM-19) | read `shared-read` · write inside `view.ownSharedDir` → free `shared-own` |
 * | 1. Rest of the shared zone (PM-06, PM-19) | write → **hard** `write-user-skills`·`write-shared-other` — the seal's tier with its own reason; `write-shared-other` only when the session has its own shared folder, else `write-sealed` |
 * | 3-2. Temporary zone → allow (PM-23) | free `temp-zone` (`view.tempZones`, right before the `grant` check). The resolver also merges the zone into `writePaths`, so the tier would be the same without this branch; it exists for the log label. A zone root itself is free here too, also for `delete`: its removal is refused later by the delete guard (`delete-guard.ts`, rule 1), because the root is on `writePaths` (T-880) |
 * | 4. Valid approval → allow | `writePaths` (write grants merged in)·`readGrants` → free `grant`; another spelling of an approved file is the same approval (`view.foldedGrants`, T-2347) |
 * | 6·7. Ask / deny if no surface | **ask** — surface judgment is up to the caller (approval router) |
 * | PM-17. Outside home in a third-party-input session → deny | if `view.outsideAskable === false`, **hard** `third-party-outside` instead of ask |
 * | PM-17·PM-18. Shared zone in a third-party-input session → deny | after the decision, a seal-family hard rule there is renamed **hard** `third-party-shared` (reason only — the tier never changes) |
 *
 * For writes, 1 and 2 are swapped from the spec (carve-out first) because both yield hard.
 * 3 comes before 1 (sealed): home is **inside** the data dir, so checking seal first would block home writes.
 * For reads, `isReadDenied` already filters out home (re-allowed) via "narrowest rule wins".
 * The own shared folder sits before the seal for the same reason as home, as its own named branch:
 * `writePaths` is still checked **after** the seal, so nothing merged into that list — a recorded
 * grant included — opens another part of the shared zone (spec PM-06).
 *
 * The file tool policy (`PathBoundaryPolicy`) and bash gate call this; the kernel and claudecode settings
 * take the same `SandboxSpec` this function sees. Keeping the verdict criteria in one place is the point.
 */
import path from "node:path";
import { isReadDenied, isWithin, isWriteCarvedOut } from "./path-boundary.js";
import { approvedPathKey, withListedSpelling } from "./folded-path.js";
import { holdsPersistencePath, isPersistencePath } from "./persistence-paths.js";
import { hasProcessRelativeBelow, isProcessRelativePath } from "./proc-path.js";
import type { PathAccess } from "../../contracts/security/path-access.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";
import type { PathGrantView, PathTierDecision, PathTierRule } from "../../contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../contracts/security/approval.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";

const within = (target: string, roots: readonly string[]): boolean =>
  roots.some((root) => isWithin(target, root));

/** Whether `target` is an approved path or lies below one under another spelling (`PathGrantView.foldedGrants`). */
const withinFolded = (target: string, grantKeys: readonly string[] = []): boolean =>
  grantKeys.length > 0 && within(approvedPathKey(target), grantKeys);

const inTempZone = (target: string, view: PathGrantView): boolean =>
  within(target, view.tempZones);

/**
 * Outside-home tier: `ask` if this session may ask about outside, else **hard, no asking** (spec PM-17).
 * With bypass on (spec PM-14), `free` replaces `ask`, but persistence-path writes and deletes
 * still get `ask` (decision G). Deleting or moving a folder that **holds** a persistence folder asks as well: it takes
 * that folder along (T-2065).
 *
 * The outside tier is decided in only two branches (read and write), so it is gathered in one place.
 * Editing one alone would make bypass and PM-17 apply differently to only that kind of access.
 */
function outsideTier(
  target: string,
  mode: PathAccess["mode"],
  view: PathGrantView,
): PathTierDecision {
  if (!view.outsideAskable) return { tier: "hard", rule: "third-party-outside" };
  if (view.bypass) {
    const { persistenceRoots, folded } = view.bypass;
    const guardedWrite =
      (mode !== "read" && isPersistencePath(target, persistenceRoots, folded)) ||
      (mode === "delete" && holdsPersistencePath(target, persistenceRoots, folded));
    if (!guardedWrite) return { tier: "free", rule: "bypass" };
  }
  return { tier: "ask", rule: "outside" };
}

/**
 * Deny reason string (a static message sent to the model) for hard tiers, chosen per rule in one place.
 *
 * The file tool policy and bash gate share **the same function**. Sealed and credential paths
 * ("paths approval cannot open") and third-party-session outside paths ("no outside access") must differ
 * so the model can explain to the user instead of retrying.
 *
 * In a session that may ask about outside paths (`view.outsideAskable` — not third-party input), the
 * refused path is appended, so a command naming several paths tells the model which one was hit
 * (T-074). Who may see the path is decided here, once, for both callers. `asWritten` must be the lexical
 * shape the model named (`PathAccess.asWritten`), never a resolved link target. A third-party session
 * keeps the bare sentence, as does a call with no path to show.
 */
export function hardDenyReason(rule: PathTierRule, view: PathGrantView, asWritten?: string): string {
  const reason = ruleReason(rule);
  if (!view.outsideAskable || !asWritten) return reason;
  return reason + fillTemplate(MODEL_COPY.deny.approval.hardDenyPath, { path: asWritten });
}

function ruleReason(rule: PathTierRule): string {
  switch (rule) {
    case "third-party-outside":
    case "third-party-shared":
      return APPROVAL_DENY_REASON.thirdPartyOutside;
    case "read-personal":
      return APPROVAL_DENY_REASON.personalRead;
    case "write-instruction":
      return APPROVAL_DENY_REASON.instructionWrite;
    case "write-personal":
      return APPROVAL_DENY_REASON.personalWrite;
    case "write-shared-other":
      return APPROVAL_DENY_REASON.sharedOtherWrite;
    case "write-user-skills":
      return APPROVAL_DENY_REASON.userSkillsWrite;
    case "shell-proc-write":
      return APPROVAL_DENY_REASON.shellProcWrite;
    case "gateway-process-path":
      return APPROVAL_DENY_REASON.gatewayProcessPath;
    case "unnamed-path":
      return APPROVAL_DENY_REASON.unnamedPath;
    case "write-covers-sealed":
      return APPROVAL_DENY_REASON.coversSealedWrite;
    case "write-covers-carved-out":
      return APPROVAL_DENY_REASON.coversCarvedOutWrite;
    default:
      return APPROVAL_DENY_REASON.hard;
  }
}

/**
 * Who opens the path. A file tool opens it inside the Gateway (`"gateway"`); a shell command opens it inside
 * its own sandboxed process (`"shell"`). Only paths that name the looking process (`isProcessRelativePath`)
 * are judged differently: the Gateway's own process is sealed, the shell's is not this function's concern.
 */
export type PathOpener = "gateway" | "shell";

/**
 * `opener` defaults to `"gateway"` on purpose: a caller that forgets it gets the seal (fails closed), never an
 * opened Gateway process path. Only the bash gate passes `"shell"`.
 */
export function decidePathTier(
  access: Pick<PathAccess, "path" | "mode" | "asWritten">,
  spec: SandboxSpec,
  view: PathGrantView,
  options: { readonly opener?: PathOpener } = {},
): PathTierDecision {
  const target = path.resolve(access.path);
  if ((options.opener ?? "gateway") === "gateway" && namesGatewayProcess(access, target)) {
    return { tier: "hard", rule: "gateway-process-path" };
  }
  if (within(target, view.unnamedRoots ?? [])) return { tier: "hard", rule: "unnamed-path" };
  const judge = (name: string): PathTierDecision =>
    relabelThirdPartyShared(decideTier(name, access.mode, spec, view), name, view);
  const asNamed = judge(target);
  // Another spelling of a refused path is that path where the volume ignores letter case (T-2344). Its answer counts
  // only when it refuses, so a refusal of the name as given never becomes looser.
  const listed = withListedSpelling(target, view.foldedPaths ?? []);
  if (listed === target) return asNamed;
  const asListed = judge(listed);
  return asListed.tier === "hard" ? asListed : asNamed;
}

/**
 * Both shapes are checked: the judged path (realpath'd, or the link hop the file tool resolved to) and the
 * lexical shape the model wrote, because a stream node can realpath to an ordinary file (Linux `/dev/stderr`
 * → the log file the Gateway writes to) and the tool would still open it through the node.
 */
function namesGatewayProcess(access: Pick<PathAccess, "asWritten">, target: string): boolean {
  if (isProcessRelativePath(target)) return true;
  return access.asWritten !== undefined && isProcessRelativePath(path.resolve(access.asWritten));
}

/** Seal-family rules a third-party session gets in the shared zone; only these are renamed. */
const THIRD_PARTY_SHARED_FROM: ReadonlySet<PathTierRule> = new Set(["read-denied", "write-sealed", "write-user-skills"]);

/**
 * In a session that does not ask about outside paths (spec PM-17), a refusal inside the shared zone or
 * the user skills folder is renamed `third-party-shared`, so its reason says "not in this conversation"
 * instead of "sponge internal data": the zone opens in the owner's own sessions (spec PM-18, PM-19).
 *
 * This step runs after the decision and only turns one hard rule into another, so it cannot change a
 * tier: re-allowed reads (user skills) stay free, and sealed paths outside the zone keep their rule.
 */
function relabelThirdPartyShared(
  decision: PathTierDecision,
  target: string,
  view: PathGrantView,
): PathTierDecision {
  if (view.outsideAskable || decision.tier !== "hard" || !THIRD_PARTY_SHARED_FROM.has(decision.rule)) {
    return decision;
  }
  const inZone = isWithin(target, view.sharedZone.dir) || isWithin(target, view.sharedZone.userSkillsDir);
  return inZone ? { tier: "hard", rule: "third-party-shared" } : decision;
}

/**
 * Whether a read decision is a sealed-read refusal: the bash gate refuses these on the fully resolved
 * path before anything else, so a link pointing into a sealed zone is refused without an approval window
 * (spec PM-06). Kept beside the rules so a new seal-family rule is added in one place.
 */
export function isSealedRead(decision: PathTierDecision): boolean {
  return decision.tier === "hard" && (decision.rule === "read-denied" || decision.rule === "third-party-shared");
}

/** Whether one of `paths` is `target` itself or lies below it. */
const holdsAny = (target: string, paths: readonly string[]): boolean =>
  paths.some((held) => isWithin(held, target));

/** Whether a read-denied path is `target` itself or lies below it. */
const coversReadDenied = (target: string, spec: Pick<SandboxSpec, "denyReadPaths">): boolean =>
  holdsAny(target, spec.denyReadPaths);

/**
 * Whether anything below `folder` could be sealed for a read while `folder` itself is not. `false` means a file in
 * the folder gets the folder's own answer: every other read rule covers a whole subtree.
 *
 * For a walk (`walkFiles` in `adapters/tools/fs/shared.ts`), so it does not run `decidePathTier` on every file — that
 * cost about 2 s of blocking CPU for 20,000 entries (T-2059). It must stay true for every seal a file can meet below
 * an open folder; a new read seal outside `denyReadPaths` belongs here too (`path-tier-seal-below.test.ts` compares
 * the two).
 */
export function hasSealBelow(folder: string, spec: Pick<SandboxSpec, "denyReadPaths">): boolean {
  const target = path.resolve(folder);
  return hasProcessRelativeBelow(target) || coversReadDenied(target, spec);
}

function decideTier(
  target: string,
  mode: PathAccess["mode"],
  spec: SandboxSpec,
  view: PathGrantView,
): PathTierDecision {
  switch (mode) {
    case "read":
      // Before the generic read denial: same hard tier, but the reason must say what it is (spec PM-25).
      if (within(target, view.carveOuts?.personalRead ?? [])) return { tier: "hard", rule: "read-personal" };
      if (isReadDenied(target, spec)) return { tier: "hard", rule: "read-denied" };
      if (isWithin(target, view.home)) return { tier: "free", rule: "home" };
      // Re-allowed inside the seal (e.g. user skills) — a shared read zone outside home.
      if (within(target, spec.allowReadPaths)) return { tier: "free", rule: "shared-read" };
      if (inTempZone(target, view)) return { tier: "free", rule: "temp-zone" };
      // Write grants include read access (spec PM-09).
      if (
        within(target, spec.writePaths) ||
        within(target, view.readGrants) ||
        withinFolded(target, view.foldedGrants?.write) ||
        withinFolded(target, view.foldedGrants?.read)
      ) {
        return { tier: "free", rule: "grant" };
      }
      return outsideTier(target, mode, view);
    case "write":
    case "delete": {
      // Deleting or moving a folder takes what it holds along, so a write carve-out below it refuses that, grant or
      // bypass or not (spec PM-14, PM-21, PM-22, T-2065). A plain write to the folder is not refused: the carve-out
      // itself stays closed (file tools here, the shell by the kernel).
      const takesCarveOut = mode === "delete" && target !== view.home && holdsAny(target, spec.denyWritePaths);
      const holdsCarveOut: PathTierDecision = { tier: "hard", rule: "write-covers-carved-out" };
      if (within(target, view.carveOuts?.instructionWrite ?? [])) return { tier: "hard", rule: "write-instruction" };
      // Same carve-out as the generic one below, named so the cron precheck can tell the personal layer apart.
      if (within(target, view.carveOuts?.personalWrite ?? [])) return { tier: "hard", rule: "write-personal" };
      if (isWriteCarvedOut(target, spec)) return { tier: "hard", rule: "write-carved-out" };
      if (isWithin(target, view.home)) return takesCarveOut ? holdsCarveOut : { tier: "free", rule: "home" };
      // The one writable place in the shared zone (spec PM-19). Everything else there falls to the seal below.
      if (view.ownSharedDir !== null && isWithin(target, view.ownSharedDir)) {
        return takesCarveOut ? holdsCarveOut : { tier: "free", rule: "shared-own" };
      }
      // The rest of the shared zone: the same hard tier as the seal below, named so the refusal says why.
      // Before the `writePaths` check, so a recorded grant still opens nothing here (spec PM-06).
      if (isWithin(target, view.sharedZone.userSkillsDir)) return { tier: "hard", rule: "write-user-skills" };
      if (view.ownSharedDir !== null && isWithin(target, view.sharedZone.dir)) {
        return { tier: "hard", rule: "write-shared-other" };
      }
      // Writes inside the sealed zone — re-allowed (skills, shared zone) is read-only, so not checked here.
      if (within(target, spec.denyReadPaths)) return { tier: "hard", rule: "write-sealed" };
      // Paths **containing** sealed/credential zones — the kernel write allowlist would cover them.
      if (coversReadDenied(target, spec)) {
        return { tier: "hard", rule: "write-covers-sealed" };
      }
      if (takesCarveOut) return holdsCarveOut;
      if (inTempZone(target, view)) return { tier: "free", rule: "temp-zone" };
      if (within(target, spec.writePaths) || withinFolded(target, view.foldedGrants?.write)) {
        return { tier: "free", rule: "grant" };
      }
      return outsideTier(target, mode, view);
    }
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

/**
 * Whether a write grant (or write root) may reach the kernel: not `write-sealed` or `write-covers-sealed`.
 *
 * The resolver filters grants before merging them into `writePaths` (Phase B D-B2). Tier decisions
 * already block these as hard, so on the normal path such grants are not recorded; this drops old grants
 * left behind after the seal list changed.
 */
export function isWriteRootAllowed(
  root: string,
  spec: Pick<SandboxSpec, "denyReadPaths" | "denyWritePaths">,
): boolean {
  const target = path.resolve(root);
  if (isWriteCarvedOut(target, spec)) return false;
  if (within(target, spec.denyReadPaths)) return false;
  return !coversReadDenied(target, spec);
}
