import fs from "node:fs";
import path from "node:path";
import type { SkillEntry } from "../../contracts/skills/types.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import { evaluateSkillContent } from "../../core/skills/content-gate.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { parseFrontmatter, type FrontmatterFailure } from "./frontmatter.js";
import { getMissingNames, isEligible } from "./gate.js";
import type { MissingNames } from "../../contracts/skills/builtin-admin.js";
import { readApprovalRecord, type ApprovalRecordRead } from "./approval-state.js";
import { isSkillApproved } from "../../core/skills/skill-approval.js";
import type { ApprovalManifest, SkillApprovalsLocator } from "../../contracts/skills/approval.js";
import { errorMessage } from "../../contracts/errors.js";

export type SkillLoaderOptions = {
  /** Path to the bundled skills directory shipped with sponge. */
  bundledSkillsDir: string;
  /** Path to the user-level skills directory (~/.sponge/shared/skills/). */
  userSkillsDir: string;
  /** Project-only skills directory (<project>/skills/, D13). Highest-precedence tier. */
  projectSkillsDir?: string;
  /** Where a project skills folder's approval record is (`state/projects/<name>/`, spec WM-02 — T-1559). */
  approvalsFileFor: SkillApprovalsLocator;
  logger?: StructuredLogger;
  /** Skill contamination scan. Enabled when not passed (fail-secure, WS-2 D5). */
  injectionScan?: InjectionScanConfig;
  /**
   * The bundled skills the owner turned off, read at the moment of each use (`platform/config/skill-switches.ts`).
   * When not passed, none is off.
   */
  disabledSkills?: () => Promise<ReadonlySet<string>>;
};

/** A skill the gate leaves out, with what it lacks. */
export type UnmetSkillEntry = MissingNames & { readonly entry: SkillEntry };

const isTurnedOff = (entry: SkillEntry, disabled: ReadonlySet<string>): boolean =>
  entry.source === "bundled" && disabled.has(entry.name);

const requiredEnv = (entry: SkillEntry): readonly string[] => entry.metadata.sponge?.requires?.env ?? [];

/**
 * Loads SKILL.md files from three directories (bundled → user → project),
 * and applies gating (bins + env). The system prompt block is rendered from the result by
 * `core/skills/available-skills.ts`, which also holds the lazy-load contract (body never inlined).
 *
 * Precedence: project (highest) → user → bundled (lowest).
 * Same-name skills in higher-precedence dirs override lower-precedence ones.
 *
 * **Project skills load only with an approval record** (in the project's state folder, keyed by folder name — T-1179,
 * T-1559). The owner's
 * chat can write `skills/` with file tools and the shell, so a folder alone is not a person's approval; checking
 * here, where every skill is read, covers every way the file could have been written. The shared and bundled tiers
 * need no record: no model session can write them (the shared skills folder is reserved, spec PM-22 for bundled).
 *
 * **The owner can turn bundled skills off.** That is part of the eligibility gate (`selectEligible`), which every
 * reader goes through — the prompt list, `skill_view`, the shell's environment, the catalog — so none of them can
 * disagree. Only the bundled tier is affected: a shared or project skill of the same name replaces the bundled one
 * and stays on.
 *
 * The agent loads a skill body through the `skill_view` tool; `location` in the block is the
 * coordinate of the skill's companion files (scripts, reference docs), not the way to read the body.
 */
export class SkillLoader {
  private readonly options: SkillLoaderOptions;

  constructor(options: SkillLoaderOptions) {
    this.options = options;
  }

  async loadEligibleSkills(overrides?: { projectSkillsDir?: string }): Promise<SkillEntry[]> {
    return this.selectEligible(await this.scanSkills(overrides));
  }

  /**
   * The scan layer: reads the tier folders and returns every skill that passed the approval record and the
   * content scan, **before** the eligibility gate. This is the expensive half (disk reads, frontmatter
   * parsing), so a caller may cache it keyed by the change stamp (`stamp.ts`); the eligibility half depends
   * on PATH and `process.env`, which no stamp can see, so it must be applied again on every use
   * (`selectEligible`, T-1222).
   */
  async scanSkills(overrides?: { projectSkillsDir?: string }): Promise<SkillEntry[]> {
    const skillMap = new Map<string, SkillEntry>();

    // Load in ascending precedence order so higher-precedence overwrites lower.
    const tiers: Array<[string, SkillEntry["source"]]> = [
      [this.options.bundledSkillsDir, "bundled"],
      [this.options.userSkillsDir, "user"],
    ];
    const projectSkillsDir = overrides?.projectSkillsDir ?? this.options.projectSkillsDir;
    if (projectSkillsDir) {
      tiers.push([projectSkillsDir, "project"]);
    }
    for (const [dir, source] of tiers) {
      await this.scanDir(dir, source, skillMap);
    }
    return [...skillMap.values()];
  }

  /**
   * Every bundled skill on its own, before any gate and whether or not another tier replaces it — what the owner can
   * turn on and off.
   */
  async scanBundled(): Promise<SkillEntry[]> {
    const skillMap = new Map<string, SkillEntry>();
    await this.scanDir(this.options.bundledSkillsDir, "bundled", skillMap);
    return [...skillMap.values()];
  }

  /**
   * The eligibility layer: applies the owner's switches and the gate (bins + env) to scanned entries, at the moment
   * of the call.
   */
  async selectEligible(entries: readonly SkillEntry[]): Promise<SkillEntry[]> {
    const disabled = await this.disabledSkills();
    const eligible: SkillEntry[] = [];
    for (const entry of entries) {
      if (isTurnedOff(entry, disabled)) {
        this.options.logger?.info("skills.turned_off.excluded", { name: entry.name });
      } else if (isEligible(entry.metadata)) {
        eligible.push(entry);
      } else {
        this.options.logger?.info("skills.gating.excluded", { name: entry.name, source: entry.source });
      }
    }
    this.options.logger?.info("skills.loaded", { count: eligible.length });
    return eligible;
  }

  /**
   * The shared and project skills that passed the scan and are left out only because a requirement is missing — the
   * complement of `loadEligibleSkills` in those two tiers. For the owner's screens: the model is never told that such
   * a skill exists. Bundled ones are not here, because `BuiltinSkillAdmin.list` answers for that tier with its switch.
   */
  async unmetSkills(overrides?: { projectSkillsDir?: string }): Promise<UnmetSkillEntry[]> {
    return (await this.scanSkills(overrides))
      .filter((entry) => entry.source !== "bundled" && !isEligible(entry.metadata))
      .map((entry) => ({ entry, ...getMissingNames(entry.metadata) }));
  }

  /**
   * Finds **one eligible skill** by name. Returns undefined if none.
   *
   * The key is that the search runs only over the `loadEligibleSkills()` result. That list already
   * contains only skills that passed gating (`isEligible`) and the injection scan, so "a skill
   * filtered out by gating cannot be looked up" holds **without a separate verdict**. The caller
   * (`skill_view`) does not distinguish "not found" from "gated out". Distinguishing them would
   * expose the skill's existence itself.
   *
   * Each call rescans the disk. No cache is kept because calls are infrequent (zero to a few per
   * run), and rescanning means **newly added skills become visible without a restart**.
   */
  async findEligibleSkill(
    name: string,
    overrides?: { projectSkillsDir?: string },
  ): Promise<SkillEntry | undefined> {
    const skills = await this.loadEligibleSkills(overrides);
    return skills.find((skill) => skill.name === name);
  }

  /**
   * Whether `name` is missing from the eligible skills because the owner turned it off. A name another tier provides
   * is not: that skill is what the name means here.
   */
  async isSkillTurnedOff(name: string, overrides?: { projectSkillsDir?: string }): Promise<boolean> {
    const disabled = await this.disabledSkills();
    if (!disabled.has(name)) return false;
    return (await this.scanSkills(overrides)).some((entry) => entry.name === name && isTurnedOff(entry, disabled));
  }

  /**
   * The env var names the session's shell loses because the bundled skill that asked for them (`requires.env`) was
   * turned off. A name an eligible skill still asks for is not among them. The bundled tier is read on its own:
   * turning off a skill that another tier replaces withdraws its keys too.
   */
  async withdrawnEnvNames(overrides?: { projectSkillsDir?: string }): Promise<ReadonlySet<string>> {
    const disabled = await this.disabledSkills();
    if (disabled.size === 0) return new Set();
    const names = new Set(
      (await this.scanBundled()).filter((entry) => isTurnedOff(entry, disabled)).flatMap(requiredEnv),
    );
    if (names.size === 0) return names;
    for (const key of (await this.loadEligibleSkills(overrides)).flatMap(requiredEnv)) names.delete(key);
    return names;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async disabledSkills(): Promise<ReadonlySet<string>> {
    return (await this.options.disabledSkills?.()) ?? new Set();
  }

  /**
   * The project tier's approval record. `manifest` is `undefined` when it is broken, unreadable, has no known place
   * or was written by a newer build — then no project skill loads (no evidence of approval), and a warning names
   * the folder so the owner can see why. A newer build's record is logged once per load after the scan
   * (`skills.approval_record.newer`, T-1616), so `newer` carries its kind there.
   */
  private projectApprovals(dir: string): { manifest?: ApprovalManifest; newer?: Extract<ApprovalRecordRead, { kind: "newer" }> } {
    const recordFile = this.options.approvalsFileFor(dir);
    if (recordFile === undefined) {
      this.options.logger?.warn("skills.approval_record.unlocated", { dir });
      return {};
    }
    let read: ApprovalRecordRead;
    try {
      read = readApprovalRecord(recordFile);
    } catch (error) {
      this.options.logger?.warn("skills.approval_record.unreadable", { dir, reason: errorMessage(error) });
      return {};
    }
    if (read.kind === "read") return { manifest: read.manifest };
    if (read.kind === "newer") return { newer: read };
    this.options.logger?.warn("skills.approval_record.corrupted", { dir });
    return {};
  }

  private async scanDir(
    dir: string,
    source: SkillEntry["source"],
    skillMap: Map<string, SkillEntry>,
  ): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      // Directory doesn't exist or isn't readable — silently skip.
      return;
    }
    const record = source === "project" ? this.projectApprovals(dir) : undefined;
    const approvals = record?.manifest;
    // Folders a newer build's record keeps off: counted into one line instead of one "unapproved" line each — they
    // are not unapproved, the record is just one this build does not read (T-1616).
    let offByNewerRecord = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      // Dot-prefixed directories are not skills. If `.pending` (drafts awaiting approval) or `.trash`
      // (deleted, kept aside) entered the catalog, **unapproved skills would be activated**. That is
      // the reason this rule exists.
      //
      // ⚠️ Even without this rule, `.pending/<name>/SKILL.md` was not loaded (measured 2026-08-10).
      // But that was **by chance**: this scan does not recurse, so it cannot see one level down,
      // while `.hidden/SKILL.md` (a direct child) was actually loaded. Relying on chance means that a
      // change such as introducing recursion or altering the layout would silently break it, in the
      // direction that disables the approval gate.
      if (entry.name.startsWith(".")) continue;

      const skillDir = path.join(dir, entry.name);
      const skillMdPath = path.join(skillDir, "SKILL.md");
      // Checked before reading the file: an unapproved folder is never obeyed, so its content does not matter.
      if (source === "project" && !isSkillApproved(approvals, entry.name)) {
        if (fs.existsSync(skillMdPath)) {
          if (record?.newer !== undefined) offByNewerRecord += 1;
          else this.options.logger?.warn("skills.unapproved_excluded", { name: entry.name, dir });
        }
        continue;
      }

      let content: string;
      try {
        content = await fs.promises.readFile(skillMdPath, "utf-8");
      } catch {
        continue; // No SKILL.md in this subdirectory — skip.
      }

      const result = parseFrontmatter(content);
      if (!result.ok) {
        this.logParseFailure(skillMdPath, source, result.failure);
        continue;
      }
      const parsed = result.value;
      // Skill contamination scan (WS-2 D5). The verdict rule is owned by `core/skills/content-gate.ts`.
      // `/skills approve` (at approval time) uses **the same function**. Duplicating it would split the
      // two criteria, and split criteria are a security defect in themselves (a skill that passed
      // approval but is excluded by the loader vanishes, and the user does not know why).
      if (this.options.injectionScan?.enabled !== false) {
        const verdict = evaluateSkillContent(parsed);
        if (!verdict.ok) {
          this.options.logger?.warn("security.injection.skill_excluded", {
            skillName: parsed.name,
            source,
            signatureIds: verdict.signatureIds,
          });
          continue;
        }
      }

      skillMap.set(parsed.name, {
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        dirPath: skillDir,
        metadata: parsed.metadata,
        source,
      });
    }
    if (record?.newer !== undefined) {
      this.options.logger?.warn("skills.approval_record.newer", {
        dir,
        kind: record.newer.newer.kind,
        excluded: offByNewerRecord,
      });
    }
  }

  /**
   * A broken `metadata` is raised as a **warning**, because its severity differs from the other
   * parse failures. A SKILL.md without frontmatter is simply not a skill (info), but a broken
   * `metadata` is a state where "gating was declared but has been lost". Passing it over silently
   * would return to the earlier behavior of exposing the skill without its requirements being
   * checked, and the user would not know why the skill disappeared.
   */
  private logParseFailure(
    skillMdPath: string,
    source: SkillEntry["source"],
    failure: FrontmatterFailure,
  ): void {
    if (failure.kind === "malformed_metadata") {
      this.options.logger?.warn("skills.metadata.malformed", {
        path: skillMdPath,
        source,
        reason: failure.reason,
      });
      return;
    }
    this.options.logger?.info("skills.parse.skipped", {
      path: skillMdPath,
      reason: failure.kind,
    });
  }
}
