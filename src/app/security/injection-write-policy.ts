/**
 * app/security/injection-write-policy.ts
 *
 * Rejects a write command to a watched file before execution if it carries a high-severity injection
 * signature (WS-2 pre-exec block — 02_architect_plan D3).
 *
 * - Watched files: managed files (PROJECT.md·todo.md·memory.md), active skill files, and repo docs
 *   (CLAUDE.md·AGENTS.md).
 * - Because it blocks execution itself, the file is never partially changed (atomicity NFR).
 * - A high-severity write that escapes this point, such as via heredoc, is covered by
 *   write-guard-recorder's post-hoc restore, a safety net.
 * - Low-severity signatures are allowed here to avoid false positives on command strings. For managed
 *   files, write-guard-recorder keeps such a write as a rollback candidate when the session ingested a
 *   low-severity tool result (WS-3 provenance) — the owner decides at their next 1:1 run.
 * - A moved file (`movedFile`) has no content to scan before it runs. Its destination is refused by the workspace
 *   rules when it is a watched file (`isWatchedWritePath`, the same targets as here), with a reason that says so.
 * - A managed name this project's user holds (an older project's own `STRUCTURE.md`, T-1424) is not watched:
 *   that entry is the user's (T-1431, the same answer the write watch gives). Only this home's held names are
 *   left out — the same name in another project, or with no held record, stays watched.
 */
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../contracts/security/tool-policy.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import {
  detectManagedFileTargetPath,
  detectSkillFileTargetPath,
  detectRepoDocTargetPath,
} from "../../core/projects/write-guard.js";
import {
  detectManagedFileTarget,
  detectSkillFileTarget,
  detectRepoDocTarget,
} from "../../core/security/project-path-command.js";
import { scanUntrustedContent } from "../../core/security/untrusted-content-scanner.js";
import { firstCommandWord } from "../../core/security/shell-mutation.js";
import { isHeldEntryPath } from "../../core/projects/skeleton-names.js";

/** Watched target file. `file` is a label for logs, so it holds a managed file name or a skill name. */
type WatchedTarget = { projectId: string; file: string };

/**
 * Whether this write touches a watched file — a managed file **or an active skill file**.
 *
 * Why skills were folded in (measured 2026-08-10): `write_file` and `bash` carrying a high-severity
 * injection signature were written as-is to an active SKILL.md. The same content was rejected when
 * aimed at PROJECT.md; the only difference was whether `MANAGED_FILE_RE` matched, and that gap
 * bypassed the whole approval gate.
 *
 * `SKILL_FILE_RE` matches **only the active tier**. Writes to `.pending` drafts are harmless
 * (the loader does not read them) and are the normal `skill_create` path, so blocking them here
 * would break the approval gate design itself.
 */
function watchedTarget(input: string, detect: WatchDetectors): WatchedTarget | null {
  const managed = detect.managed(input);
  if (managed) return { projectId: managed.projectId, file: managed.file };
  const skill = detect.skill(input);
  if (skill) return { projectId: skill.projectId, file: `skills/${skill.skillName}/SKILL.md` };
  // Repo docs (CLAUDE.md·AGENTS.md) are also watched: other coding tools the user runs in the same folder
  // may read them as instructions (the full reason is at `REPO_DOC_RE` in write-guard.ts).
  // The path yields no projectId, so logs use "repo".
  const repoDoc = detect.repoDoc(input);
  if (repoDoc) return { projectId: "repo", file: repoDoc.file };
  return null;
}

/** The three watch checks over one kind of input. */
type WatchDetectors = {
  readonly managed: (input: string) => { projectId: string; file: string } | null;
  readonly skill: (input: string) => { projectId: string; skillName: string } | null;
  readonly repoDoc: (input: string) => { file: string } | null;
};

/** A bash command, read into words by the shell lexer. */
const COMMAND_DETECTORS: WatchDetectors = {
  managed: detectManagedFileTarget,
  skill: detectSkillFileTarget,
  repoDoc: detectRepoDocTarget,
};

/** A file tool reports one path; it is never split into words (a path may hold a space). */
const PATH_DETECTORS: WatchDetectors = {
  managed: detectManagedFileTargetPath,
  skill: detectSkillFileTargetPath,
  repoDoc: detectRepoDocTargetPath,
};

/**
 * The detectors with this home's held entries left out of the managed-file check. Without held names they are
 * the shared detectors themselves. For a command, the held-aware path check runs on each word in the same order
 * `detectManagedFileTarget` reads them, so another managed file named later in the command is still found.
 */
function detectorsFor(context: PolicyContext): { command: WatchDetectors; path: WatchDetectors } {
  const grants = context.pathGrants;
  const held = grants?.heldSkeletonNames;
  if (grants === undefined || held === undefined) return { command: COMMAND_DETECTORS, path: PATH_DETECTORS };
  const managedPath = (input: string): { projectId: string; file: string } | null =>
    isHeldEntryPath(input, grants.home, held) ? null : detectManagedFileTargetPath(input);
  return {
    command: { ...COMMAND_DETECTORS, managed: (command) => firstCommandWord(command, managedPath) },
    path: { ...PATH_DETECTORS, managed: managedPath },
  };
}

/**
 * Whether the content a file tool writes to this path is scanned here. A moved file's content cannot be, so the
 * workspace rules refuse a move to such a path (`move-into-watched`) — one answer for both.
 */
export function isWatchedWritePath(absolutePath: string, context: PolicyContext): boolean {
  return watchedTarget(absolutePath, detectorsFor(context).path) !== null;
}

export class InjectionWritePolicy implements ToolPolicy {
  constructor(
    private readonly config?: InjectionScanConfig,
    private readonly logger?: StructuredLogger,
  ) {}

  check(context: PolicyContext): PolicyVerdict {
    if (this.config?.enabled === false) return "allow";
    const detectors = detectorsFor(context);
    if (context.toolName === "bash" && context.command) {
      return this.checkContent(context.command, watchedTarget(context.command, detectors.command));
    }
    return this.checkDeclaredWrites(context, detectors.path);
  }

  /**
   * Checks the write declarations of file tools (2026-08-09).
   *
   * Unlike bash, which scans the **command string**, file tools have the exact content to write in
   * their arguments, so the target is precise. False positives are structurally rare, and there is no
   * bypass surface such as heredoc. The `PathAccess` union forces `content` or `movedFile` to be declared, so
   * this check cannot be silently emptied.
   */
  private checkDeclaredWrites(context: PolicyContext, detectors: WatchDetectors): PolicyVerdict {
    for (const access of context.paths ?? []) {
      // A moved file: no content to scan (see the header).
      if (access.mode !== "write" || access.content === undefined) continue;
      const verdict = this.checkContent(access.content, watchedTarget(access.path, detectors));
      if (verdict === "deny") return "deny";
    }
    return "allow";
  }

  /**
   * Denies a write to a managed file when the signature is high. Low is allowed (to avoid false
   * positives; the post-hoc safety net catches those).
   * The log records only signature IDs, never the raw content or path.
   */
  private checkContent(content: string, target: WatchedTarget | null): PolicyVerdict {
    if (!target) return "allow";
    const scan = scanUntrustedContent(content);
    if (!scan.detected || scan.severity !== "high") return "allow";

    this.logger?.warn("security.injection.write_denied", {
      projectId: target.projectId,
      file: target.file,
      signatureIds: scan.findings.map((f) => f.signatureId),
    });
    return "deny";
  }
}
