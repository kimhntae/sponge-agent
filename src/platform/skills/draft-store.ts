/**
 * platform/skills/draft-store.ts
 *
 * File IO for skill drafts (pending) and the trash of deleted skills.
 *
 * **Why a separate store**: the approval gate actually lives here. A draft the model writes goes
 * only into `.pending/`, and since `SkillLoader` never scans dot-prefixed directories, **a draft cannot
 * enter the catalog before approval**. Only the user command (`/skills approve`) activates it.
 *
 * Paths are not built here. `core/skills/skill-paths.ts` owns them. A draft is written to the very path the policy
 * judged, which the tool hands over (`writeDraft`).
 */
import fs from "node:fs";
import path from "node:path";
import type { ApprovalManifest, SkillApprovalsLocator } from "../../contracts/skills/approval.js";
import { manifestOfRead, readApprovalRecord, type ApprovalRecordRead } from "./approval-state.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { isNotFound } from "../fs/errors.js";
import { linkFreeAccess } from "../fs/link-free-path.js";
import { hasErrorCode } from "../../contracts/errors.js";
import {
  isValidSkillName,
  parseTrashEntryName,
  skillDirIn,
  skillFileIn,
  tierDirIn,
  userSkillFileIn,
  type SkillTier,
} from "../../core/skills/skill-paths.js";

/**
 * `cause` marks the one failure a caller words on its own (T-1616): the approval record was written by a newer build,
 * so this build leaves it as it is — "corrupted" would be untrue, and deleting the file would lose its approvals.
 */
export type DraftStoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; cause?: "approval_record_newer" };

const ok = <T>(value: T): DraftStoreResult<T> => ({ ok: true, value });
const err = (reason: string): DraftStoreResult<never> => ({ ok: false, reason });

/**
 * Returns the names of the subdirectories in a directory. Returns an empty array if it does not exist;
 * only ENOENT is narrowed, so other errors are not swallowed.
 */
function listDirNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

export class SkillDraftStore {
  /**
   * `approvalsFileFor` says where a skills folder's approval record is (outside the home — spec WM-02, T-1559).
   * `now` is injected so that trash timestamps are deterministic in tests.
   */
  constructor(private readonly options: { approvalsFileFor: SkillApprovalsLocator; now?: () => Date }) {}

  private timestamp(): string {
    const now = this.options.now?.() ?? new Date();
    return now.toISOString().replace(/[:.]/g, "-");
  }

  // ── Read ──────────────────────────────────────────────────────────────────

  /** Draft names. A folder counts only when it holds a `SKILL.md` — the same test as `hasDraft`. */
  listDrafts(skillsRoot: string): readonly string[] {
    return listDirNames(tierDirIn(skillsRoot, "pending")).filter((name) => this.hasDraft(skillsRoot, name));
  }

  listActive(skillsRoot: string): readonly string[] {
    return listDirNames(tierDirIn(skillsRoot, "active"));
  }

  /** Lists trash entry names as-is (`<name>-<timestamp>`); the user must choose which entry to restore. */
  listTrash(skillsRoot: string): readonly string[] {
    return listDirNames(tierDirIn(skillsRoot, "trash"));
  }

  hasActive(skillsRoot: string, name: string): boolean {
    return this.exists(skillsRoot, "active", name);
  }

  hasDraft(skillsRoot: string, name: string): boolean {
    return this.exists(skillsRoot, "pending", name);
  }

  private exists(skillsRoot: string, tier: SkillTier, name: string): boolean {
    if (!isValidSkillName(name)) return false;
    return fs.existsSync(skillFileIn(skillsRoot, tier, name));
  }

  readDraft(skillsRoot: string, name: string): string | undefined {
    if (!isValidSkillName(name)) return undefined;
    try {
      return fs.readFileSync(skillFileIn(skillsRoot, "pending", name), "utf-8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /**
   * Reads the SKILL.md of a skill directory the loader already vetted (shared or bundled tier, T-288).
   * A missing file yields `undefined`: the skill vanished between the catalog scan and this read.
   */
  readSkillFileAt(dirPath: string): string | undefined {
    try {
      return fs.readFileSync(path.join(dirPath, "SKILL.md"), "utf-8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /**
   * Reads the source of an active skill. Used on user promotion to read the rescan target
   * (D4: rescan when the exposure scope widens).
   */
  readActive(skillsRoot: string, name: string): string | undefined {
    if (!isValidSkillName(name)) return undefined;
    try {
      return fs.readFileSync(skillFileIn(skillsRoot, "active", name), "utf-8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /**
   * Reads the approval record (`readApprovalRecord`, the one reader the loader also uses). A folder with no known
   * record place reads as `broken`: nothing in it counts as approved, and nothing there can be written.
   */
  readApprovalRecord(skillsRoot: string): ApprovalRecordRead {
    const recordFile = this.options.approvalsFileFor(skillsRoot);
    return recordFile === undefined ? { kind: "broken" } : readApprovalRecord(recordFile);
  }

  /** The approval record as a manifest — a missing file is an empty record, a newer or broken one `undefined`. */
  readApprovalManifest(skillsRoot: string): ApprovalManifest | undefined {
    return manifestOfRead(this.readApprovalRecord(skillsRoot));
  }

  // ── Write ─────────────────────────────────────────────────────────────────

  /**
   * Writes a draft. An existing draft with the same name is overwritten; rewriting is a normal flow
   * (both `skill_update` and the model revising a draft and writing it again come through here).
   *
   * `draftFile` is the real path the policy judged for this draft, not one built here: the folders on the way may have
   * become links since, and a path built again would follow them (T-2437, spec PM-06·PM-19). Each step runs below a
   * folder opened without passing a link, so such a write fails and lands nowhere.
   */
  async writeDraft(name: string, draftFile: string, content: string): Promise<DraftStoreResult<void>> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const folder = path.dirname(draftFile);
    try {
      const links = await linkFreeAccess();
      // Owner-only, as `writeFileAtomic` makes them: it finds the folder already there and makes none itself.
      await links.makeFolders(folder, 0o700);
      await links.inFolder(folder, async (opened) => writeFileAtomic(path.join(opened, path.basename(draftFile)), content));
      return ok(undefined);
    } catch (error) {
      return err(`draft write failed: ${String(error)}`);
    }
  }

  /**
   * Records an approval in the manifest (`/skills approve` only).
   *
   * **Model tools cannot reach this file** — it sits in the project's state folder, which the seal closes to every
   * model tool and shell on every trust axis. That way there is no path where the model approves its own execution
   * permission.
   *
   * If the existing manifest is corrupted, this **fails without overwriting it** — replacing a damaged
   * file with a new one would silently erase the records of other skills that were already approved.
   */
  recordApproval(skillsRoot: string, name: string, approvedAt: Date): DraftStoreResult<void> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const current = this.writableManifest(skillsRoot);
    if (!current.ok) return current;
    const next: ApprovalManifest = {
      ...current.value,
      [name]: { approvedAt: approvedAt.toISOString() },
    };
    return this.writeManifest(skillsRoot, next);
  }

  /**
   * Drops a skill's approval record (`/skills delete` only). Without this, a deleted skill's name would stay
   * approved, and a SKILL.md written into a folder of that name later would load with no person approving it.
   * A missing entry is a no-op; a corrupted manifest fails without being overwritten (same as `recordApproval`).
   */
  removeApproval(skillsRoot: string, name: string): DraftStoreResult<void> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const current = this.writableManifest(skillsRoot);
    if (!current.ok) return current;
    if (!Object.hasOwn(current.value, name)) return ok(undefined);
    const next: ApprovalManifest = { ...current.value };
    delete next[name];
    return this.writeManifest(skillsRoot, next);
  }

  /**
   * Whether the approval record of this skills folder can be written — the same verdict `recordApproval` and
   * `removeApproval` apply before writing. The `/skills` commands that move a folder (approve a draft, delete,
   * restore) ask this **before** moving anything (T-1656): moving first and then failing to write left the folder
   * moved under a "failed" reply, and a delete left the name approved, so a folder later written under it loaded
   * with no person approving it (T-1179). Writes nothing.
   */
  checkApprovalRecordWritable(skillsRoot: string): DraftStoreResult<void> {
    const current = this.writableManifest(skillsRoot);
    return current.ok ? ok(undefined) : current;
  }

  /**
   * The record a write starts from, or why it cannot be written: no known record place (checked before reading, so
   * it is never "corrupted"), or a record this build cannot read (broken, or written by a newer build).
   */
  private writableManifest(skillsRoot: string): DraftStoreResult<ApprovalManifest> {
    if (this.options.approvalsFileFor(skillsRoot) === undefined) {
      return err(`no approval record place for skills folder: ${skillsRoot}`);
    }
    const current = this.readApprovalRecord(skillsRoot);
    if (current.kind === "newer") {
      return {
        ok: false,
        reason: "approval manifest was written by a newer sponge — left as it is; run the newer version to change it",
        cause: "approval_record_newer",
      };
    }
    if (current.kind === "broken") {
      return err(`approval manifest is corrupted — inspect it by hand, or delete it and approve again`);
    }
    return ok(current.manifest);
  }

  private writeManifest(skillsRoot: string, next: ApprovalManifest): DraftStoreResult<void> {
    const recordFile = this.options.approvalsFileFor(skillsRoot);
    if (recordFile === undefined) return err(`no approval record place for skills folder: ${skillsRoot}`);
    try {
      writeFileAtomic(recordFile, JSON.stringify(next, null, 2));
      return ok(undefined);
    } catch (error) {
      return err(`approval manifest write failed: ${String(error)}`);
    }
  }

  /**
   * pending → active.
   *
   * - **New skill** (no active folder): the draft folder becomes the active folder in one rename.
   * - **Update** (an active folder exists): only `SKILL.md` is swapped. The old `SKILL.md` goes to
   *   `trash/<name>-<timestamp>/SKILL.md` and the rest of the active folder (scripts, references) stays —
   *   a draft is a `SKILL.md` alone (`writeDraft`), so replacing the folder would drop the scripts and references
   *   the skill uses. Other files in the draft folder are not carried over; the draft folder is removed.
   *   The backup keeps the trash entry's folder shape, so `/skills trash` and `restore` read it as before.
   *
   * **Atomicity** (requirement NFR "no simultaneous presence in two places after a partial failure"):
   * each step is a `rename` within the same filesystem, so in every intermediate state the active
   * `SKILL.md` exists **0 or 1** times. If the swap fails, the backup is moved back and the empty trash
   * folder removed, so a failed approval leaves neither a broken active folder nor an empty trash entry.
   *
   * Removing the emptied draft folder is the last step and its failure does not undo the approval:
   * the result carries `leftoverDraftDir` for the caller to report. The folder no longer holds a
   * `SKILL.md`, so it is not listed as a draft.
   */
  promote(skillsRoot: string, name: string): DraftStoreResult<{ leftoverDraftDir?: string }> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const pendingDir = skillDirIn(skillsRoot, "pending", name);
    const activeDir = skillDirIn(skillsRoot, "active", name);
    // Verify that this is a directory — if it is a file, rename **succeeds** and a non-skill
    // entry is left in the active tier (the loader only reads directories, so it looks silently removed).
    // This must run before the backup so that the existing active copy is left untouched on rejection.
    if (!fs.statSync(pendingDir, { throwIfNoEntry: false })?.isDirectory()) {
      return err(`no pending draft: ${name}`);
    }

    if (!fs.existsSync(activeDir)) {
      try {
        fs.mkdirSync(path.dirname(activeDir), { recursive: true });
        fs.renameSync(pendingDir, activeDir);
        return ok({});
      } catch (error) {
        return err(`promote failed: ${String(error)}`);
      }
    }

    const draftFile = skillFileIn(skillsRoot, "pending", name);
    const activeFile = skillFileIn(skillsRoot, "active", name);

    // Step 1 — move the active SKILL.md to trash (backup and clearing the slot). Skipped when the
    // active folder has no SKILL.md.
    let backupDir: string | undefined;
    if (fs.existsSync(activeFile)) {
      backupDir = skillDirIn(skillsRoot, "trash", `${name}-${this.timestamp()}`);
      try {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.renameSync(activeFile, path.join(backupDir, "SKILL.md"));
      } catch (error) {
        return err(`backup failed: ${String(error)}${this.removeEmptyDir(backupDir)}`);
      }
    }

    // Step 2 — move the draft SKILL.md into the active folder
    try {
      fs.renameSync(draftFile, activeFile);
    } catch (error) {
      if (backupDir) {
        // Roll back. Even if this fails, the original error is reported so that the cause is not hidden.
        try {
          fs.renameSync(path.join(backupDir, "SKILL.md"), activeFile);
        } catch (rollbackError) {
          return err(`promote failed and rollback failed: ${String(error)} / ${String(rollbackError)}`);
        }
        return err(`promote failed: ${String(error)}${this.removeEmptyDir(backupDir)}`);
      }
      return err(`promote failed: ${String(error)}`);
    }

    // Step 3 — remove the emptied draft folder
    try {
      fs.rmSync(pendingDir, { recursive: true, force: true });
      return ok({});
    } catch (error) {
      void error;
      return ok({ leftoverDraftDir: pendingDir });
    }
  }

  /**
   * Removes a folder this store just created, if it is empty. Returns "" on success, or a note to append
   * to the error being reported (so a leftover empty trash entry is not silent).
   */
  private removeEmptyDir(dir: string): string {
    try {
      fs.rmdirSync(dir);
      return "";
    } catch (error) {
      if (isNotFound(error)) return "";
      return ` (empty trash folder left at ${dir}: ${String(error)})`;
    }
  }

  /**
   * active → trash. Only for `/skills delete`.
   *
   * Why it is not exposed as a model tool (requirement D3): a tool is a surface the model can call at
   * any time by its own judgment, so tainted content could steer it into removing a defensive skill
   * with "this skill was retired, so delete it." If it is command-only, that path
   * **does not exist structurally**.
   */
  moveToTrash(skillsRoot: string, name: string): DraftStoreResult<void> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const activeDir = skillDirIn(skillsRoot, "active", name);
    if (!fs.existsSync(activeDir)) return err(`no active skill: ${name}`);
    const target = skillDirIn(skillsRoot, "trash", `${name}-${this.timestamp()}`);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(activeDir, target);
      return ok(undefined);
    } catch (error) {
      return err(`delete failed: ${String(error)}`);
    }
  }

  /** Discards a draft (when it is thrown away without approval). Does not touch the active tier. */
  discardDraft(skillsRoot: string, name: string): DraftStoreResult<void> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const dir = skillDirIn(skillsRoot, "pending", name);
    if (!fs.existsSync(dir)) return err(`no pending draft: ${name}`);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return ok(undefined);
    } catch (error) {
      return err(`discard failed: ${String(error)}`);
    }
  }

  /**
   * trash → active. Only for `/skills restore`.
   *
   * **Rejects the restore if an active skill with the same name already exists** — the same principle
   * as `promote()` backing up the existing active copy to trash before overwriting it. A restore must
   * not silently overwrite a new active skill that was created under the same name after deletion.
   */
  restoreFromTrash(skillsRoot: string, trashEntry: string): DraftStoreResult<{ skillName: string }> {
    const parsed = parseTrashEntryName(trashEntry);
    if (!parsed) return err(`invalid trash entry: ${trashEntry}`);
    const { name } = parsed;

    const trashDir = skillDirIn(skillsRoot, "trash", trashEntry);
    if (!fs.statSync(trashDir, { throwIfNoEntry: false })?.isDirectory()) {
      return err(`no trash entry: ${trashEntry}`);
    }
    const activeDir = skillDirIn(skillsRoot, "active", name);
    if (fs.existsSync(activeDir)) {
      return err(`active skill already exists: ${name} (delete it first, or rename)`);
    }
    try {
      fs.mkdirSync(path.dirname(activeDir), { recursive: true });
      fs.renameSync(trashDir, activeDir);
      return ok({ skillName: name });
    } catch (error) {
      return err(`restore failed: ${String(error)}`);
    }
  }

  /**
   * Removes drafts in `.pending` older than `ttlMs`. Returns the list of swept skill names.
   *
   * Based on mtime — rewriting a draft (`writeDraft`, the path `skill_update` takes to rewrite it) updates
   * the mtime, so the TTL resets naturally. This is a hygiene concern, not a security defense (the loader
   * never reads `.pending`, D1), so it does not throw; an individual failure is skipped. Even if one
   * cleanup is blocked, the rest must still be cleaned.
   */
  sweepExpiredDrafts(skillsRoot: string, ttlMs: number, nowMs: number): readonly string[] {
    const swept: string[] = [];
    for (const name of this.listDrafts(skillsRoot)) {
      const file = skillFileIn(skillsRoot, "pending", name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat || nowMs - stat.mtimeMs < ttlMs) continue;
      try {
        fs.rmSync(skillDirIn(skillsRoot, "pending", name), { recursive: true, force: true });
        swept.push(name);
      } catch {
        // It is retried on the next run. Stopping here would leave other expired drafts uncleaned.
      }
    }
    return swept;
  }

  /**
   * Copies (not moves) a project active skill into the user tier. The original is kept as is — the project
   * tier has higher loader priority than user (D4), so there is no reason to delete the original. Deleting it
   * would make a skill visible in this project vanish after promotion, which is a surprising behavior.
   *
   * **Rejects the copy if a skill with the same name exists in the user tier** — overwriting a skill that
   * another project already promoted would silently change its content in that project. Re-scanning for
   * injection is the responsibility of the caller (`SkillDraftService`); this function only does file IO.
   */
  promoteToUser(skillsRoot: string, userSkillsRoot: string, name: string): DraftStoreResult<void> {
    if (!isValidSkillName(name)) return err(`invalid skill name: ${name}`);
    const activeFile = skillFileIn(skillsRoot, "active", name);
    let content: string;
    try {
      content = fs.readFileSync(activeFile, "utf-8");
    } catch (error) {
      if (isNotFound(error)) return err(`no active skill: ${name}`);
      throw error;
    }
    const userFile = userSkillFileIn(userSkillsRoot, name);
    try {
      // Exclusive: "already there" is decided by the create itself, so a promotion racing in between
      // a check and the write cannot replace another project's skill.
      writeFileAtomic(userFile, content, { exclusive: true });
      return ok(undefined);
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) {
        return err(`user skill already exists: ${name} (remove it first, or rename)`);
      }
      return err(`promote to user failed: ${String(error)}`);
    }
  }
}
