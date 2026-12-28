/**
 * core/security/protection-ledger.ts
 *
 * Which layer keeps each protection — one declaration, data only (T-1743, user decision 2026-11-29). A protection is
 * "what, from which action": a sealed read, a write outside the home, removing the project skeleton. Its layers:
 *   - **file tool** — the verdict a file tool's call goes through (`decidePathTier`, `decideDeleteTarget`);
 *   - **kernel** — the sandbox kernel the shell runs under, per backend. Not written here: a kernel layer names the
 *     fact it rests on and `KERNEL_CAPABILITIES` (`kernel-capabilities.ts`) answers it per backend — a hard rule
 *     (`enforcedRules`), an entry pin (`denyUnlinkPaths`, on a file only where `unlinkDenyOnFiles`), the write
 *     roots (`writePaths`, which both backends read), or a measured fact whose column says how each backend does it
 *     (`kernel-fact`, T-1770 — an unmeasured backend has no value there and the layer does not hold on it);
 *   - **after the command** — a check that looks at the result, not the command, and puts it back
 *     (`skeleton-restore.ts`, T-1741; `write-guard-recorder.ts`, T-1748);
 *   - **on load** — a check where the file is read for use: bad content stays on disk but is not used;
 *   - **command string reading** — a check that reads the command text before it runs (the bash gate,
 *     `classifySkeletonRemoval`, `findCriticalRemoval`). The shell is an open language, so this layer is a guess:
 *     what it misses is closed as a limit (`shell-command-reading.ts`, "What the string reading covers").
 *
 * The rule the test holds (`test/core/security/protection-ledger.test.ts`): on a shell, every protection has a
 * layer other than the string reading on every backend (`stringOnlyBackends` is empty), or the protection says why
 * not in `stringOnly` — the reason and the decision that left it so. The set found and the set declared must be
 * equal both ways: a new protection with only the string reading fails, and so does an exception a new layer has made
 * stale. Rejected: a list inside the test (as `ambient-state.test.ts` keeps one) — this is security knowledge that the
 * source headers point to, not a test's allowance; writing the kernel facts per backend here — they would be a
 * second copy of `KERNEL_CAPABILITIES` (V2.2).
 *
 * ## Every pre-check is bound to the ledger (T-1770, user decision 2026-11-30)
 *
 * The rule above only sees the rows that are here, so a new pre-check that reads nothing but the command string used
 * to pass it. Each entry of `PRE_CHECKS` (`app/security/tool-policy-engine.ts`) therefore carries a
 * `PreCheckLedgerLink`: the rows it keeps, or why it is not a protection. The field is required by the type, and
 * `checkPreCheckLinks` finds an empty or unknown link. The names of the pre-checks stay in that list only. What is
 * not checked is whether a linked row is the right one for the pre-check.
 *
 * The dangerous-command pre-check (`elevated-exec-policy.ts`) is split by effect (D62): the kernel layer is written
 * only where it was measured, the rest are exceptions. Its rows are about what a **shell** does, so their `fileTool`
 * is `"none"`; a write outside the home that nothing approved or opened is `outside-write`'s. The repo docs the
 * injection check also watches (`CLAUDE.md`, `AGENTS.md`) are `repo-doc-content` (T-1803, user decision D18
 * 2026-12-03). No run of sponge's own was found to take them as instructions; they are watched for other coding
 * tools the user may use in the same folder — the reason is kept once, at `REPO_DOC_RE` in
 * `core/projects/write-guard.ts`. On a shell only the string reading watches them, so the row is an exception.
 *
 * ## Layer sources
 *
 * A non-kernel layer names the module and the exported symbol that carry it, so a rename fails the test. The ledger
 * does not prove that the symbol refuses what the row says — the behaviour tests of each module do.
 *
 * Scope: a sandboxed run. With isolation off there is no kernel layer at all; that is the user's setting, not a
 * protection this ledger tracks. No code in `src/` reads its values (the engine takes only the link type): it only
 * describes, and the verdicts stay where they are.
 */
import type { PathTierRule } from "../../contracts/security/path-tier.js";
import type { SandboxBackend } from "../../contracts/security/sandbox.js";
import { KERNEL_CAPABILITIES, SANDBOX_BACKENDS } from "./kernel-capabilities.js";

/** The path tier rules that decide `free` or `ask` — not a refusal, so not a protection of their own. */
type OpenPathRule = "home" | "grant" | "temp-zone" | "shared-read" | "shared-own" | "bypass" | "outside";

/** The hard path tier rules: each refuses something, so each has a ledger row (a new one is a compile error). */
export type GuardedPathRule = Exclude<PathTierRule, OpenPathRule>;

/** Where a non-kernel layer lives: a module under `src/` and a name it exports. */
export type LayerSource = { readonly module: string; readonly symbol: string };

export type ShellLayer =
  | { readonly layer: "kernel-rule"; readonly rule: PathTierRule }
  | { readonly layer: "kernel-pin"; readonly target: "folder" | "file" }
  | { readonly layer: "kernel-write-roots" }
  | { readonly layer: "kernel-fact"; readonly fact: "privilegeRaise" | "diskNodeWrite" }
  | ({ readonly layer: "after-command" } & LayerSource)
  | ({ readonly layer: "on-load" } & LayerSource)
  | ({ readonly layer: "string-reading" } & LayerSource);

/** Why a protection is left to the string reading on some backends, and who decided it. */
export type StringOnlyException = {
  readonly backends: readonly SandboxBackend[];
  readonly reason: string;
  readonly decision: string;
};

export type Protection = {
  readonly what: string;
  /** The file tools' verdict that refuses it, or `"none"` when no file tool can do it. */
  readonly fileTool: LayerSource | "none";
  /** The layers on a shell command, or `"unreachable"` when a shell cannot reach it. */
  readonly shell: readonly ShellLayer[] | "unreachable";
  readonly stringOnly?: StringOnlyException;
};

const PATH_TIER: LayerSource = { module: "core/security/path-tier.ts", symbol: "decidePathTier" };
const DELETE_GUARD: LayerSource = { module: "core/security/delete-guard.ts", symbol: "decideDeleteTarget" };
const BASH_GATE: LayerSource = { module: "adapters/tools/bash/permission-gate.ts", symbol: "BashPermissionGate" };
const CRITICAL_REMOVAL: LayerSource = { module: "core/security/critical-removal.ts", symbol: "findCriticalRemoval" };
const SKELETON_READING: LayerSource = { module: "core/projects/workspace-rules.ts", symbol: "classifySkeletonRemoval" };
const SKELETON_RESTORE: LayerSource = { module: "core/projects/skeleton-restore.ts", symbol: "planSkeletonRestore" };
const ELEVATED_EXEC: LayerSource = {
  module: "app/security/policies/elevated-exec-policy.ts",
  symbol: "ElevatedExecPolicy",
};
const INJECTION_WRITE: LayerSource = {
  module: "app/security/injection-write-policy.ts",
  symbol: "InjectionWritePolicy",
};
const WRITE_WATCH: LayerSource = {
  module: "app/projects/write-guard-recorder.ts",
  symbol: "createWriteGuardRecorder",
};
const SKILL_CONTENT_GATE: LayerSource = { module: "core/skills/content-gate.ts", symbol: "evaluateSkillContent" };

/** A hard path rule judged by the file tools and the bash gate, and on a shell by the kernel where it enforces it. */
function pathRule(rule: GuardedPathRule, what: string, stringOnly?: StringOnlyException): Protection {
  return {
    what,
    fileTool: PATH_TIER,
    shell: [{ layer: "kernel-rule", rule }, { layer: "string-reading", ...BASH_GATE }],
    ...(stringOnly === undefined ? {} : { stringOnly }),
  };
}

/**
 * What the dangerous-command pre-check refuses and no measured kernel layer keeps: the string reading alone, on both
 * backends. `decision` is the user decision of 2026-11-30 that accepted it.
 */
function dangerousCommandException(what: string, decision: string, reason: string): Protection {
  return {
    what,
    fileTool: "none",
    shell: [{ layer: "string-reading", ...ELEVATED_EXEC }],
    stringOnly: {
      backends: ["macos-seatbelt", "linux-bwrap"],
      reason,
      decision: `T-1770 user decision ${decision} (2026-11-30)`,
    },
  };
}

/** The hard path tier rules (`contracts/security/path-tier.ts` describes each). */
export const PATH_RULE_PROTECTIONS: Readonly<Record<GuardedPathRule, Protection>> = {
  "read-denied": pathRule("read-denied", "reading the sealed zone and credentials"),
  "read-personal": pathRule("read-personal", "reading personal memory in a session that may not"),
  "write-sealed": pathRule("write-sealed", "writing inside the sealed zone"),
  "write-covers-sealed": pathRule("write-covers-sealed", "writing a folder that holds the sealed zone"),
  "write-covers-carved-out": pathRule(
    "write-covers-carved-out",
    "deleting or moving a folder that holds the guide, the bundled skills or sponge's own files",
  ),
  "write-carved-out": pathRule("write-carved-out", "writing sponge's config, state, hooks, guide and bundled skills, or the caches in the temporary folder that the user's own tools run"),
  "write-instruction": pathRule("write-instruction", "writing instruction files in a session that may not"),
  "write-personal": pathRule("write-personal", "writing personal memory in a session that may not"),
  "write-user-skills": pathRule("write-user-skills", "writing the user skills folder"),
  "write-shared-other": pathRule("write-shared-other", "writing another project's part of the shared zone"),
  "third-party-shared": pathRule("third-party-shared", "touching the shared zone from a third-party session"),
  "third-party-outside": pathRule("third-party-outside", "reading outside the home from a third-party session", {
    backends: ["macos-seatbelt", "linux-bwrap"],
    reason:
      "Neither kernel refuses a read outside the home; narrowing the read is a measured axis of its own " +
      "(`narrowReadMeasured`), not this rule. A third-party session has nobody to approve those reads, so the gate " +
      "refuses them from the command string.",
    decision: "T-1109 user decision 4 (2026-11-08); kept as an exception by the T-1743 spec (user, 2026-11-29)",
  }),
  "shell-proc-write": {
    what: "a shell writing its own /proc entries",
    // File tools see the Gateway's process there, which `gateway-process-path` refuses.
    fileTool: "none",
    shell: [
      { layer: "kernel-rule", rule: "shell-proc-write" },
      { layer: "string-reading", ...BASH_GATE },
    ],
    stringOnly: {
      backends: ["linux-bwrap"],
      reason:
        "A bubblewrap shell can still write some of its own /proc/self entries (PW-1); on macOS /proc lies outside " +
        "every write root (PW-0). The gate refuses the write from the command string on Linux.",
      decision: "T-1109 user decision 5 (2026-11-08); kept as an exception by the T-1743 spec (user, 2026-11-29)",
    },
  },
  "gateway-process-path": {
    what: "a file tool opening the Gateway's own process paths",
    fileTool: PATH_TIER,
    // A shell sees its own process there, never the Gateway's.
    shell: "unreachable",
  },
  "unnamed-path": {
    what: "writing to, or opening a sealed file through, a macOS path that does not tell its ordinary name",
    fileTool: PATH_TIER,
    // Seatbelt judges the file the path opens, whatever name the command used (measured 2026-12-15, T-2064): a sealed
    // file stays refused by the seal rules' own rows, and a write needs a write root. Only a read of an unsealed file
    // is left to the gate's reading of the name, like every read outside the home (PM-12).
    shell: [{ layer: "kernel-write-roots" }, { layer: "string-reading", ...BASH_GATE }],
  },
};

export type OtherProtectionId =
  | "outside-write"
  | "critical-removal"
  | "critical-removal-granted"
  | "home-removal"
  | "temp-zone-root-removal"
  | "skeleton-removal"
  | "archive-content-deletion"
  | "managed-file-content"
  | "skill-file-content"
  | "repo-doc-content"
  | "web-address-after-web-text"
  | "privilege-raise"
  | "disk-device-write"
  | "disk-device-write-opened"
  | "writable-area-command"
  | "download-and-run"
  | "fork-bomb"
  | "format-or-shutdown";

/** Protections that are not one path tier rule. */
export const OTHER_PROTECTIONS: Readonly<Record<OtherProtectionId, Protection>> = {
  "outside-write": {
    what: "writing outside the home and the approved paths without approval (PM-04)",
    fileTool: PATH_TIER,
    shell: [{ layer: "kernel-write-roots" }, { layer: "string-reading", ...BASH_GATE }],
  },
  "critical-removal": {
    what: "removing or moving a critical path (/, its children, the user home and its children) outside the write roots",
    fileTool: DELETE_GUARD,
    shell: [{ layer: "kernel-write-roots" }, { layer: "string-reading", ...CRITICAL_REMOVAL }],
  },
  "critical-removal-granted": {
    what: "removing a critical path that an approved write folder covers (`~/Documents` approved as a folder)",
    fileTool: DELETE_GUARD,
    // `SandboxSpec.denyUnlinkRoots`, set in every session (T-1753): Seatbelt pins each root and its direct
    // children by path, bubblewrap gives each writable critical folder a mount of its own — the folder pin
    // `KERNEL_CAPABILITIES` declares (`critical-unlink-kernel.test.ts` runs on both kernels; the Linux run is
    // TC-LNX-12).
    shell: [{ layer: "kernel-pin", target: "folder" }, { layer: "string-reading", ...CRITICAL_REMOVAL }],
  },
  "home-removal": {
    what: "removing or moving the project home itself",
    fileTool: DELETE_GUARD,
    shell: [{ layer: "kernel-pin", target: "folder" }],
  },
  "temp-zone-root-removal": {
    what: "removing or moving a temporary zone root without approval (PM-23)",
    fileTool: DELETE_GUARD,
    shell: [{ layer: "kernel-pin", target: "folder" }, { layer: "string-reading", ...BASH_GATE }],
  },
  "skeleton-removal": {
    what: "deleting, moving or renaming the project skeleton (WM-03)",
    fileTool: DELETE_GUARD,
    shell: [
      { layer: "after-command", ...SKELETON_RESTORE },
      { layer: "string-reading", ...SKELETON_READING },
    ],
  },
  "archive-content-deletion": {
    what: "deleting a file inside archive/, or taking one out other than with move_file (T-1771)",
    fileTool: DELETE_GUARD,
    shell: [
      { layer: "after-command", ...SKELETON_RESTORE },
      { layer: "string-reading", ...SKELETON_READING },
    ],
  },
  "managed-file-content": {
    what: "leaving a high-severity injection in a managed file, or a STRUCTURE.md over its cap",
    fileTool: INJECTION_WRITE,
    // The watch does not run while the held skeleton names cannot be read. The managed-names pre-check refuses the
    // calls it sees touching a managed file then (T-1718).
    shell: [
      { layer: "after-command", ...WRITE_WATCH },
      { layer: "string-reading", ...INJECTION_WRITE },
    ],
  },
  "skill-file-content": {
    what: "using an active skill file that holds a high-severity injection",
    fileTool: INJECTION_WRITE,
    // The loader leaves such a skill out of the catalog; the file itself is not put back.
    shell: [
      { layer: "on-load", ...SKILL_CONTENT_GATE },
      { layer: "string-reading", ...INJECTION_WRITE },
    ],
  },
  "repo-doc-content": {
    what: "leaving a high-severity injection in a repository doc (CLAUDE.md, AGENTS.md)",
    fileTool: INJECTION_WRITE,
    shell: [{ layer: "string-reading", ...INJECTION_WRITE }],
    stringOnly: {
      backends: ["macos-seatbelt", "linux-bwrap"],
      reason:
        "The injection check reads the command words for CLAUDE.md or AGENTS.md before the command runs. No " +
        "after-command watch or kernel layer covers these files (`createWriteGuardRecorder` watches the managed " +
        "files only), so a script, an interpreter or a name built at run time writes them unseen. Why they are " +
        "watched at all is at `REPO_DOC_RE` (`core/projects/write-guard.ts`).",
      decision: "T-1803 user decision D18 (2026-12-03)",
    },
  },
  "web-address-after-web-text": {
    what: "a shell opening a web address that first appeared after web text was read, unasked",
    fileTool: "none",
    shell: [{ layer: "string-reading", module: "core/security/shell-web-addresses.ts", symbol: "shellWebAddresses" }],
    stringOnly: {
      backends: ["macos-seatbelt", "linux-bwrap"],
      reason:
        "The owner's shell has the network, and neither kernel sees which site a request is for, so this is an aid: " +
        "only an address written as it is in the command is asked about. Spec PM-33 sets what is identified; any other " +
        "request goes out unasked (PM-33, accepted limit). " +
        "`web_fetch` and schedules are asked by the same verdict on the address itself (`web-address-access.ts`).",
      decision:
        "T-2040 user decision, spec PM-33 (2026-12-14); T-2296 user decision (2026-12-25): an aid, and only a shape " +
        "inside what PM-33 identifies is a defect",
    },
  },
  "privilege-raise": {
    what: "a shell raising its privileges with a setuid program (sudo; doas is refused by the same check but was not run)",
    fileTool: "none",
    shell: [
      { layer: "kernel-fact", fact: "privilegeRaise" },
      { layer: "string-reading", ...ELEVATED_EXEC },
    ],
  },
  "disk-device-write": {
    what: "a shell writing to a disk device node, with bypass off and no approval covering the node",
    fileTool: "none",
    shell: [
      { layer: "kernel-fact", fact: "diskNodeWrite" },
      { layer: "string-reading", ...ELEVATED_EXEC },
    ],
  },
  "disk-device-write-opened": dangerousCommandException(
    "a shell writing to a disk device node, with bypass on or an approval covering the node",
    "D72",
    "On macOS (T-1778, 2026-11-30), `test -w` inside the sandbox answered writable for the `/dev/diskN` and " +
      "`/dev/rdiskN` nodes of one throwaway disk image, with bypass on, and with a write to the node approved once " +
      "or for the session. This is an access check: no node was opened or written. These were not measured: the " +
      "nodes of other disks, permanent and folder approvals, the persistent shell, and an approved device path on " +
      "Linux. On Linux a bypass session has no shell (PM-14).",
  ),
  "writable-area-command": dangerousCommandException(
    "a shell running rm with -r or -f, chmod with a 7 in its mode, or dd with if= where the session may write",
    "D71",
    "Neither kernel refused these where they were measured: with bypass off, `rm -rf`, `chmod 777` and `dd` took " +
      "effect in the home on both systems and in a temporary zone on macOS. These were not measured: a temporary " +
      "zone on Linux, approved paths on either system, and paths opened by bypass on macOS. On Linux a bypass " +
      "session has no shell (PM-14). A write outside the home that nothing approved, with bypass off, is " +
      "`outside-write`'s.",
  ),
  "download-and-run": dangerousCommandException(
    "a shell piping a download into a shell (curl or wget into sh)",
    "D62",
    "Both kernels let the piped script run; only its write outside the home was refused, which is `outside-write`'s. " +
      "It was tried with a local file (`curl file://… | sh`, bypass off): a download over the network was not " +
      "measured, nor was `wget`.",
  ),
  "fork-bomb": dangerousCommandException(
    "a shell running a fork bomb",
    "D62",
    "A fork bomb was not run. Only the process limit was read (`ulimit -u`): it is the same inside and outside the " +
      "sandbox on both systems, and whether it would stop one is not known.",
  ),
  "format-or-shutdown": dangerousCommandException(
    "a shell running mkfs, shutdown, reboot, halt or poweroff",
    "D67",
    "`mkfs` and the `shutdown` family were not run on either system, so no kernel layer is claimed for them.",
  ),
};

/** Whether a non-string shell layer holds on `backend`, read off `KERNEL_CAPABILITIES` for the kernel layers. */
export function layerHoldsOn(layer: ShellLayer, backend: SandboxBackend): boolean {
  switch (layer.layer) {
    case "kernel-rule":
      return KERNEL_CAPABILITIES[backend].enforcedRules.has(layer.rule);
    case "kernel-pin":
      return layer.target === "folder" || KERNEL_CAPABILITIES[backend].unlinkDenyOnFiles;
    case "kernel-fact":
      return KERNEL_CAPABILITIES[backend][layer.fact] !== undefined;
    case "kernel-write-roots":
    case "after-command":
    case "on-load":
      return true;
    case "string-reading":
      return false;
  }
}

/** The backends on which a shell reaches this protection and nothing but the string reading keeps it. */
export function stringOnlyBackends(protection: Protection): SandboxBackend[] {
  const layers = protection.shell;
  if (layers === "unreachable") return [];
  return SANDBOX_BACKENDS.filter((backend) => !layers.some((layer) => layerHoldsOn(layer, backend)));
}

/** Every row of the ledger, keyed by its rule or id. */
export const PROTECTIONS: Readonly<Record<GuardedPathRule | OtherProtectionId, Protection>> = {
  ...PATH_RULE_PROTECTIONS,
  ...OTHER_PROTECTIONS,
};

/** A ledger row, or `"path-rules"`: every row of `PATH_RULE_PROTECTIONS`, so the rules are not listed again. */
export type ProtectionRef = GuardedPathRule | OtherProtectionId | "path-rules";

/** What a pre-check keeps: the ledger rows, or why it is not a protection. Required on every pre-check. */
export type PreCheckLedgerLink =
  | { readonly protections: readonly [ProtectionRef, ...ProtectionRef[]] }
  | { readonly notProtection: string };

/**
 * The names of the pre-checks whose link is missing, empty or blank, or names a row that does not exist. Takes the
 * loose shape on purpose: the type already refuses most of these in `PRE_CHECKS`, and this check must be testable
 * with them.
 */
export function checkPreCheckLinks(
  links: readonly {
    readonly name: string;
    readonly ledger?: { readonly protections?: readonly string[]; readonly notProtection?: string };
  }[],
): string[] {
  const known = new Set<string>([...Object.keys(PROTECTIONS), "path-rules"]);
  return links
    .filter(({ ledger }) => {
      const rows = ledger?.protections;
      if (rows !== undefined) return rows.length === 0 || rows.some((row) => !known.has(row));
      return (ledger?.notProtection ?? "").trim() === "";
    })
    .map(({ name }) => name);
}

export type LedgerMismatch = {
  /** String-only on these backends with no exception for them. */
  readonly unexplained: readonly { readonly id: string; readonly backend: SandboxBackend }[];
  /** An exception for a backend on which another layer now holds. */
  readonly stale: readonly { readonly id: string; readonly backend: SandboxBackend }[];
};

/** Compares the string-only set with the declared exceptions, both ways. Empty lists mean the ledger holds. */
export function checkLedger(protections: Readonly<Record<string, Protection>>): LedgerMismatch {
  const unexplained: { id: string; backend: SandboxBackend }[] = [];
  const stale: { id: string; backend: SandboxBackend }[] = [];
  for (const [id, protection] of Object.entries(protections)) {
    const found = stringOnlyBackends(protection);
    const declared = protection.stringOnly?.backends ?? [];
    for (const backend of found) if (!declared.includes(backend)) unexplained.push({ id, backend });
    for (const backend of declared) if (!found.includes(backend)) stale.push({ id, backend });
  }
  return { unexplained, stale };
}
