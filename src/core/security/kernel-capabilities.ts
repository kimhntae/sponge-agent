/**
 * core/security/kernel-capabilities.ts
 *
 * What each kernel backend can and cannot do — one declaration, facts only (T-1742). Every column is something
 * measured or read off the backend's mechanism; none says what sponge does about it. The judgments stay where they
 * are, because they change for other reasons:
 * - which hard rules a real run leaves to the kernel, and how a failed command's output is read as a refusal —
 *   the bash gate (`adapters/tools/bash/permission-gate.ts`)
 * - which folder an approval window may offer, and which single path can be granted — `approval-folder.ts`
 * - whether a narrowed shell gets the network — `trust-capabilities.ts` (`shellHasNetwork`)
 * - whether Claude Code's own sandbox gets its settings — the claudecode provider (`claudeSandboxSkipReason`)
 * - what a translator refuses to build — `bwrap-plan.ts`
 * - which protections have no layer but the command string reading on a backend — `protection-ledger.ts` (the only
 *   reader of `privilegeRaise` and `diskNodeWrite`)
 *
 * The `Record` key makes a new backend a compile error until every column has an answer for it — no backend gains
 * or loses a capability silently. What a translator adds on its own (the unix-socket filter, Seatbelt's `stat`
 * allowance, bubblewrap's device list) is not here: with two backends and different mechanisms there is little to
 * share (V5.4).
 */
import type { PathTierRule } from "../../contracts/security/path-tier.js";
import type { SandboxBackend } from "../../contracts/security/sandbox.js";

export type KernelCapabilities = {
  /**
   * The hard rules this kernel refuses by itself, measured (T-1109, user decisions 2 to 5, 2026-11-08). Both
   * backends refuse what the seal and carve-out lists name, because they read the same `SandboxSpec` the tier reads
   * (`deferred-kernel`, `bwrap-kernel`, `grant-kernel`, `seatbelt-kernel` tests). Moving or removing a folder that
   * holds a seal (`write-covers-sealed`) is refused by both too (`guess-advisory-kernel.test.ts` CS-1 and CS-2,
   * measured on bubblewrap 2026-11-17 as root and as an ordinary user). Moving a folder that holds a write carve-out
   * (`write-covers-carved-out`) is refused because both translators pin it (`holder-pins.ts`,
   * `holder-pin-kernel.test.ts`); removing it leaves the carve-out and fails. `shell-proc-write` holds on macOS only:
   * there `/proc` lies outside every write root (PW-0), but a bubblewrap shell can still write some of its own
   * `/proc/self` entries (PW-1). `third-party-outside` holds on neither: the kernel does not refuse reads outside
   * the home.
   */
  readonly enforcedRules: ReadonlySet<PathTierRule>;
  /**
   * How this kernel words a refusal (T-1223). `any` is the refusal of every enforced rule: Seatbelt refuses by path
   * rule (`Operation not permitted`), bubblewrap writes onto a read-only mount (`Read-only file system`).
   * `sealedRead` is how a sealed read looks, or `undefined` when it looks like `any`: bubblewrap shows a sealed file
   * as absent and a sealed folder as unreadable — also the words of an ordinary missing file. A move of a folder
   * that holds a seal can end in those same words on bubblewrap: the project folder is its own mount, so `mv` into
   * it copies and then deletes, and the copy stops at the sealed folder it cannot read
   * (`mv: cannot access '<folder>/<seal>': Permission denied`, measured 2026-11-17).
   * `pinnedFolder` is how moving a pinned folder looks when it differs from `any`: bubblewrap pins by a mount of its
   * own, and the rename of a mount point under a writable folder ends in EBUSY (measured, T-879) — also the words of
   * an ordinary busy mount.
   */
  readonly refusalText: {
    readonly any: RegExp;
    readonly sealedRead: RegExp | undefined;
    readonly pinnedFolder: RegExp | undefined;
  };
  /**
   * A folder that directly holds a file rule is rebuilt, and a rebuilt folder takes no new entries (PM-07,
   * T-026 D12).
   */
  readonly rebuildsFileRuleFolders: boolean;
  /**
   * Only existing paths are mounted, so a rule on a path that does not exist yet cannot be realized until it
   * exists (PM-05 accepted limit, T-026 D11).
   */
  readonly mountsOnlyExisting: boolean;
  /**
   * A narrowed read (`SandboxSpec.narrowRead`) was measured to hold on the real kernel: the home denied, only tool
   * folders and the session's own work reopened. macOS was measured in run T-1162 stage A, Linux bubblewrap in run
   * T-1166 (tools ran, personal data stayed hidden, root and uid 1000 alike; opened by T-1178). A backend added
   * later starts at `false` until its narrowing is measured.
   */
  readonly narrowReadMeasured: boolean;
  /**
   * Claude Code's own sandbox on this platform refuses to start without `socat` (Linux, 2026-11-23, T-176 F-2).
   */
  readonly claudeCodeSandboxNeedsSocat: boolean;
  /**
   * The "entry cannot be removed or renamed" rule (`SandboxSpec.denyUnlinkPaths`) can be placed on a file, not
   * only on a folder. Seatbelt matches the entry by path (`deny file-write-unlink (literal …)`), files included.
   * bubblewrap pins an entry by giving it a mount of its own, and a file's own mount rebuilds its folder, which then
   * takes no new entries — so the bubblewrap translator pins folders only and refuses to build a plan with a file
   * pin (`bwrap-plan.ts` pass 1).
   */
  readonly unlinkDenyOnFiles: boolean;
  /**
   * How this kernel keeps a shell from raising its privileges, or `undefined` while it is not measured (T-1770).
   * Seatbelt refused to run the two setuid programs tried, `/usr/bin/sudo -V` and `/bin/ps` (exit code 126, bypass
   * on or off for `sudo`, off for `ps`; macOS, 2026-11-30). bubblewrap runs the shell with `NoNewPrivs` 1 and
   * `CapEff` 0, and `sudo -V` failed there (bypass off; 2026-11-30, the same as root and as uid 1000 — uid 1000 only
   * while `/dev/net/tun` was 0666, without which the sandbox does not start). Not run: `doas`, and a `sudo` that
   * authenticates.
   */
  readonly privilegeRaise: "exec-refused" | "no-new-privileges" | undefined;
  /**
   * How this kernel keeps a shell from writing to a disk device node **with bypass off and no approval covering the
   * node**, or `undefined` while it is not measured (T-1770). Nothing was opened or written on either system.
   * macOS, 2026-11-30: the two nodes of a throwaway disk image answered writable to `test -w` outside the sandbox and
   * not writable inside it — an access check, on those two nodes only. Linux, 2026-11-30: the sandbox's `/dev` holds
   * no disk node, as root and as uid 1000 (under the same `/dev/net/tun` condition as above).
   */
  readonly diskNodeWrite: "write-refused" | "node-absent" | undefined;
};

/** The hard rules both backends refuse because both read the same `SandboxSpec` lists (see `enforcedRules`). */
const ENFORCED_BY_BOTH: readonly PathTierRule[] = [
  "read-denied",
  "read-personal",
  "write-sealed",
  "write-carved-out",
  "write-instruction",
  "write-personal",
  "write-user-skills",
  "write-shared-other",
  "third-party-shared",
  "write-covers-sealed",
  "write-covers-carved-out",
];

export const KERNEL_CAPABILITIES: Readonly<Record<SandboxBackend, KernelCapabilities>> = {
  "macos-seatbelt": {
    enforcedRules: new Set<PathTierRule>([...ENFORCED_BY_BOTH, "shell-proc-write"]),
    refusalText: { any: /Operation not permitted|Read-only file system/, sealedRead: undefined, pinnedFolder: undefined },
    rebuildsFileRuleFolders: false,
    mountsOnlyExisting: false,
    narrowReadMeasured: true,
    claudeCodeSandboxNeedsSocat: false,
    unlinkDenyOnFiles: true,
    privilegeRaise: "exec-refused",
    diskNodeWrite: "write-refused",
  },
  "linux-bwrap": {
    enforcedRules: new Set<PathTierRule>(ENFORCED_BY_BOTH),
    refusalText: {
      any: /Operation not permitted|Read-only file system/,
      sealedRead: /No such file or directory|Permission denied/,
      pinnedFolder: /Device or resource busy/,
    },
    rebuildsFileRuleFolders: true,
    mountsOnlyExisting: true,
    narrowReadMeasured: true,
    claudeCodeSandboxNeedsSocat: true,
    unlinkDenyOnFiles: false,
    privilegeRaise: "no-new-privileges",
    diskNodeWrite: "node-absent",
  },
};

const BACKEND_LIST = ["macos-seatbelt", "linux-bwrap"] as const satisfies readonly SandboxBackend[];
/** Compiles only while `BACKEND_LIST` names every backend. */
const BACKEND_LIST_COMPLETE: [Exclude<SandboxBackend, (typeof BACKEND_LIST)[number]>] extends [never] ? true : never = true;

/** Every backend, in declaration order — for values derived from a column (`NARROW_READ_MEASURED`). */
export const SANDBOX_BACKENDS: readonly SandboxBackend[] = BACKEND_LIST_COMPLETE ? BACKEND_LIST : [];
