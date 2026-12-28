import path from "node:path";
import type {
  PermissionGate,
  PermissionResult,
} from "../../../contracts/permission/types.js";
import type { ToolDefinition } from "../../../contracts/tools/registry.js";
import type { ChannelContext } from "../../../contracts/channels/adapter.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { pathsForLog } from "../../../core/security/home-prefix.js";
import {
  guessBashMode,
  isHarmlessAbsolutePath,
  listExecutedPaths,
  listLiteralPaths,
  listOperandWriteTargets,
  listRemovalTargets,
  resolveLiteralPath,
} from "../../../core/security/path-escape.js";
import { decidePathTier, hardDenyReason, isSealedRead } from "../../../core/security/path-tier.js";
import { SHELL_COMMANDS } from "../../../core/security/shell-command-reading.js";
import { listWriteTargets } from "../../../core/security/shell-write-targets.js";
import { isProcPath, isProcessStreamPath } from "../../../core/security/proc-path.js";
import { isSystemExecutablePath, runsUnderOwnName } from "../../../core/security/system-executables.js";
import {
  firstLinkHop,
  isExecutableFile,
  isExistingDirectory,
  resolveShellPath,
} from "../../../platform/sandbox/normalize.js";
import { APPROVAL_DENY_REASON, type ApprovalAccess } from "../../../contracts/security/approval.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { PathGrantView, PathTierRule } from "../../../contracts/security/path-tier.js";
import type { SandboxBackend, SandboxSpec } from "../../../contracts/security/sandbox.js";
import { fillTemplate } from "../../../core/text/template.js";
import { KERNEL_CAPABILITIES, SANDBOX_BACKENDS } from "../../../core/security/kernel-capabilities.js";

/**
 * The commands the read guess may call a read: every read in the shared vocabulary that has no `writingFlag`
 * (T-2297). Built once from that static table and not modifiable at runtime (requirement: §Security).
 *
 * The guess looks for writing options (`find -delete`), not for a writing flag (`sed -i`), so a command with such a
 * flag stays off the list and is asked about as a write. `sed` is the one today; its script can write too (`w file`).
 * Adding a read to the vocabulary widens this list, which a test pins name by name. Rejected: leaving out `sed` by
 * name — the next read with a writing flag would open without anyone deciding it.
 */
export const READONLY_COMMANDS: ReadonlySet<string> = new Set(
  [...SHELL_COMMANDS]
    .filter(([, entry]) => entry.effect === "read" && entry.writingFlag === undefined)
    .map(([name]) => name),
);

/**
 * A hard-tier path in the command. `path` is the shape the tier was judged on (parent- or fully
 * resolved) and goes to the log; `literal` is the token as `listLiteralPaths` read it (home expanded,
 * no link followed) and is the only path the refusal text may carry. `zoneFolder` marks the removal of a
 * temporary zone folder itself, which is never left to the kernel.
 */
type HardHit = { hard: true; rule: PathTierRule; path: string; literal: string; zoneFolder?: true };

/**
 * Every tier call here passes this: a shell command's `/proc`·`/dev/fd`·stream paths are the shell's own process,
 * not the Gateway's, so the file tools' seal on them (T-319) must not apply. Leaving it out would refuse them.
 */
const SHELL_OPENER = { opener: "shell" } as const;

/**
 * What the gate reads from its input. `probeWriteTargets` is set only by the cron pre-check
 * (the bash tool's `executeProbe`): absolute paths the command writes through relative literals,
 * resolved against the check's guess of the shell folder (`core/cron/probe-shell-position.ts`). They join the
 * literal write targets and get exactly the same judgment (a write first, T-197), so the check refuses what the kernel would refuse at fire
 * time. They only add paths, never remove one. A real run never sets it: the registry builds the gate input
 * itself, so the model's tool input cannot reach this field.
 *
 * `leaveToKernel` is set only by a real run, to the backend its shell runs under (T-1109). The hard rules that
 * backend was measured to enforce itself (`KERNEL_LEFT_RULES`) are then not refused here: the command runs and
 * the kernel refuses the same access, and the refusal sentence goes back as a notice instead. Without it every
 * hard rule is refused as before — the cron pre-check runs no kernel, so it keeps the full judgment (user
 * decision 6, 2026-11-08), and a caller that forgets the field gets the stricter gate.
 */
export type BashGateInput = {
  readonly command?: string;
  readonly probeWriteTargets?: readonly string[];
  readonly leaveToKernel?: SandboxBackend;
};

/**
 * The hard rules a real run leaves to its kernel (T-1109): exactly those the backend refuses by itself, as measured
 * and declared in `KERNEL_CAPABILITIES` (`enforcedRules`, where the measurements are cited). So `shell-proc-write` is
 * left on macOS only, and on Linux the gate keeps refusing it (decision 5); `third-party-outside` is never left — a
 * third-party session has nobody to approve those reads (decision 4). A `Map`, so a backend string that reached the
 * field from outside the declaration leaves nothing.
 */
const KERNEL_LEFT_RULES: ReadonlyMap<SandboxBackend, ReadonlySet<PathTierRule>> = new Map(
  SANDBOX_BACKENDS.map((backend) => [backend, KERNEL_CAPABILITIES[backend].enforcedRules] as const),
);
const NOTHING_LEFT: ReadonlySet<PathTierRule> = new Set();

const SEALED_READ_RULES: ReadonlySet<PathTierRule> = new Set(["read-denied", "read-personal"]);

/**
 * Whether running `literal` runs a system or Homebrew program under its own name (T-2037): where its links end is an
 * executable file in one of those folders, and the first name it has there is the one the command wrote. Reads the
 * links now and keeps nothing: a link swapped after the verdict runs under the same kernel boundary.
 */
function runsSystemProgram(literal: string): boolean {
  const program = resolveShellPath(literal, "full");
  if (!isSystemExecutablePath(program) || !isExecutableFile(program)) return false;
  const entry = firstLinkHop(literal, isSystemExecutablePath);
  return entry !== undefined && runsUnderOwnName(path.basename(literal), path.basename(entry));
}

/** Whether `output` names `target` itself or a path under it: the name must end where a path component ends. */
function namesPathOrBelow(output: string, target: string): boolean {
  if (target.length === 0) return false;
  for (let at = output.indexOf(target); at !== -1; at = output.indexOf(target, at + 1)) {
    const next = output.charAt(at + target.length);
    if (next === "" || next === "/" || !/[\w.-]/.test(next)) return true;
  }
  return false;
}

/**
 * Whether a failed command's output reads as the kernel refusing one of the hits the gate left to it — how the run
 * tells a kernel refusal from any other failure (T-1223), from the backend's refusal wording
 * (`KERNEL_CAPABILITIES[backend].refusalText`). `any` counts on its own. `sealedRead`, where the backend has one, is
 * also the wording of an ordinary missing or unreadable file, so it counts only when the output names the hit's own
 * path. A `write-covers-sealed` hit counts with it too, when the output names that folder or a path under it — a
 * sibling that only shares the prefix (`<folder>X`) does not. `pinnedFolder`, likewise an ordinary wording, counts for
 * a `write-covers-carved-out` hit under the same condition (T-2065).
 */
function kernelRefusalSeen(backend: SandboxBackend, left: readonly HardHit[], output: string): boolean {
  const text = KERNEL_CAPABILITIES[backend].refusalText;
  if (text.any.test(output)) return true;
  const namesFolder = (hit: HardHit): boolean => namesPathOrBelow(output, hit.literal) || namesPathOrBelow(output, hit.path);
  if (
    text.pinnedFolder?.test(output) === true &&
    left.some((hit) => hit.rule === "write-covers-carved-out" && namesFolder(hit))
  ) {
    return true;
  }
  if (text.sealedRead === undefined || !text.sealedRead.test(output)) return false;
  return left.some((hit) => {
    if (hit.rule === "write-covers-sealed") return namesFolder(hit);
    if (!SEALED_READ_RULES.has(hit.rule)) return false;
    const base = path.basename(hit.literal);
    return output.includes(hit.literal) || (base.length > 0 && output.includes(base));
  });
}

/**
 * What `classifyPaths` found: the first refused path, or the paths to ask about, the hits left to the kernel, and
 * the paths a presumed write passed without asking because they are already approved for reading (`readOnly`,
 * as the command wrote them — T-1233).
 */
type Classified = HardHit | { hard: false; asks: ApprovalAccess[]; left: HardHit[]; readOnly: string[] };

export type BashPermissionGateOptions = {
  /**
   * Base for `~` and `$HOME` expansion in the literal-path scan. If unset, home-prefixed tokens are
   * not expanded — only absolute and `..` tokens are checked.
   */
  homeDir?: string;
  logger?: StructuredLogger;
};

/**
 * bash permission gate — one decision: commands inside the home run without approval; literal paths
 * outside it go through the same approval request as file tools.
 * (The old allow, confirm, and readonly modes conflicted with spec PM-02 and PM-05 and were removed —
 * 2026-09-26 bash-mode-collapse.)
 *
 * **The tier inputs (`context.sandbox` + `context.pathGrants`) are required.** The production
 * assembly always passes both (`app/bootstrap/session-executor.ts`), so a context without them is an
 * assembly that does not know the boundary — tests, or a wiring mistake. Such a command is refused
 * without an approval window: there is nothing to judge it by, and guessing the escape from the
 * command string (the former Phase A path, removed 2026-10-14) gave a second, differently shaped
 * approval that spec PM-05 forbids. Judging nothing is the safe side (PM-11).
 */
export class BashPermissionGate implements PermissionGate<BashGateInput> {
  private readonly logger: StructuredLogger | undefined;
  private readonly homeDir: string;

  constructor(options: BashPermissionGateOptions) {
    this.homeDir = options.homeDir ?? "";
    this.logger = options.logger;
  }

  async checkTool(
    _tool: ToolDefinition,
    input: BashGateInput,
    context: ChannelContext,
  ): Promise<PermissionResult> {
    // `?? {}` keeps a stray null from a hand-wired caller harmless; the registry always passes an object.
    const { command = "", probeWriteTargets, leaveToKernel } = input ?? {};

    // No boundary, no judgment (see the class comment). Logged under the same event as the other
    // denials, with a reason that names the cause — a silent deny here would hide a wiring mistake.
    const { sandbox, pathGrants } = context;
    if (!sandbox || !pathGrants) {
      this.logger?.info("bash.permission.denied", { reason: "no-boundary", sessionKey: context.sessionKey });
      return { verdict: "deny", reason: APPROVAL_DENY_REASON.noBoundary };
    }

    // Path tier — every literal path in the command is judged by the tier function (Phase B D-B6).
    // The hard deny runs **first**: sealed and credential paths stay closed even when approved,
    // so no approval window is shown (D-A4, spec PM-06).
    // A backend string outside the table leaves nothing (fails closed), whatever reached the field.
    const leaves = (leaveToKernel === undefined ? undefined : KERNEL_LEFT_RULES.get(leaveToKernel)) ?? NOTHING_LEFT;
    const asks = this.classifyPaths(command, probeWriteTargets ?? [], context, sandbox, pathGrants, leaves);
    if (asks.hard) {
      // The rule and the home-collapsed path that hit it, the same fields as the `path_boundary.denied` decision.
      this.logger?.info("bash.permission.hard_denied", {
        sessionKey: context.sessionKey,
        rule: asks.rule,
        ...this.targetsField([asks.path]),
      });
      // The reason is picked per rule: a sealed zone ("cannot be opened even with approval"), outside
      // paths in a third-party session ("cannot be accessed in this conversation") and the shared zone
      // outside the own folder are different. An owner session also gets the literal the command named
      // (`asks.literal`, never the link target the tier was judged on) — the log above keeps the judged path.
      return { verdict: "deny", reason: hardDenyReason(asks.rule, pathGrants, asks.literal), rule: asks.rule };
    }

    // Hits left to the kernel are not refusals: logged under their own event, and their refusal sentences go
    // with the verdict so the run can append them if the kernel does refuse (D6·D7).
    // Presumed writes on paths approved for reading only run too, and get the same kind of notice (T-1233).
    // An outside path opens an approval window (once, session, or permanent); with no ask-tier
    // path the command runs without approval.
    if (asks.asks.length === 0) {
      return { verdict: "allow", ...this.kernelLeftNotice(asks.left, asks.readOnly, context, pathGrants, leaveToKernel) };
    }
    const { result, readOnly } = await this.askForPaths(command, context, asks.asks);
    if (result.verdict !== "allow") return result;
    // A read-only answer recorded every asked path as a read: the writes among them are left to the kernel too.
    const answeredReadOnly = readOnly ? asks.asks.filter((a) => a.mode !== "read").map((a) => a.path) : [];
    const notice = this.kernelLeftNotice(
      asks.left,
      [...asks.readOnly, ...answeredReadOnly],
      context,
      pathGrants,
      leaveToKernel,
    );
    return { ...result, ...notice };
  }

  /**
   * The notice for the hits left to the kernel: each hit's refusal sentence, the same one this gate gave before
   * the rule was left (`hardDenyReason` — a third-party session still gets it without the path), once each.
   * `readOnly` are paths a presumed write reaches with only a read grant (T-1233): their sentence says the path is
   * approved for reading only and how to ask for a write. Without a kernel backend (the cron pre-check) there is
   * no notice, as for the hits.
   */
  private kernelLeftNotice(
    left: readonly HardHit[],
    readOnly: readonly string[],
    context: ChannelContext,
    view: PathGrantView,
    backend: SandboxBackend | undefined,
  ): { kernelRefusalNotice?: string; kernelRefusalSeen?: (output: string) => boolean } {
    if ((left.length === 0 && readOnly.length === 0) || backend === undefined) return {};
    if (left.length > 0) {
      this.logger?.info("bash.permission.kernel_left", {
        sessionKey: context.sessionKey,
        rules: [...new Set(left.map((hit) => hit.rule))],
        ...this.targetsField(left.map((hit) => hit.path)),
      });
    }
    if (readOnly.length > 0) {
      this.logger?.info("bash.permission.read_only_grant", {
        sessionKey: context.sessionKey,
        ...this.targetsField(readOnly),
      });
    }
    const reasons = [
      ...new Set([
        ...left.map((hit) => hardDenyReason(hit.rule, view, hit.literal)),
        ...readOnly.map((target) => fillTemplate(MODEL_COPY.deny.approval.readOnlyGrant, { path: target })),
      ]),
    ];
    return {
      kernelRefusalNotice: fillTemplate(MODEL_COPY.results.bash.kernelRefusal, { reasons: reasons.join(" ") }),
      kernelRefusalSeen: (output) => kernelRefusalSeen(backend, left, output),
    };
  }

  /**
   * Splits the command's literal paths by tier. A single hard result denies immediately; otherwise
   * it returns only the ask-tier paths.
   *
   * **Literals are normalized before the tier decision** (2026-10-14 pm23-bash-tmp-realpath). The
   * `SandboxSpec` lists and `view.tempZones` are realpaths, and `decidePathTier` compares strings
   * (core, no IO), so a literal that goes through a symlink — macOS `/tmp` is `/private/tmp` — never
   * matched the temporary zone and asked for approval (TC-PM-23-1·23-3). File tools already declare
   * realpath'd paths; this is the same contract (`PathAccess.path`) applied to bash. Two shapes are
   * used, mirroring `fs/shared.ts` (`toAbsolute` vs `toDeletionTarget`):
   *   - **parent-only realpath** for the tier itself and for the approval request — bash cannot tell
   *     `rm` from a write, and a removal acts on the link entry, not its target, so resolving the last
   *     entry would let a link placed outside (pointing inside) skip the outside-write approval;
   *   - **full realpath** for the sealed-read hard check, on every literal — a link inside the zone that
   *     points at a sealed file must be refused here, without an approval window (spec PM-23·PM-06), not
   *     just by the kernel;
   *   - **full realpath, judged like the parent-only shape**, when it differs and the literal is not a
   *     removal or move operand (2026-10-19 bash-link-outside-read) — a link's target gets the decision
   *     it would get if written directly: a third-party session is refused (PM-17), an owner session is
   *     asked for the real path (PM-05). A presumed write asks for a write, not a read, because a read
   *     grant would not let `echo x > <link>` succeed (PM-07).
   *
   * A third case is a literal whose full realpath **is** the temporary zone folder (`/tmp` itself):
   * parent-only resolution leaves the link name, which never equals the zone's realpath. It is judged
   * after the sealed check — free when only named or when it is where `mv` puts things, an approval of the zone
   * folder when it is removed or moved away by `rm`, `mv` and the like (`listRemovalTargets` sources), on every
   * platform (2026-10-16 tmp-root-literal-zone, T-1593) — refused instead when the zone holds a write carve-out (T-2331).
   *
   * **A clear write target is judged as a write first** (T-197). The command's mode is one guess for the
   * whole command, so a path written by a redirect, `tee` or a writing option's value (`curl -o f`, T-1696 —
   * `listWriteTargets`, `tee` behind a path or wrapper too — `listOperandWriteTargets`, T-1885 — plus the pre-check's
   * `probeWriteTargets`) was refused by its read rule whenever the read was hard too — in a scheduled run the
   * personal layer is both, so `>> memory.md` came back as a personal read and the pre-check did not count it
   * as a persistent-layer write. For those paths a hard write rule now wins; when the write is not hard the
   * judgment is the old one, so nothing refused before passes now (only the rule name can change). The
   * sealed-read check still runs first, and a path that is only read (`memory.md` in `cat memory.md > /tmp/x`)
   * keeps the old order. The real run and the pre-check share this gate, so both name the same rule.
   *
   * **A word that only runs a system program is not asked about** (T-2037, user decision 2026-12-14). A command whose
   * first word starts with `/` never had that word judged, but the same program behind `$TMPDIR`, after `cd x &&` or
   * after an assignment was followed to its binary and asked for as a write — so running a virtual environment's
   * Python depended on how it was written and on whether the link was already there. Such a word
   * (`listExecutedPaths`, `runsSystemProgram`) drops only the question; every hard rule above and below still
   * refuses, and a link to anything else — a file in the user's home — asks as before.
   */
  private classifyPaths(
    command: string,
    probeWriteTargets: readonly string[],
    context: ChannelContext,
    sandbox: SandboxSpec,
    view: PathGrantView,
    leaves: ReadonlySet<PathTierRule>,
  ): Classified {
    // A leading `$TMPDIR` expands to the session's `$TMPDIR` (T-077) — the agents' own folder (T-2345) or a zone root —
    // so `rm -rf "$TMPDIR"` reaches the zone-folder branch below and asks. The value is the value fixed at Gateway start: a persistent shell can still
    // `export TMPDIR=…` elsewhere, and the kernel's rule against removing a zone root itself covers that gap.
    const bases = { homeDir: this.homeDir, ...(view.tmpdirZone === undefined ? {} : { tmpDir: view.tmpdirZone }) };
    const zoneFolders = view.tmpdirZone === undefined ? view.tempZones : [...view.tempZones, view.tmpdirZone];
    const writeTargets = new Set([
      ...listWriteTargets(command, bases),
      // The operands of `tee` behind a path, wrapper or assignment (`env tee /proc/self/x`), which the lexer's targets
      // miss: without them a `/proc` write there was judged a read and passed (T-1885).
      ...listOperandWriteTargets(command, bases),
      // The pre-check probe hands its write targets straight in, past the literal lists: the same harmless test
      // (`/dev/null`, the shell's own streams — T-318) applies here, or a probed `/dev/stderr` would ask again.
      // It is asked on the value a literal gets (`resolveLiteralPath`), with `..` kept: folding it as text turned
      // `<link>/../../dev/null` into `/dev/null` and skipped a file the kernel opens behind the link (T-767).
      ...probeWriteTargets.filter(
        (target) => path.isAbsolute(target) && !isHarmlessAbsolutePath(resolveLiteralPath(target, this.homeDir) ?? target),
      ),
    ]);
    // Both lists write brace expansions out (`rm -rf {/tmp,x}` removes `/tmp`, T-1717; `cat {~/.ssh,x}/id_rsa`, T-1724),
    // but only the removal list reads quoted program text again (`bash -c "rm {/tmp,x}"`), so the removed paths only
    // the expansion gives are judged too, or those would go unjudged.
    const expandedRemovals = listRemovalTargets(command, { ...bases, expandedOnly: true });
    const paths = [...new Set([...listLiteralPaths(command, bases), ...writeTargets, ...expandedRemovals])];
    const removals = new Set(listRemovalTargets(command, bases));
    // Operands that act on the entry, not through a link: not `shred`, which writes the target first (T-631), and
    // not an operand written with a trailing `/`, which the kernel follows to the target (`rm -r lnk/`, T-697).
    const entryRemovals = new Set(listRemovalTargets(command, { ...bases, entryOnly: true }));
    // Operands whose link target the command itself writes (`shred lnk`, `rm -r lnk/`). Only for these is a link's
    // target a clear write: a removal behind a wrapper (`then rm lnk`) is listed but not entry-exempt, and it
    // removes the link, so its target stays a presumed write with no lasting approval (T-1584, PM-07, PM-08).
    const followingRemovals = new Set(listRemovalTargets(command, { ...bases, followingOnly: true }));
    // `mv`'s destination is where things go, not something moved away (T-1593): only a source can move the zone
    // folder itself (spec PM-23), and a destination that is a link to a folder writes into that folder (PM-05).
    const sourceRemovals = new Set(listRemovalTargets(command, { ...bases, sourcesOnly: true }));
    const moveDestinations = new Set(listRemovalTargets(command, { ...bases, destinationsOnly: true }));
    const programs = new Set(
      listExecutedPaths(command, bases).filter((literal) => !writeTargets.has(literal) && runsSystemProgram(literal)),
    );
    const mode = guessBashMode(command, READONLY_COMMANDS);
    const asks: ApprovalAccess[] = [];
    const left: HardHit[] = [];
    const readOnly: string[] = [];
    for (const literal of paths) {
      const hit = judgeLiteral(literal);
      if (hit === undefined) continue;
      // A rule the shell's kernel enforces is not refused here: the next path is judged, so an outside path
      // later in the command still asks (PM-05), and any other hard rule still refuses the whole command.
      // The zone folder is refused here all the same: the kernel would keep the folder but let `rm` empty it, unasked.
      if (hit.zoneFolder === true || !leaves.has(hit.rule)) return hit;
      left.push(hit);
    }
    return { hard: false, asks, left, readOnly };

    /** The first hard result of one literal, after recording any ask; `undefined` when it has none. */
    function judgeLiteral(literal: string): HardHit | undefined {
      // Sealed read through the fully resolved path: a link whose target is sealed is a sealed read
      // whatever the entry is called. Only the seal is taken from this shape — the tier below decides
      // everything else on the parent-only shape (see the method comment).
      const resolved = decidePathTier({ path: resolveShellPath(literal, "full"), mode: "read" }, sandbox, view, SHELL_OPENER);
      if (isSealedRead(resolved)) {
        return { hard: true, rule: resolved.rule, path: literal, literal };
      }
      // A literal that names the temporary zone folder itself (macOS `/tmp` is a link to `/private/tmp`)
      // has no parent-resolved form that matches the zone, so it is judged here, after the seal check
      // above (spec PM-23). Naming it (`cd /tmp`, `ls /tmp`) is inside the zone; removing or moving it
      // is not, and asks whatever the platform or bypass — the rest of the zone stays free. Moving something into it
      // (`mv x /tmp`, the zone folder as `mv`'s destination) writes inside the zone and is free too (T-1593).
      // The agents' own `$TMPDIR` folder gets the same rule: later commands count on it being there (T-2345).
      const namedZone = zoneFolders.find((zone) => resolveShellPath(literal, "full") === zone);
      if (namedZone !== undefined) {
        if (!sourceRemovals.has(literal)) return undefined;
        // A zone that holds a file cut out of writes (the macOS developer tool cache, T-2331) cannot be removed even
        // with an approval, so none is asked (spec PM-07).
        const removal = decidePathTier({ path: namedZone, mode: "delete" }, sandbox, view, SHELL_OPENER);
        if (removal.tier === "hard") return { hard: true, rule: removal.rule, path: namedZone, literal, zoneFolder: true };
        asks.push({ path: namedZone, mode: "write" });
        return undefined;
      }
      const target = resolveShellPath(literal, "parent");
      // A parent link that reaches the shell's own streams (`/tmp/d -> /dev/fd`, then `/tmp/d/2`) is the shell's
      // descriptor, skipped like a literal `/dev/fd/2` (T-318, T-338).
      if (isProcessStreamPath(target)) return undefined;
      const written = writeTargets.has(literal);
      // `/proc` is the shell's own procfs inside the sandbox and is never mounted from the host, so a write there
      // cannot be opened by any approval or by bypass: refused with its own reason, never asked (spec PM-07,
      // T-316). A `/proc` path that is not a clear write target is only read, even when the command as a whole
      // is presumed a write (`cp /proc/cpuinfo ./x`).
      const proc = isProcPath(target);
      if (proc && written) return { hard: true, rule: "shell-proc-write", path: target, literal };
      // A removal or move operand is a clear write: the verb says so (T-1233).
      const clear = removals.has(literal);
      // What is removed or moved away takes its contents along, which a write to the same path does not (T-2065).
      const hard = judge(target, literal, written, clear, sourceRemovals.has(literal), proc);
      if (hard) return { ...hard, literal };
      // A link's target is judged as if it were written directly (T-135): `cat <home link → outside file>`
      // reads the outside file, so the parent-only shape alone would pass it as a read inside home.
      // Removal and move operands act on the link entry, not its target, so they are left out (spec PM-07) —
      // except for an operand that reaches through the link (`shred`, a trailing `/` — see `entryRemovals`).
      // A chain that stops at the shell's own stream or procfs (`resolveShellPath`, T-338) gets the literal's rules:
      // a stream passes (T-318), a `/proc` write is refused and a `/proc` read is only a read (T-316).
      // A `mv` destination that is a link to a folder is followed: the moved entries land in the link's target, as
      // with a trailing `/` (T-1593, spec PM-05). A link to a file is replaced itself, so it keeps the entry exemption.
      const full = resolveShellPath(literal, "full");
      const intoLinkedFolder = full !== target && moveDestinations.has(literal) && isExistingDirectory(full);
      if (full !== target && (intoLinkedFolder || !entryRemovals.has(literal)) && !isProcessStreamPath(full)) {
        const linkProc = isProcPath(full);
        if (linkProc && written) return { hard: true, rule: "shell-proc-write", path: full, literal };
        const linkHard = judge(
          full,
          literal,
          written,
          intoLinkedFolder || followingRemovals.has(literal),
          followingRemovals.has(literal) && sourceRemovals.has(literal),
          linkProc,
        );
        if (linkHard) return { ...linkHard, literal };
      }
      return undefined;
    }

    /**
     * Tier of one path shape under the command's mode: a hard result, or `undefined` after recording any ask.
     * `written` marks a clear write target, whose hard write rule is checked before anything else. `clear` marks
     * a removal or move operand: a write the command names, not one guessed from its first word. `takenAway` marks one
     * that is removed or moved from its place — judged as a `delete`, so a folder holding a write carve-out is refused.
     *
     * A write that is only guessed (`basis: "presumed"`, spec PM-08) on a path already approved for reading is
     * not asked (T-1233, user decision 2026-11-12): the command runs, and if it does write, the kernel refuses it
     * because no write grant opened the path — the notice for that goes with the verdict. Asking again would make
     * the read-only answer pointless, and a lasting write grant is exactly what PM-08 withholds from a guess.
     */
    function judge(
      target: string,
      literal: string,
      written: boolean,
      clear: boolean,
      takenAway: boolean,
      procRead = false,
    ): Omit<HardHit, "literal"> | undefined {
      if (written) {
        const write = decidePathTier({ path: target, mode: "write" }, sandbox, view, SHELL_OPENER);
        if (write.tier === "hard") return { hard: true, rule: write.rule, path: target };
        // A clear write target that needs approval asks for a write whatever the command's mode: `ls 2>/o/x`
        // is guessed as a read, and a read grant would not let the redirect succeed (T-200, PM-07). Only the
        // read-deny check below can still refuse it, so it runs first.
        if (write.tier === "ask") {
          const read = decidePathTier({ path: target, mode: "read" }, sandbox, view, SHELL_OPENER);
          if (read.tier === "hard") return { hard: true, rule: read.rule, path: target };
          asks.push({ path: target, mode: "write" });
          return undefined;
        }
      }
      // Read deny (sealed and credential paths) is checked regardless of the command's mode —
      // `cp ~/.ssh/id_rsa .` is presumed a write, but what it touches is a read of a sealed zone.
      const read = decidePathTier({ path: target, mode: "read" }, sandbox, view, SHELL_OPENER);
      if (read.tier === "hard") return { hard: true, rule: read.rule, path: target };
      if (mode === "write" && !procRead) {
        const write = decidePathTier({ path: target, mode: takenAway ? "delete" : "write" }, sandbox, view, SHELL_OPENER);
        if (write.tier === "hard") return { hard: true, rule: write.rule, path: target };
        if (write.tier === "ask" && !programs.has(literal)) {
          if (!clear && read.tier === "free" && read.rule === "grant") {
            if (!readOnly.includes(literal)) readOnly.push(literal);
          } else {
            asks.push({ path: target, mode: "write", ...(clear ? {} : { basis: "presumed" as const }) });
          }
        }
      } else if (read.tier === "ask" && !programs.has(literal)) {
        asks.push({ path: target, mode: "read" });
      }
      return undefined;
    }
  }

  /** The `targets` log field; empty without a home to collapse against (the full path is not logged instead). */
  private targetsField(paths: readonly string[]): { targets?: string[] } {
    return this.homeDir ? { targets: pathsForLog(paths, this.homeDir) } : {};
  }

  /**
   * Outside-path approval — the **same** approval request as file tools (spec PM-05). If there is no
   * approval function, the session has no approval surface.
   *
   * Write paths approved "once" are carried in the result — the executor runs only that command under
   * the extended profile (D-B7). Session and permanent grants are already recorded; the executor sees
   * the changed boundary at the next shell acquisition and restarts the shell with the new profile.
   *
   * Every refusal here is of an outside path that needed approval, so it carries `rule: "outside"`.
   */
  private async askForPaths(
    command: string,
    context: ChannelContext,
    asks: readonly ApprovalAccess[],
  ): Promise<{ result: PermissionResult; readOnly: boolean }> {
    const plain = (result: PermissionResult): { result: PermissionResult; readOnly: boolean } => ({ result, readOnly: false });
    if (context.pathGrants?.degraded) {
      this.logger?.info("bash.permission.denied", {
        reason: "grants-unreadable",
        sessionKey: context.sessionKey,
        ...this.targetsField(asks.map((a) => a.path)),
      });
      return plain({ verdict: "deny", reason: APPROVAL_DENY_REASON.degraded, rule: "outside" });
    }
    if (!context.requestPathApproval) {
      this.logger?.info("bash.permission.denied", {
        reason: "no-surface",
        sessionKey: context.sessionKey,
        ...this.targetsField(asks.map((a) => a.path)),
      });
      return plain({ verdict: "deny", reason: APPROVAL_DENY_REASON.unavailable, rule: "outside", approval: "unavailable" });
    }
    let outcome;
    try {
      outcome = await context.requestPathApproval({ kind: "bash", toolName: "bash", accesses: asks, command });
    } catch {
      this.logger?.warn("bash.permission.denied", {
        reason: "approval threw — denying",
        ...this.targetsField(asks.map((a) => a.path)),
      });
      return plain({ verdict: "deny", reason: MODEL_COPY.deny.bashGate.approvalError, rule: "outside" });
    }
    if (!outcome.granted) {
      return plain({ verdict: "deny", reason: APPROVAL_DENY_REASON[outcome.reason], rule: "outside", approval: outcome.reason });
    }
    // A read-only answer (spec PM-08) recorded every path as a read: no write runs under the one-shot profile, even
    // when recording fell back to once.
    if (outcome.readOnly === true) return { result: { verdict: "allow" }, readOnly: true };
    if (outcome.scope === "once") {
      const writes = asks.filter((a) => a.mode !== "read").map((a) => a.path);
      return plain(writes.length > 0 ? { verdict: "allow", oneShotWritePaths: writes } : { verdict: "allow" });
    }
    return plain({ verdict: "allow" });
  }
}
