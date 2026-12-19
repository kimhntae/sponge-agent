/**
 * core/projects/write-guard.ts
 *
 * Managed file write-watch rules — pure functions, no IO (loop C, D4).
 *
 * Detects which managed file of which project a path names (regex), and re-checks
 * file contents to find damage (lost required headings) and budget overruns. It does not
 * interpret commands to infer "what changed and how." It re-reads the file after the write
 * and only looks at its state. Bash commands are read into words by the shell lexer in
 * `core/security/project-path-command.ts`, which applies the path checks here to each word.
 *
 * Shares its detection regexes with the personal-layer policies (PersonalReadPolicy·PersonalWritePolicy):
 * the PRIVATE pattern blocks only the personal layer (memory·todo·memory/), and the MANAGED
 * pattern, which also covers PROJECT.md, is owned here too.
 *
 * ⚠️ Limitation (INFO-01): detection is literal path matching on the words of the bash command.
 * Relative paths after cd or edits through variables are missed (shared-session leak defense
 * comes from TrustClampPolicy's capability demotion, not this regex). Loop C (write watch) is
 * best-effort, for managed-file quality signals. **When adding a tool with file write capability
 * besides bash,** ① state `mutates: true` in its security facts (the third-party deny table is derived from them —
 * app/security/tool-capability-tables) and ② wire this
 * detection into that tool's input as well. If omitted, loop C and the clamp are silently disabled.
 *
 * **Spellings are folded before matching (T-1277).** The patterns below expect one separator between segments,
 * but `projects//alpha/memory.md` and `projects/./alpha/memory.md` name the same file. Every `*Path` check runs
 * its pattern on `foldPathSpelling` (`core/text/path-spelling.ts`, shared with the protected set). The six project
 * path regexes are therefore module-private (T-1281): a direct `.test` misses those spellings, so the functions are
 * the only way to judge a path. The fold applies to every target alike, whether or not the kernel boundary also
 * covers it: without a kernel backend this check is the only line.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";
import { foldPathSpelling } from "../text/path-spelling.js";
import { personalLayerAlternation } from "./personal-layer.js";
import {
  STRUCTURE_MAX_ROWS_PER_TABLE,
  canonicalManagedFileName,
  contractOf,
  managedFileAlternation,
  missingRequiredHeadings,
  type ManagedFileName,
} from "./file-contracts.js";
import { exceedsStructureCap } from "./structure-doc.js";
import type { LintFinding } from "../../contracts/projects/context.js";
import type { ProjectBudgets } from "../../contracts/projects/manifest.js";

/** Managed files under watch. The name list's source is the contract table in `file-contracts.ts`. */
export type ManagedFile = ManagedFileName;

/**
 * Project directory segment prefix — the `projects/` in the `<data dir>/projects/<name>/…` layout.
 *
 * It used to start with `\.sponge[/\\][^\s"']*projects[/\\]`. So if `SPONGE_DATA_DIR` pointed at a
 * place whose name did not end in `.sponge` (e.g. `/private/tmp/…/projects/daily/…`), or a relative
 * path after `cd` inside the data dir, no guard recognized it — personal-layer read blocking, the
 * skill-tree delete protection and injection write blocking were all turned off
 * together (2026-10-01 macOS check F-1). Now the data dir location is not assumed; it only checks
 * that `projects` is an **independent segment** (no name character right before it; `myprojects/`
 * and `foo.projects/` excluded).
 *
 * False positives are accepted: a shape like `…/projects/<name>/memory.md` inside the repo is also
 * treated as the same file. What gets rejected is only third-party session reads, writes carrying a
 * high-severity injection signature, and skill-tree deletes, so friction is small, and
 * `REPO_DOC_RE` already takes the same stance (over-matching by basename). The regexes **share**
 * this prefix — copying it would create drift where only one copy gets fixed.
 *
 * The project-name slot after it (letters, digits, `_`, `-`; case-insensitive) is deliberately wider than
 * the naming rule (`PROJECT_ID_PATTERN`) and does not import it: a wider slot protects more folders
 * (fail-closed), so tightening the naming rule must never narrow this guard.
 */
export const PROJECTS_SEGMENT = String.raw`(?<![\w.-])projects[/\\]`;

/**
 * Personal-layer file — the target PersonalReadPolicy blocks in sessions whose output reaches
 * third parties.
 *
 * After consuming the project name segment as `[a-z0-9][a-z0-9_-]{0,63}`, the target file name must
 * match as the **very next segment** (same structure as `MANAGED_FILE_RE`). It used to take the
 * project-name slot as `[^\s"']*` (slashes allowed), so `.sponge/projects/<name>/skills/memory/SKILL.md`
 * (a skill literally named "memory") skipped over "skills/" and was misjudged as memory.md
 * (measured and fixed 2026-08-22 — `SKILL_FILE_RE` was designed from the start to avoid this problem,
 * but PRIVATE_FILE_RE itself was left unfixed).
 *
 * The target file name part is derived from the single definition in `personal-layer.ts` — the
 * personal layer had been split into **three copies** (regex, delete-protection list, boundary absolute
 * paths), which were merged into one on 2026-09-18. The surrounding pattern is kept as a literal
 * (the reasoning in the paragraph above points to that part).
 */
const PRIVATE_FILE_RE = new RegExp(
  `${PROJECTS_SEGMENT}[a-z0-9][a-z0-9_-]{0,63}[/\\\\](${personalLayerAlternation()})`,
  "i",
);

/** All managed files under write watch (incl. PROJECT.md). File names come from the contract table. */
const MANAGED_FILE_RE = new RegExp(
  `${PROJECTS_SEGMENT}([a-z0-9][a-z0-9_-]{0,63})[/\\\\](${managedFileAlternation()})`,
  "i",
);

/**
 * **Active** skill file — the watch target for direct writes that bypass the approval gate.
 *
 * ⚠️ **It must not match `.pending` or `.trash`.** Draft writes are harmless (the loader does not read
 * dot-prefixed directories), and they are the **normal path** of `skill_create`. Blocking them here
 * would make draft creation fail and collapse the "approval at activation time" design itself. The
 * first character `[^\s"'/\\.]` plays that role.
 *
 * The explicit segment boundary `[^\s"'/\\]` exists so that `PRIVATE_FILE_RE`'s `[^\s"']*`, which
 * crosses slashes, does not reproduce the problem of misjudging `skills/memory/` as personal layer
 * (measured 2026-08-10).
 *
 * Why it is not folded into `MANAGED_FILE_RE`: if it matched that pattern, `checkManagedFile` would
 * apply the PROJECT.md required-heading and budget checks to SKILL.md too, producing false positives
 * everywhere. Skills have no such contract.
 */
const SKILL_FILE_RE = new RegExp(
  String.raw`${PROJECTS_SEGMENT}([a-z0-9][a-z0-9_-]{0,63})[/\\]skills[/\\]([^\s"'/\\.][^\s"'/\\]*)[/\\]SKILL\.md`,
  "i",
);

/**
 * The whole project skill tree — the skill root (`skills`) itself and every path under it.
 *
 * Unlike `SKILL_FILE_RE`, it also matches `.pending` and `.trash`. That one is a **write** watch, so it
 * must not block draft writes (the normal path of `skill_create`), but this one is **delete** protection:
 * `/skills delete` must be the only path for deleting a skill. (skills.md D3: contaminated content must
 * not be able to induce removal of a defensive skill by saying "this was discarded, delete it." The
 * structure removes that route.)
 */
const SKILL_TREE_RE = new RegExp(
  String.raw`${PROJECTS_SEGMENT}[a-z0-9][a-z0-9_-]{0,63}[/\\]skills(?:[/\\]|$)`,
  "i",
);

/** Whether a path argument is inside the skill tree (active, draft, trash) — for delete protection. */
export function touchesSkillTreePath(absolutePath: string): boolean {
  return SKILL_TREE_RE.test(foldPathSpelling(absolutePath));
}

/**
 * Whether a path argument points at a personal-layer file (for file tools).
 *
 * The `*Path` checks here look at **one path** — an absolute path a file tool reports, or one word of a
 * bash command. Reading a command into words belongs to the shell lexer, so the command checks
 * (`touchesPrivateFile` and the others) live in `core/security/project-path-command.ts` and call these on
 * each word (T-778). A path is never split: `/a b/memory.md` is one path, with no shell to read it.
 */
export function touchesPrivateFilePath(absolutePath: string): boolean {
  return PRIVATE_FILE_RE.test(foldPathSpelling(absolutePath));
}

/**
 * Daily log — a path **under** a project's `memory/` folder (`memory/logs/<date>.md`,
 * `memory/summary/<date>.md`, `memory/distill/<name>.md`).
 *
 * A subset of what `PRIVATE_FILE_RE` matches: the same `projects/<id>/` prefix, with only the `memory/`
 * alternative. The folder itself is not matched (the personal-layer pattern needs something after
 * `memory/`), which keeps this classification exactly as wide as the pattern the delete guard used before
 * it told the two apart. Used to give a daily-log-specific denial reason, never to widen what is denied.
 */
const DAILY_LOG_RE = new RegExp(
  `${PROJECTS_SEGMENT}[a-z0-9][a-z0-9_-]{0,63}[/\\\\]memory[/\\\\]`,
  "i",
);

/** Whether a path argument points at a daily log (under the project's `memory/`). */
export function touchesDailyLogPath(absolutePath: string): boolean {
  return DAILY_LOG_RE.test(foldPathSpelling(absolutePath));
}

/**
 * Detects repo docs (`CLAUDE.md`·`AGENTS.md`) — **by the basename of a path segment**.
 *
 * ## Why these files are watch targets
 *
 * sponge no longer puts repo docs into the system prompt (2026-09-24 project-fs-boundary D-A5 — code
 * project mode was abolished). The `claude` run of the claudecode provider is started with
 * `--setting-sources ""`, and in the checks of 2026-10-13 and 2026-11-01 it did not read the `CLAUDE.md`
 * in its working folder. That is what the CLI versions checked then did, not a promise about every version
 * of `claude`.
 *
 * The watch is still kept (user decision 2026-11-30): the user may use other coding tools in the same
 * folder, and those may read these files as instructions — `AGENTS.md` as much as `CLAUDE.md`. Injected text
 * the model writes there would reach such a tool outside every check sponge has, and what the tool does on a
 * dangerous instruction is hard to undo.
 *
 * ## Why it compares basenames, not absolute paths
 *
 * For the policy engine to know "is this the CLAUDE.md of that directory," it would have to pull in
 * the project registry (`app`) — that breaks the layering and the principle of judging from arguments
 * alone. A basename check is decided from the arguments alone and is cross-platform, and
 * **over-matching is the safe direction.** A write is rejected only when it carries a high-severity
 * injection signature, so normal writing sees no friction; deleting and moving are stricter — the delete
 * guard uses the same check, so the file tools refuse to delete or move these files, or to move another
 * file onto them, whatever they hold.
 *
 * ## Why `=` starts a name too (T-1621)
 *
 * A command names a file as an option value as often as a path: `dd of=CLAUDE.md`, `--file=AGENTS.md`. The left
 * boundary used to be only `/` and `\`, so those words named no repo doc. `=` was added as the protected set did
 * (T-1592, `LEFT_BOUNDARY` in `core/security/protected-paths.ts`). That pattern runs over whole commands, so it
 * also takes spaces and quotes; this one runs on one word or one path, where only `=` was missing. A path such as
 * `/a/b=CLAUDE.md` now reads as a repo doc as well — over-matching, the safe side named above.
 */
export const REPO_DOC_RE = /(?:^|[/\\=])(CLAUDE|AGENTS)\.md(?:$|[\s"'])/i;

/** The repo doc a path argument (or one word of a command) names. Null if none. */
export function detectRepoDocTargetPath(absolutePath: string): { file: string } | null {
  const m = REPO_DOC_RE.exec(foldPathSpelling(absolutePath));
  if (!m) return null;
  return { file: `${m[1]!.toUpperCase()}.md` };
}

/**
 * Managed file target that a path argument (or one word of a command) points at. Null if none.
 *
 * The regex has the `i` flag, so it also catches `TODO.MD` — on a case-insensitive filesystem that is
 * the same file, and on a case-sensitive one the watch scope does not shrink. `file` is returned not as
 * the matched text but in its **canonical spelling**: the downstream code (`checkManagedFile`, store,
 * logs) uses the canonical name as its key.
 */
export function detectManagedFileTargetPath(
  absolutePath: string,
): { projectId: string; file: ManagedFile } | null {
  const m = MANAGED_FILE_RE.exec(foldPathSpelling(absolutePath));
  if (!m) return null;
  const file = canonicalManagedFileName(m[2]!);
  // Never reached (same name list as the regex). On drift, returning null silently would disable the watch.
  if (file === undefined) throw new Error(`cannot map the managed file name to its canonical spelling: ${m[2]}`);
  return { projectId: m[1]!.toLowerCase(), file };
}

/** The **active** skill file a path argument (or one word of a command) names. Null if none. */
export function detectSkillFileTargetPath(
  absolutePath: string,
): { projectId: string; skillName: string } | null {
  const m = SKILL_FILE_RE.exec(foldPathSpelling(absolutePath));
  if (!m) return null;
  return { projectId: m[1]!.toLowerCase(), skillName: m[2]! };
}

/**
 * Inspects the state of a managed file after a write.
 * - Lost required heading → damaged finding (PROJECT.md·STRUCTURE.md)
 * - Exceeding STRUCTURE.md's hard cap → structure_over_cap finding (the caller reverts the write)
 * - Over budget → budget_exceeded finding
 */
export function checkManagedFile(
  content: string,
  file: ManagedFile,
  budgets: ProjectBudgets,
): LintFinding[] {
  const findings: LintFinding[] = [];

  const contract = contractOf(file);
  const missing = missingRequiredHeadings(content, contract.requiredHeadings);
  if (missing.length > 0) {
    findings.push({
      kind: file === "STRUCTURE.md" ? "structure_damaged" : "project_md_damaged",
      target: file,
      detail: fillTemplate(MODEL_COPY.projectHealth.writeGuardLostRequiredHeadings, { file, missing: missing.join(", ") }),
    });
  }

  if (file === "STRUCTURE.md" && exceedsStructureCap(content)) {
    findings.push({
      kind: "structure_over_cap",
      target: file,
      detail: fillTemplate(MODEL_COPY.projectHealth.structureOverCapAfterWrite, { maxRows: STRUCTURE_MAX_ROWS_PER_TABLE }),
    });
  }

  const budget = contract.cap.kind === "soft" ? budgets[contract.cap.budgetKey] : undefined;
  if (budget !== undefined && content.length > budget) {
    findings.push({
      kind: "budget_exceeded",
      target: file,
      detail: fillTemplate(MODEL_COPY.projectHealth.writeGuardBudgetExceeded, { target: file, size: content.length, budget }),
    });
  }

  return findings;
}
