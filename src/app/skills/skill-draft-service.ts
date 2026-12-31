/**
 * app/skills/skill-draft-service.ts
 *
 * Orchestrates the approval flow: draft lookup → parse → **injection verdict** → promote to active.
 *
 * Connects the verdict (`core/skills/content-gate.ts`) and the IO (`platform/skills/draft-store.ts`) here.
 * The key point is not to duplicate the verdict here. Using the **same function** that
 * `SkillLoader` calls at load time makes it structurally impossible for an approved skill to
 * be silently excluded by the loader, leaving the user with no reason for the skill vanishing.
 *
 * The rejection reason is surfaced up to the caller (`/skills approve`) so the user can see it. Unlike the
 * loader's silent exclusion (`continue` plus a warn log), approval is an explicit user request, so the
 * outcome must be shown.
 */
import path from "node:path";
import type { Locale } from "../../contracts/config/locale.js";
import { skillDraftText } from "./skill-draft-text.js";
import { evaluateSkillContent } from "../../core/skills/content-gate.js";
import { isValidSkillName, SKILL_DRAFT_TTL_MS } from "../../core/skills/skill-paths.js";
import { bareToolName, renderToolNames } from "../../core/tools/tool-name-placeholder.js";
import type { SkillEntry } from "../../contracts/skills/types.js";
import type { BuiltinSkillAdmin } from "../../contracts/skills/builtin-admin.js";
import { parseFrontmatter } from "../../platform/skills/frontmatter.js";
import type { UnmetSkillEntry } from "../../platform/skills/loader.js";
import type { SkillDraftStore } from "../../platform/skills/draft-store.js";
import { readSkillApprovalState } from "../../platform/skills/approval-state.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type {
  SkillApproveError,
  SkillCatalogItem,
  SkillDraftAdmin,
  SkillListEntry,
  SkillListing,
  SkillServiceResult,
  SkillShown,
  UnmetSkill,
  UnusedBuiltinState,
} from "../../contracts/skills/draft-admin.js";
import { errorMessage } from "../../contracts/errors.js";
import {
  SKILL_APPROVED_RUN_ID_PREFIX,
  SKILL_DISCARDED_RUN_ID_PREFIX,
  SKILL_REMOVED_RUN_ID_PREFIX,
  SKILL_RESTORED_RUN_ID_PREFIX,
} from "../../core/sessions/recorded-line.js";

const fail = (error: SkillApproveError): SkillServiceResult<never> => ({ ok: false, error });

/**
 * A failed approval-record step as the service error: a record a newer build wrote has its own sentence (T-1616) —
 * the store's English reason would reach the owner as "a file operation failed" and suggest deleting the record.
 */
const storeFailure = (failure: { reason: string; cause?: "approval_record_newer" }): SkillApproveError =>
  failure.cause === "approval_record_newer" ? { kind: "approval_record_newer" } : { kind: "io", message: failure.reason };

/** Run IDs of the conversation lines that record a skill state change (owned by `core/sessions/recorded-line.ts`). */
export {
  SKILL_APPROVED_RUN_ID_PREFIX,
  SKILL_REMOVED_RUN_ID_PREFIX,
  SKILL_RESTORED_RUN_ID_PREFIX,
  SKILL_DISCARDED_RUN_ID_PREFIX,
};

/** A project skill is listed, shown and approved by its folder; a shared one by its own name. */
const listedName = ({ name, source, dirPath }: SkillEntry): string => (source === "project" ? path.basename(dirPath) : name);

const unusedState = ({ missingBins, missingEnvs }: UnmetSkillEntry): UnusedBuiltinState => ({
  enabled: true,
  missingBins,
  missingEnvs,
});

function entryOf(name: string, tier: SkillListEntry["tier"], content: string | undefined): SkillListEntry {
  const parsed = content === undefined ? undefined : parseFrontmatter(content);
  return parsed?.ok ? { name, tier, description: parsed.value.description } : { name, tier };
}

export class SkillDraftService implements SkillDraftAdmin {
  constructor(
    private readonly options: {
      readonly draftStore: SkillDraftStore;
      /** Session key → skills root. If absent, that session cannot manipulate skills (fail-closed). */
      readonly skillsRootFor: (sessionKey: string) => string | undefined;
      /**
       * The eligible skills the model sees, given the session's project skills folder. Assembly passes the
       * loader the prompt uses (`SkillLoader.loadEligibleSkills`), so the catalog applies the same tiers,
       * gating, and injection scan instead of a second verdict.
       */
      readonly eligibleSkills: (overrides: { projectSkillsDir: string }) => Promise<readonly SkillEntry[]>;
      /** The shared and project skills the same loader leaves out for a missing requirement (`SkillLoader.unmetSkills`). */
      readonly unmetSkills: (overrides: { projectSkillsDir: string }) => Promise<readonly UnmetSkillEntry[]>;
      /** The skill behind a name the list shows as not in use (`BuiltinSkillAdmin.unused`), so `show` can read it. */
      readonly unusedBuiltin: BuiltinSkillAdmin["unused"];
      /** Target directory for user-tier promotion (`/skills approve --user`). Independent of sessions. */
      readonly userSkillsRoot?: string;
      /** The display language of the promotion-failure reasons. */
      readonly locale: Locale;
      readonly logger?: StructuredLogger;
      /** Approval time. For test determinism — defaults to `() => new Date()`. */
      readonly now?: () => Date;
      /**
       * Keeps "skill X was approved" in the conversation of the session that approved it, queued behind that
       * conversation's work (`SpongeAgentRuntime.appendAfterSessionWork`). Approval happens outside the
       * conversation (a button, a command, the CLI), so without it the conversation still holds only the
       * draft-saved tool result, and the model tells the owner to approve again (daily topic, 2026-10-30).
       * If unset, nothing is kept.
       */
      readonly recordInConversation?: (sessionKey: string, text: string, runId: string) => void;
    },
  ) {}

  /**
   * Called only after the approval record was written, so a refused or failed approval leaves no line.
   * The line is a factual label with no instruction, so it stays here rather than in the model copy
   * (the same choice as the scheduled-run result header in `app/cron/run-delivery.ts`). A failure to keep
   * it never undoes the approval: the owner already saw it succeed.
   */
  private recordApproved(sessionKey: string, name: string): void {
    this.recordLine(
      sessionKey,
      name,
      `[Skill approved by the owner — ${JSON.stringify(name)} is now active]`,
      SKILL_APPROVED_RUN_ID_PREFIX,
      "skill.approve.record_failed",
    );
  }

  /**
   * Same shape for the other state changes (T-272): removal, restore, and a discarded draft. Called only
   * after the change succeeded; a failed or refused one leaves no line.
   */
  private recordStateChange(
    sessionKey: string,
    name: string,
    change: "removed" | "restored" | "discarded",
  ): void {
    const lines = {
      removed: [`[Skill removed by the owner — ${JSON.stringify(name)} is no longer active; it can be restored from the trash]`, SKILL_REMOVED_RUN_ID_PREFIX],
      restored: [`[Skill restored by the owner — ${JSON.stringify(name)} is active again]`, SKILL_RESTORED_RUN_ID_PREFIX],
      discarded: [`[Skill draft discarded by the owner — ${JSON.stringify(name)} was not approved and is gone]`, SKILL_DISCARDED_RUN_ID_PREFIX],
    } as const;
    const [text, prefix] = lines[change];
    this.recordLine(sessionKey, name, text, prefix, `skill.${change}.record_failed`);
  }

  private recordLine(sessionKey: string, name: string, text: string, prefix: string, failEvent: string): void {
    if (!this.options.recordInConversation) return;
    try {
      this.options.recordInConversation(sessionKey, text, `${prefix}${name}-${this.now().getTime()}`);
    } catch (error) {
      this.options.logger?.warn(failEvent, {
        skill: name,
        reason: errorMessage(error),
      });
    }
  }

  /**
   * Refuses a folder-moving command before it moves anything when the approval record cannot be written (T-1656).
   * `target` is the skill name, or the trash entry for a restore.
   */
  private approvalRecordWritable(root: string, target: string, rejectEvent: string): SkillServiceResult<void> {
    const writable = this.options.draftStore.checkApprovalRecordWritable(root);
    if (writable.ok) return { ok: true, value: undefined };
    this.options.logger?.warn(rejectEvent, { skill: target, reason: "approval_record_unwritable" });
    return fail(storeFailure(writable));
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private rootOf(sessionKey: string): string | undefined {
    return this.options.skillsRootFor(sessionKey);
  }

  /**
   * Sweeps expired drafts before listing (lazy sweep, D2). No separate background job is needed;
   * they are cleaned up naturally whenever the user browses skills. The loader never reads a draft
   * before approval, so a late sweep is harmless.
   */
  list(sessionKey: string): SkillServiceResult<SkillListing> {
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    const { draftStore, logger } = this.options;

    const swept = draftStore.sweepExpiredDrafts(root, SKILL_DRAFT_TTL_MS, this.now().getTime());
    for (const name of swept) logger?.info("skill.draft.expired", { skill: name });

    const active = draftStore.listActive(root);
    const pending = draftStore.listDrafts(root);
    const entries: SkillListEntry[] = [
      ...active.map((name) => entryOf(name, "active", draftStore.readActive(root, name))),
      ...pending.map((name) => entryOf(name, "pending", draftStore.readDraft(root, name))),
    ];
    // Active folders the loader leaves out: no approval record (until `/skills approve`, T-1179), or every one of them
    // while a newer build's record is in place (T-1616 — the flag tells the lists why, so they do not offer approve).
    const states = active.map((name) => [name, readSkillApprovalState(draftStore, root, name)] as const);
    const needsReapproval = states
      .filter(([, state]) => state === "needs_approval" || state === "record_newer")
      .map(([name]) => name);
    const approvalRecordNewer = draftStore.readApprovalRecord(root).kind === "newer";
    return { ok: true, value: { active, pending, entries, needsReapproval, approvalRecordNewer } };
  }

  /**
   * What the session's model sees, unlike `list()`, which is the project tier only (what `/skills` manages).
   * Only names, descriptions, and the tier leave: paths and bodies are not part of the catalog. The skill
   * lists use the tier to add the shared and bundled skills as read-only lines.
   */
  async catalog(sessionKey: string): Promise<SkillServiceResult<readonly SkillCatalogItem[]>> {
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    const skills = await this.options.eligibleSkills({ projectSkillsDir: root });
    return {
      ok: true,
      value: skills.map((s) =>
        s.description
          ? { name: s.name, description: renderToolNames(s.description, bareToolName), source: s.source }
          : { name: s.name, source: s.source },
      ),
    };
  }

  /** What `catalog` leaves out for a missing requirement, so that the lists can say why. */
  async unmet(sessionKey: string): Promise<SkillServiceResult<readonly UnmetSkill[]>> {
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    const skills = await this.options.unmetSkills({ projectSkillsDir: root });
    return {
      ok: true,
      value: skills.flatMap(({ entry, missingBins, missingEnvs }) =>
        entry.source === "bundled" ? [] : [{ name: listedName(entry), source: entry.source, missingBins, missingEnvs }],
      ),
    };
  }

  /** Trash entry list (for selecting a target for `/skills restore`). */
  listTrash(sessionKey: string): SkillServiceResult<readonly string[]> {
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    return { ok: true, value: this.options.draftStore.listTrash(root) };
  }

  /** Recovers trash → active. Rejects if a skill with the same name is active (no silent overwrite). */
  restore(sessionKey: string, trashEntry: string): SkillServiceResult<{ skillName: string }> {
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    // Delete dropped the approval record, so restoring (a person's command) records it again. Nothing moves unless
    // the record can be written (T-1656); a write failure past this check (the disk) leaves the skill back on disk
    // but off, and the owner is told — `/skills approve` records it.
    const writable = this.approvalRecordWritable(root, trashEntry, "skill.restore.rejected");
    if (!writable.ok) return writable;
    const restored = this.options.draftStore.restoreFromTrash(root, trashEntry);
    if (!restored.ok) return fail({ kind: "io", message: restored.reason });
    const content = this.options.draftStore.readActive(root, restored.value.skillName);
    const recorded =
      content === undefined
        ? { ok: false as const, reason: "restored skill has no SKILL.md" }
        : this.options.draftStore.recordApproval(root, restored.value.skillName, this.now());
    if (!recorded.ok) {
      this.options.logger?.warn("skill.restore.record_failed", { skill: restored.value.skillName, reason: recorded.reason });
      return fail(storeFailure(recorded));
    }
    this.options.logger?.info("skill.restored", { skill: restored.value.skillName });
    this.recordStateChange(sessionKey, restored.value.skillName, "restored");
    return { ok: true, value: restored.value };
  }

  /**
   * Returns skill source. Checks the draft (`.pending/`) first, then falls back to the active skill source.
   * `tier` indicates which one was returned.
   *
   * Drafts come first because this command is mainly used to review before approval. The active
   * fallback exists because `/skills list` shows active skills with `✓`, so passing that name to `show`
   * is the natural next step, but reading only drafts always failed.
   *
   * Last, the shared and bundled skills the catalog lists (T-288): a name `/skills` shows must be readable.
   * They come from the catalog's own eligibility verdict (`eligibleSkills`), and a project skill of the same name already won above. Read-only: the caller adds no
   * approve hint.
   *
   * The list also shows bundled skills that are off or lack a requirement, or whose shared replacement lacks one,
   * which the catalog leaves out. Those are read next (`unusedBuiltin`), then a shared skill that lacks a requirement
   * (`unmetSkills`). `unused` says why the skill is not in use, for an active project skill that lacks a requirement
   * too. Returns not_found only when none of these exists, so that the caller's error message ("no draft or skill found") stays accurate.
   */
  async show(sessionKey: string, name: string): Promise<SkillServiceResult<SkillShown>> {
    if (!isValidSkillName(name)) return fail({ kind: "invalid_name" });
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    const draft = this.options.draftStore.readDraft(root, name);
    if (draft !== undefined) return { ok: true, value: { content: draft, tier: "pending" } };
    const active = this.options.draftStore.readActive(root, name);
    const unmet = await this.options.unmetSkills({ projectSkillsDir: root });
    const lacking = (source: UnmetSkill["source"]) =>
      unmet.find(({ entry }) => entry.source === source && listedName(entry) === name);
    if (active !== undefined) {
      const inactive = lacking("project");
      return {
        ok: true,
        value: { content: active, tier: "active", ...(inactive === undefined ? {} : { unused: unusedState(inactive) }) },
      };
    }
    const skills = await this.options.eligibleSkills({ projectSkillsDir: root });
    const entry = skills.find((s) => s.name === name && s.source !== "project");
    if (entry !== undefined) return this.readOnlyShown(entry.dirPath, entry.source === "user" ? "user" : "bundled");
    const unused = await this.options.unusedBuiltin(sessionKey, name);
    if (unused !== undefined) return this.readOnlyShown(unused.dirPath, unused.tier, unused.state);
    const shared = lacking("user");
    if (shared === undefined) return fail({ kind: "not_found" });
    return this.readOnlyShown(shared.entry.dirPath, "user", unusedState(shared));
  }

  /** A person reads this: the skill's tool placeholders show as the plain tool names (the model's text is filled per provider elsewhere). */
  private readOnlyShown(
    dirPath: string,
    tier: "user" | "bundled",
    unused?: UnusedBuiltinState,
  ): SkillServiceResult<SkillShown> {
    const content = this.options.draftStore.readSkillFileAt(dirPath);
    if (content === undefined) return fail({ kind: "not_found" });
    return {
      ok: true,
      value: { content: renderToolNames(content, bareToolName), tier, ...(unused === undefined ? {} : { unused }) },
    };
  }

  /**
   * Activates a draft. If `toUser`, also promotes it to the user tier (D4).
   *
   * The injection check runs **before promotion**. If promoted first, a tainted file would briefly
   * exist in the active tier, and another run could attempt to load it in the meantime.
   *
   * **`toUser` can fail independently of the project tier.** Even if user promotion is rejected (rescan
   * failure, name collision), the project approval result is not reverted. The two risks have
   * different exposure scopes, so one failure is no reason to cancel the other. Therefore the failure
   * is returned not as `ok:false` but as `value.userPromotionError`.
   */
  approve(
    sessionKey: string,
    name: string,
    opts?: { readonly toUser?: boolean },
  ): SkillServiceResult<{ skillName: string; userPromoted?: boolean; userPromotionError?: string }> {
    if (!isValidSkillName(name)) return fail({ kind: "invalid_name" });
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    const { draftStore } = this.options;

    const hasDraft = draftStore.hasDraft(root, name);
    if (hasDraft) {
      const content = draftStore.readDraft(root, name);
      if (content === undefined) return fail({ kind: "not_found" });

      const result = parseFrontmatter(content);
      if (!result.ok) {
        // Approving malformed `metadata` would put an ungated skill on the active tier, so reject it and
        // return the reason. Unlike the loader's silent exclusion, approval is an explicit user request,
        // so the user must be told what to fix (G4).
        if (result.failure.kind === "malformed_metadata") {
          this.options.logger?.warn("skill.approve.rejected", {
            skill: name,
            reason: "malformed_metadata",
            detail: result.failure.reason,
          });
          return fail({ kind: "malformed_metadata", reason: result.failure.reason });
        }
        return fail({ kind: "parse_failed" });
      }

      const verdict = evaluateSkillContent(result.value);
      if (!verdict.ok) {
        // Leave the body and path text out of the log. Signature IDs only (existing convention).
        this.options.logger?.warn("skill.approve.rejected", {
          skill: name,
          reason: "injection",
          signatureIds: verdict.signatureIds,
        });
        return fail({ kind: "injection", signatureIds: verdict.signatureIds });
      }

      // Checked after the content verdicts (so what to fix in the draft is not hidden) and before anything moves:
      // a promoted draft without a record is a consumed draft under a "failed" reply (T-1656).
      const writable = this.approvalRecordWritable(root, name, "skill.approve.rejected");
      if (!writable.ok) return writable;

      const promoted = draftStore.promote(root, name);
      if (!promoted.ok) return fail({ kind: "io", message: promoted.reason });
      // The skill is already switched; a draft folder that could not be removed is only reported.
      if (promoted.value.leftoverDraftDir !== undefined) {
        this.options.logger?.warn("skill.approve.draft_cleanup_failed", {
          skill: name,
          path: promoted.value.leftoverDraftDir,
        });
      }

      // The approval record is **what turns the skill on** (the loader reads it, T-1179). If recording fails, fail
      // the approval: a promoted skill without a record would stay off while the owner thinks it was approved.
      const recorded = draftStore.recordApproval(root, name, this.now());
      if (!recorded.ok) {
        this.options.logger?.warn("skill.approve.rejected", {
          skill: name,
          reason: "manifest_write_failed",
        });
        return fail(storeFailure(recorded));
      }
      this.options.logger?.info("skill.approved", { skill: name });
      this.recordApproved(sessionKey, name);
    } else if (!draftStore.hasActive(root, name)) {
      // If there is no draft and it is not already active, there is no target to promote.
      return fail({ kind: "not_found" });
    } else {
      // Already active without a draft. Either only `--user` is applied late, or the approval record is
      // stamped **from the current active body**: the way a skill folder written outside a draft (by hand, or
      // by a file tool or the shell in the owner's chat) is turned on (T-1179). The loader leaves such a folder
      // out until this record exists, and the owner approves it after reviewing the file.
      // But the **rescan is not skipped**: the body may have been tainted in the meantime.
      const active = draftStore.readActive(root, name);
      if (active === undefined) return fail({ kind: "not_found" });

      const rescan = this.rescanActive(active);
      if (!rescan.ok) {
        this.options.logger?.warn("skill.approve.rejected", {
          skill: name,
          reason: rescan.error.kind,
        });
        // A call that also requested `--user` promotion is **not reverted**: project approval is done,
        // and that path reports its own reason (`userPromotionError`). Conversely, a call made only to
        // re-approve must fail here: returning ok without a record would make the user think the skill
        // is approved while the loader keeps leaving it out.
        if (!opts?.toUser) return fail(rescan.error);
      } else {
        const recorded = draftStore.recordApproval(root, name, this.now());
        if (!recorded.ok) {
          this.options.logger?.warn("skill.approve.rejected", {
            skill: name,
            reason: "manifest_write_failed",
          });
          return fail(storeFailure(recorded));
        }
        this.options.logger?.info("skill.approved", { skill: name, source: "active" });
        this.recordApproved(sessionKey, name);
      }
    }

    if (!opts?.toUser) return { ok: true, value: { skillName: name } };
    const userResult = this.promoteToUser(root, name);
    return {
      ok: true,
      value: { skillName: name, userPromoted: userResult.ok, ...(userResult.ok ? {} : { userPromotionError: userResult.message }) },
    };
  }

  /**
   * Re-checks an already active body. It must pass before the approval is recorded again.
   *
   * Why the verdict from approval time is not reused: the active file may have changed since then
   * (that is the reason for re-approving), and recording an approval of changed, tainted content would
   * approve the taint.
   */
  private rescanActive(content: string): SkillServiceResult<void> {
    const parsed = parseFrontmatter(content);
    if (!parsed.ok) {
      return parsed.failure.kind === "malformed_metadata"
        ? fail({ kind: "malformed_metadata", reason: parsed.failure.reason })
        : fail({ kind: "parse_failed" });
    }
    const verdict = evaluateSkillContent(parsed.value);
    return verdict.ok
      ? { ok: true, value: undefined }
      : fail({ kind: "injection", signatureIds: verdict.signatureIds });
  }

  /**
   * Promotes an active skill to the user tier. **Rescans**: even if the project approval already passed,
   * skipping the check at the point where exposure widens from one project to all projects would defeat the
   * purpose of D7 (approval scan).
   */
  private promoteToUser(root: string, name: string): { ok: true } | { ok: false; message: string } {
    const { draftStore, userSkillsRoot, logger } = this.options;
    const text = skillDraftText(this.options.locale);
    if (!userSkillsRoot) return { ok: false, message: text.userRootNotConfigured };

    const content = draftStore.readActive(root, name);
    if (content === undefined) return { ok: false, message: text.activeSkillNotFound };

    const parsed = parseFrontmatter(content);
    if (!parsed.ok) return { ok: false, message: text.frontmatterUnreadable };

    const verdict = evaluateSkillContent(parsed.value);
    if (!verdict.ok) {
      logger?.warn("skill.approve.user.rejected", { skill: name, reason: "injection", signatureIds: verdict.signatureIds });
      return { ok: false, message: text.injectionRejected(verdict.signatureIds.join(", ")) };
    }

    const promoted = draftStore.promoteToUser(root, userSkillsRoot, name);
    if (!promoted.ok) return { ok: false, message: promoted.reason };
    logger?.info("skill.approved.user", { skill: name });
    return { ok: true };
  }

  /** Moves an active skill to `.trash`. Recoverable. This is a user-command-only path, not a model tool. */
  remove(sessionKey: string, name: string): SkillServiceResult<{ skillName: string }> {
    if (!isValidSkillName(name)) return fail({ kind: "invalid_name" });
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    // The record goes too (T-1179): otherwise a folder later written under this name would load unapproved. So the
    // folder stays put unless the record can be written (T-1656) — a trashed folder whose name is still approved is
    // exactly that path.
    const writable = this.approvalRecordWritable(root, name, "skill.delete.rejected");
    if (!writable.ok) return writable;
    const removed = this.options.draftStore.moveToTrash(root, name);
    if (!removed.ok) return fail({ kind: "not_found" });
    // The skill is already gone from the active tier, so a write failure past the check (the disk) is reported, not undone.
    const unrecorded = this.options.draftStore.removeApproval(root, name);
    if (!unrecorded.ok) {
      this.options.logger?.warn("skill.delete.record_failed", { skill: name, reason: unrecorded.reason });
      return fail(storeFailure(unrecorded));
    }
    this.options.logger?.info("skill.deleted", { skill: name });
    this.recordStateChange(sessionKey, name, "removed");
    return { ok: true, value: { skillName: name } };
  }

  /** Discards a draft without approving it. */
  discard(sessionKey: string, name: string): SkillServiceResult<{ skillName: string }> {
    if (!isValidSkillName(name)) return fail({ kind: "invalid_name" });
    const root = this.rootOf(sessionKey);
    if (!root) return fail({ kind: "not_found" });
    const discarded = this.options.draftStore.discardDraft(root, name);
    if (!discarded.ok) return fail({ kind: "not_found" });
    this.recordStateChange(sessionKey, name, "discarded");
    return { ok: true, value: { skillName: name } };
  }
}
