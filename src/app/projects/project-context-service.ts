/**
 * app/projects/project-context-service.ts
 *
 * Per-run system context assembly orchestration (loop B — read path).
 *
 * - The assembly order and the personal-layer branching rules are owned by core/projects/assembly.
 * - File IO is owned by platform/projects/store.
 * - This service only decides "what to read": in shared sessions it does **not even call the
 *   read** for personal-layer files (memory, todo, daily log) (D16). Nor for a scheduled run, whose output reaches
 *   the owner alone but where the owner is not the live input (`personalReadAllowed`, spec PM-25): it is given
 *   no memory, todo, daily log or user profile.
 * - Files of the project folder are read only through `readInjected`, whose name type comes from the file
 *   contracts marked `injected` — the same mark that makes a file an instruction file (spec PM-25).
 *   `STRUCTURE.md` is read only when the project may use that skeleton name (`skeletonNameUsable`): in an
 *   older project the user's own entry under it is held, and is neither read nor injected (T-1432).
 * - Load-time lint: while reading, it checks budget, stale, and template version
 *   and reduces them to a <project_health> signal — quality control is a by-product of every owner session.
 *   A session without the owner present (a scheduled run, third-party input) is not linted at all (T-1854).
 * - The base prompt (first in stable) differs per project, so it is rendered here: it takes only
 *   the name, folder path, `reach`, the guide table of contents fixed at startup, and the shared zone.
 * - The list of projects that share something is read **at every assembly** (a shared folder appears on
 *   a project's first write) and only for sessions whose output reaches the owner alone. A failed read
 *   drops that list, not the assembly.
 *   The wording and assembly rules are in `core/projects/base-prompt.ts`.
 * - The user profile (`USER.md`, spec PM-20) is read **at every assembly** too, so a hand edit shows in
 *   the next turn, and only for sessions whose output reaches the owner alone — the owner's 1:1
 *   conversation and scheduled runs. A failed read drops the profile, not the assembly.
 * - What the browser tools remember per site (`<browser_sites>`, T-1473) is read at every assembly for the same
 *   sessions, scheduled runs included: the tools wrote it, not the owner or the agent, so it is not personal
 *   memory (spec PM-25), and it carries no free text. A failed read drops the block, not the assembly.
 */
import {
  NARROWEST_TRUST,
  type AssembledContext,
  type InputTrust,
  type LintFinding,
  type OutputReach,
  type SessionTrust,
} from "../../contracts/projects/context.js";
import { personalReadAllowed } from "../../core/projects/personal-layer.js";
import { CURRENT_TEMPLATE_VERSION, type ProjectManifest } from "../../contracts/projects/manifest.js";
import {
  assembleMainContext,
  assembleSharedContext,
  type StableParts,
  type PersonalParts,
} from "../../core/projects/assembly.js";
import type { InjectedFileName } from "../../core/projects/file-contracts.js";
import { offersGuide, renderBasePrompt, type BasePromptTemplate } from "../../core/projects/base-prompt.js";
import { renderSharedProjects } from "../../core/projects/shared-projects.js";
import { viewUserProfile, type UserProfileView } from "../../core/projects/user-profile.js";
import type { UserProfileStorePort } from "../../contracts/projects/user-profile.js";
import { lintProject, renderProjectHealth, userFindings } from "../../core/projects/lint.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import {
  dailyLogAfterReset,
  withoutChannelEntries,
  localDayKey,
  INJECT_ENTRY_MAX_CHARS,
  tailEntries,
  TODAY_INJECT_ENTRIES,
  YESTERDAY_FALLBACK_ENTRIES,
} from "../../core/projects/daily-log.js";
import {
  earlierPendingSince,
  isShortDailyLog,
  localDayDate,
  renderEarlierPending,
  summaryVisibleAfterReset,
} from "../../core/projects/daily-summary.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { PromptTemplate } from "../../core/text/prompt-template.js";
import type { SiteExperiencePort } from "../../contracts/browser/site-experience.js";
import { renderBrowserSites } from "../../core/browser/site-experience.js";
import { errorMessage } from "../../contracts/errors.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const TODO_LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const TODO_DONE_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\[[xX]\]/;
const THEMATIC_BREAK = /^\s*([-*_])(?:\s*\1){2,}\s*$/;

/**
 * Counts open items in todo.md. sponge does not dictate the notation, so any list line (bullet or
 * numbered, nested too) that is not marked done (`[x]`) counts; headings, prose, blank lines and
 * thematic breaks do not.
 */
export function countOpenTodoItems(todoMd: string): number {
  return todoMd
    .split("\n")
    .filter((line) => TODO_LIST_LINE.test(line) && !TODO_DONE_LINE.test(line) && !THEMATIC_BREAK.test(line)).length;
}

/** The fixed sentences of the `<shared_projects>` and `<project_health>` blocks (`prompts/*.md`). */
export interface ContextBlockPrompts {
  readonly sharedProjectsUsage: string;
  readonly projectHealth: PromptTemplate;
}

/**
 * Takes the project skill folder (only bundled and user tiers if absent) and returns the skill
 * metadata prompt.
 */
export type SkillsPromptSource = (projectSkillsDir: string | undefined) => Promise<string | undefined>;

/**
 * Asks for the project's missing daily summaries to be written. Returns nothing on purpose: the request
 * waits for this run to end and for any other project's model job, so assembly must never wait for it.
 */
export interface DailySummaryPreparer {
  prepare(projectId: string): void;
}

export class ProjectContextService {
  private readonly store: ProjectStore;
  private readonly skillsPrompt: SkillsPromptSource;
  private readonly basePrompt: BasePromptTemplate | undefined;
  private readonly guideToc: string | undefined;
  private readonly blockPrompts: ContextBlockPrompts;
  private readonly logger: StructuredLogger;
  private readonly sessionResetAt: ((sessionKey: string) => number | undefined) | undefined;
  private readonly sessionChannelLabel: ((sessionKey: string) => string) | undefined;
  private readonly structureRevertedPending: ((projectId: string) => boolean) | undefined;
  private readonly userProfile: Pick<UserProfileStorePort, "read"> | undefined;
  private readonly dailySummary: DailySummaryPreparer | undefined;
  private readonly skeletonNameUsable: ((projectId: string, name: string) => boolean) | undefined;
  private readonly browserSites: Pick<SiteExperiencePort, "read"> | undefined;

  constructor(options: {
    store: ProjectStore;
    /** Source of the skill metadata prompt — injected by the assembly point (`bootstrap/skills.ts`). */
    skillsPrompt: SkillsPromptSource;
    /**
     * Base prompt — the entry point reads it from `prompts/` and injects it. If absent, that slot is empty
     * (for tests).
     */
    basePrompt?: BasePromptTemplate | undefined;
    /**
     * Guide table-of-contents block — the entry point builds it once at startup and injects it. If absent,
     * the whole "sponge usage" section is dropped. It must come from the same single read as the
     * session executor's `sandbox.guideDir`.
     */
    guideToc?: string | undefined;
    /** Fixed sentences of the blocks this service renders — the entry point reads them from `prompts/`. */
    blockPrompts: ContextBlockPrompts;
    logger: StructuredLogger;
    /**
     * The time (ms) of the `/clear` that started the conversation the seat shows (its `logCutAt`). If
     * given, daily-log entries recorded before it are not injected (`dailyLogAfterReset`). Undefined for a
     * conversation that did not start from `/clear`: today's and yesterday's full logs are used.
     */
    sessionResetAt?: (sessionKey: string) => number | undefined;
    /**
     * The channel label the daily log writes for this session's entries (`channelLabel` of the recorder).
     * If given, those entries are left out of the injected tail: the session's own turns already reach the
     * model as its history (`withoutChannelEntries`). If absent (tests), every entry is injected.
     */
    sessionChannelLabel?: (sessionKey: string) => string;
    /**
     * Asks whether the last `STRUCTURE.md` write was reverted. The write-watch hook sets the flag. Assembly only
     * asks and never clears it: the `/context` breakdown assembles too, and the notice is told once — so the run
     * path clears it after a run's assembly carried it (`structureRevertedShown`, T-1899).
     */
    structureRevertedPending?: (projectId: string) => boolean;
    /**
     * Where the user profile is read from. If absent, no profile is loaded (tests, and assemblies
     * that do not know the shared zone).
     */
    userProfile?: Pick<UserProfileStorePort, "read">;
    /**
     * Gets yesterday's daily summary written when it is missing (the `daily-summary` system job). If absent
     * (tests), a long log of yesterday reaches the prompt as its tail.
     */
    dailySummary?: DailySummaryPreparer;
    /**
     * Whether sponge may use a skeleton name in this project (`SkeletonNames.usable`). Asked before reading
     * `STRUCTURE.md`: in a project older than that name, an entry under it may be the user's (held, T-1424),
     * and it is then never read as sponge's structure doc. It answers `false` when the record cannot be used or
     * written, so the file is not injected either; an IO error is thrown out of the assembly. If absent (tests),
     * the file is read as before.
     */
    skeletonNameUsable?: (projectId: string, name: string) => boolean;
    /** What the browser tools remember per site (T-1473). If absent (tests), no `<browser_sites>` block. */
    browserSites?: Pick<SiteExperiencePort, "read">;
  }) {
    this.browserSites = options.browserSites;
    this.skeletonNameUsable = options.skeletonNameUsable;
    this.dailySummary = options.dailySummary;
    this.structureRevertedPending = options.structureRevertedPending;
    this.userProfile = options.userProfile;
    this.store = options.store;
    this.skillsPrompt = options.skillsPrompt;
    this.basePrompt = options.basePrompt;
    this.guideToc = options.guideToc;
    this.blockPrompts = options.blockPrompts;
    this.logger = options.logger;
    this.sessionResetAt = options.sessionResetAt;
    this.sessionChannelLabel = options.sessionChannelLabel;
  }

  /**
   * Returns the assembled result **together with the pre-assembly parts**. This is the run path's entry
   * and a **hot path** (every run passes through it); the assembly itself is done by
   * `assembleMainContext`/`assembleSharedContext`, so exposing the parts does not change it.
   *
   * `context` merges the parts into two strings, so the part boundaries are lost there.
   * Diagnostics such as the `/usage` context chapter need those boundaries to say "what filled the context".
   * Splitting the merged string back apart (string to tag parsing) is impossible because
   * `runtimePrompt` and `skillsPrompt` have no tags, so the parts collected at assembly time are passed
   * through as-is.
   */
  /**
   * Whether the assembly for this session includes the usage section — the same condition `renderBasePrompt` uses
   * (`offersGuide`: a registered project, output reaching only the owner, a guide TOC). The conversation line adds
   * the owner's guide sentence only then (`renderConversationLine`), so it never points at a guide the prompt lacks.
   * A method beside the assembly, not a field of its result, so the assembled parts stay what they were.
   */
  guideOffered(params: { sessionKey: string; reach?: OutputReach }): boolean {
    if (!this.basePrompt) return false;
    const projectId = projectIdOfSessionKey(params.sessionKey);
    const manifestResult = this.store.loadManifest(projectId);
    if (!manifestResult.ok) return false;
    const project = { name: manifestResult.value.name, dir: this.store.projectDir(projectId) };
    return offersGuide({ project, reach: params.reach ?? "third-party", guideToc: this.guideToc });
  }

  async assembleWithParts(params: {
    sessionKey: string;
    /**
     * The only axis that gates **reads** of the personal layer (memory, todo, daily log): "is this session's
     * output seen only by the owner?". If omitted, it is `"third-party"`: with no information, it closes
     * (fail-closed).
     *
     * Write and tool permissions are locked by `InputTrust`, not by this axis. The asymmetry is why a cron
     * session has reads open while writes stay closed.
     */
    reach?: OutputReach;
    /** Input trust. Only `"live-owner"` reads the personal memory (spec PM-25); omitted means the narrowest. */
    trust?: InputTrust;
    now?: Date;
  }): Promise<
    | {
        context: AssembledContext;
        stable: StableParts;
        /** Personal layer — exists only in owner-only sessions (the shared path has no such key at all). */
        personal?: PersonalParts;
        /**
         * The folder-health findings sponge tells the user itself (`FINDING_AUDIENCE` "user", T-1895). Only for the
         * owner talking live, like the lint itself. Assembly only reports them: the run path decides whether to tell
         * now (`app/projects/health-notice.ts`), so the `/context` breakdown, which assembles too, never tells.
         */
        healthFindings?: readonly LintFinding[];
        /**
         * The `<project_health>` line carries the one-time "STRUCTURE.md edit was reverted" notice (T-090). Assembly
         * leaves the flag set; the run path clears it on seeing this, so the `/context` breakdown never uses it up
         * (T-1899).
         */
        structureRevertedShown?: true;
      }
    | undefined
  > {
    const { sessionKey } = params;
    const reach: OutputReach = params.reach ?? "third-party";
    const now = params.now ?? new Date();
    const projectId = projectIdOfSessionKey(sessionKey);

    const manifestResult = this.store.loadManifest(projectId);
    if (!manifestResult.ok) {
      // Unregistered project (tests or arbitrary keys): assemble only the skills metadata, without the
      // project layer.
      this.logger.info("project.context.no_manifest", { projectId, reason: manifestResult.reason });
      const skillsPrompt = await this.buildSkillsPrompt(undefined);
      const stable: StableParts = { skillsPrompt };
      if (this.basePrompt) {
        stable.runtimePrompt = renderBasePrompt(this.basePrompt, { reach, guideToc: this.guideToc });
      }
      const context = assembleSharedContext(stable);
      return context.stable ? { context, stable } : undefined;
    }
    const manifest = manifestResult.value;

    const skillsPrompt = await this.buildSkillsPrompt(projectId);
    const projectMd = this.readInjected(projectId, "PROJECT.md");

    const stable: StableParts = {};
    const project = { name: manifest.name, dir: this.store.projectDir(projectId) };
    if (this.basePrompt) {
      stable.runtimePrompt = renderBasePrompt(this.basePrompt, {
        project,
        reach,
        shared: reach === "owner-only" ? this.sharedZone(projectId) : undefined,
        guideToc: this.guideToc,
      });
    }
    if (skillsPrompt) stable.skillsPrompt = skillsPrompt;
    if (projectMd) stable.projectMd = projectMd;

    // If the output can reach third parties, the personal layer is not read. Sessions whose output
    // goes only to the owner, such as cron, fall through to the path below; write and tool
    // permissions remain locked by the input trust axis either way.
    if (reach !== "owner-only") {
      const context = assembleSharedContext(stable);
      this.logContext(reach, projectId, context);
      return { context, stable };
    }

    // Only the owner talking live reads the personal memory (spec PM-25): a session whose output reaches the owner
    // alone but whose input is not the live owner (a scheduled run) is given no memory, todo, daily log or user
    // profile — they are not even read, so they cannot reach the prompt. An omitted trust is the narrowest.
    // STRUCTURE.md stays: it describes the folder, not the owner.
    const session: SessionTrust = { reach, trust: params.trust ?? NARROWEST_TRUST.trust };
    const withheld = !personalReadAllowed(session);
    const memoryMd = withheld ? undefined : this.readInjected(projectId, "memory.md");
    const todoMd = withheld ? undefined : this.readInjected(projectId, "todo.md");
    const yesterday = new Date(now.getTime() - DAY_MS);
    const daily = withheld ? undefined : this.readDaily(projectId, sessionKey, yesterday, now);
    const dailyLogs = daily?.logs;

    const structureMd = this.skeletonNameUsable?.(projectId, "STRUCTURE.md") === false
      ? undefined
      : this.readInjected(projectId, "STRUCTURE.md");
    const profile = withheld ? undefined : this.loadUserProfile(projectId);
    // The folder-health lint runs only with the owner present (T-1854). Tidying is not a scheduled job's work and
    // there is nobody to suggest it to; the owner's next live conversation lints the folder again, so no signal is
    // lost. The one-time "STRUCTURE.md edit was reverted" signal is then not reported as shown, so the run path
    // leaves it for that conversation instead of clearing it where nobody sees it (T-090).
    const health = withheld
      ? undefined
      : this.lintHealth(projectId, manifest, now, { projectMd, todoMd, memoryMd, structureMd, profile });
    const projectHealth = health?.line;
    const browserSites = this.readBrowserSites(projectId);

    const personal: PersonalParts = {
      ...(profile?.text ? { userProfile: profile.text } : {}),
      ...(structureMd ? { structureMd } : {}),
      ...(memoryMd ? { memoryMd } : {}),
      ...(daily?.summary ? { dailySummary: daily.summary } : {}),
      ...(dailyLogs ? { dailyLogs } : {}),
      ...(todoMd ? { todoMd } : {}),
      ...(browserSites ? { browserSites } : {}),
      ...(projectHealth ? { projectHealth } : {}),
    };
    const context = assembleMainContext(stable, personal);
    this.logContext(reach, projectId, context, withheld);
    return {
      context,
      stable,
      personal,
      ...(health && health.userFindings.length > 0 ? { healthFindings: health.userFindings } : {}),
      ...(health?.structureRevertedShown ? { structureRevertedShown: true } : {}),
    };
  }

  /**
   * Lints the project folder for the owner's session: the agent's findings become the `<project_health>` line, the
   * user's are returned for the notice (T-1895).
   */
  private lintHealth(
    projectId: string,
    manifest: ProjectManifest,
    now: Date,
    loaded: {
      projectMd: string | undefined;
      todoMd: string | undefined;
      memoryMd: string | undefined;
      structureMd: string | undefined;
      profile: { droppedLines: number } | undefined;
    },
  ): { line: string | undefined; userFindings: LintFinding[]; structureRevertedShown: boolean } {
    const { projectMd, todoMd, memoryMd, structureMd, profile } = loaded;
    const topLevel = this.store.listTopLevel(projectId);
    const todoStat = this.store.statProjectFile(projectId, "todo.md");
    const findings = lintProject({
      manifest,
      sizes: {
        ...(projectMd !== undefined ? { projectMd: projectMd.length } : {}),
        ...(todoMd !== undefined ? { todoMd: todoMd.length } : {}),
        ...(memoryMd !== undefined ? { memoryMd: memoryMd.length } : {}),
      },
      ...(todoMd !== undefined ? { todoOpenItems: countOpenTodoItems(todoMd) } : {}),
      ...(todoStat ? { todoAgeDays: Math.floor((now.getTime() - todoStat.mtimeMs) / DAY_MS) } : {}),
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      structure: {
        content: structureMd,
        topLevelDirs: topLevel.dirs,
        topLevelFiles: topLevel.files,
        reverted: this.structureRevertedPending?.(projectId) ?? false,
      },
      ...(profile ? { userProfile: { droppedLines: profile.droppedLines } } : {}),
      ...(projectMd !== undefined ? { projectMd } : {}),
    });
    if (findings.length > 0) {
      this.logger.info("project.context.lint", {
        projectId,
        findings: findings.map((f) => `${f.kind}:${f.target}`),
      });
    }
    const line = renderProjectHealth(findings, this.blockPrompts.projectHealth);
    return {
      line,
      userFindings: userFindings(findings),
      // Reported as shown only when the model's line carries it — a held STRUCTURE.md gets no revert notice.
      structureRevertedShown: line !== undefined && findings.some((f) => f.kind === "structure_reverted"),
    };
  }

  /** The `<browser_sites>` body, or nothing when there is no record or it cannot be read. */
  private readBrowserSites(projectId: string): string | undefined {
    if (!this.browserSites) return undefined;
    try {
      return renderBrowserSites(this.browserSites.read(projectId)) || undefined;
    } catch (error) {
      this.logger.warn("project.context.browser_sites_failed", { projectId, error: errorMessage(error) });
      return undefined;
    }
  }

  /**
   * What the prompt carries of the daily memory: yesterday as its summary, today as the tail of its log.
   *
   * Without yesterday's summary: a log shorter than the summary cap is carried whole (it was never going to
   * be summarized), and a longer one as its tail while the summary is asked for — without waiting, so this
   * turn is never held by it. A session reset (`/clear`) drops entries recorded before it
   * (`dailyLogAfterReset`) and drops yesterday's summary when the reset came on a later day; a summary this
   * session would not show is not asked for. The lint budget measures what is injected — the log files
   * themselves are skeleton the agent cannot shrink.
   *
   * Below yesterday's summary come the open task lines of the week's earlier days (`readEarlierPending`) — otherwise
   * work left unfinished two days ago would be out of the prompt, and distillation keeps no open tasks either.
   */
  private readDaily(
    projectId: string,
    sessionKey: string,
    yesterday: Date,
    now: Date,
  ): { summary?: string; logs?: string } {
    const resetAtMs = this.sessionResetAt?.(sessionKey);
    const resetAt = resetAtMs === undefined ? undefined : new Date(resetAtMs);
    const ownChannel = this.sessionChannelLabel?.(sessionKey);
    const afterReset = (log: string | undefined, date: Date): string | undefined =>
      log && resetAt !== undefined ? dailyLogAfterReset(log, date, resetAt) : log;
    // This conversation's own entries are dropped after the reset cut: its history already carries them.
    const visible = (log: string | undefined, date: Date): string | undefined => {
      const shown = afterReset(log, date);
      return shown === undefined ? undefined : withoutChannelEntries(shown, ownChannel);
    };
    const titled = (date: Date, entries: string): string =>
      `# ${localDayKey(date)}\n\n${entries}`;

    const parts: string[] = [];
    let summary: string | undefined;
    if (summaryVisibleAfterReset(yesterday, resetAt)) {
      summary = this.store.readDailySummary(projectId, yesterday)?.trim() || undefined;
      if (summary === undefined) {
        const yesterdayLog = this.store.readDailyLog(projectId, yesterday);
        const shown = visible(yesterdayLog, yesterday)?.trim() ?? "";
        if (yesterdayLog?.trim() && isShortDailyLog(yesterdayLog)) {
          if (shown) parts.push(titled(yesterday, shown));
        } else {
          if (yesterdayLog?.trim()) this.dailySummary?.prepare(projectId);
          const tail = tailEntries(shown, YESTERDAY_FALLBACK_ENTRIES, INJECT_ENTRY_MAX_CHARS);
          if (tail) parts.push(titled(yesterday, tail));
        }
      }
    }
    const todayTail = tailEntries(
      visible(this.store.readDailyLog(projectId, now), now) ?? "",
      TODAY_INJECT_ENTRIES,
      INJECT_ENTRY_MAX_CHARS,
    );
    if (todayTail) parts.push(titled(now, todayTail));
    const earlier = this.readEarlierPending(projectId, yesterday, resetAt);
    if (earlier) summary = summary ? `${summary}\n\n${earlier}` : earlier;
    return {
      ...(summary ? { summary } : {}),
      ...(parts.length > 0 ? { logs: parts.join("\n\n") } : {}),
    };
  }

  /**
   * The open task lines of the `EARLIER_PENDING_MAX_DAYS` calendar days before yesterday, as `renderEarlierPending`
   * lays them out. The days are those with a summary file, whether or not distillation has read them — it leaves
   * the summaries in place and keeps no open tasks, so a distilled day's open work would otherwise vanish. Only the
   * summary folder is listed (no log is opened). A day the session reset (`/clear`) already cut is skipped by the
   * rule that cuts yesterday's summary. Every day of this window with a log is summarized once, short or long and
   * distilled or not (`dailySummaryCandidateDays`), so a day with a log but no summary is one the job has not reached
   * yet (or whose run failed) — it gives nothing until then.
   */
  private readEarlierPending(projectId: string, yesterday: Date, resetAt: Date | undefined): string | undefined {
    const days = this.store
      .dailySummaryDates(projectId, earlierPendingSince(yesterday), localDayKey(yesterday))
      .flatMap((day) => {
        const date = localDayDate(day);
        if (date === undefined || !summaryVisibleAfterReset(date, resetAt)) return [];
        const summary = this.store.readDailySummary(projectId, date);
        return summary?.trim() ? [{ date, summary }] : [];
      });
    return renderEarlierPending(days);
  }

  /**
   * A project-folder file sponge injects. The name type is derived from the contracts marked `injected`, so
   * a file read here is by construction in the instruction layer (or the personal layer) — reading a new file
   * into the prompt without marking it does not compile.
   */
  private readInjected(projectId: string, name: InjectedFileName): string | undefined {
    return this.store.readProjectFile(projectId, name);
  }

  /**
   * The loaded part of the user profile. Called only for owner-only sessions, so a third-party session
   * never reads the file at all. `undefined` when there is no store, no file, or the read failed —
   * the profile is a preference layer, and a run must not fail because it could not be read.
   */
  private loadUserProfile(projectId: string): UserProfileView | undefined {
    if (!this.userProfile) return undefined;
    try {
      const content = this.userProfile.read();
      return content === undefined ? undefined : viewUserProfile(content);
    } catch (error) {
      this.logger.warn("project.context.user_profile_unreadable", { projectId, error: String(error) });
      return undefined;
    }
  }

  /**
   * Input of the base prompt's shared zone section. `undefined` when this project has no shared folder
   * (a name reserved in the zone) — the section's sentences would then describe a folder it cannot write.
   *
   * The block lists the **other** projects: this project's own folder is named by the section itself,
   * whether or not it exists yet. Called only for owner-only sessions, so a third-party session never
   * reads the list at all.
   */
  private sharedZone(
    projectId: string,
  ): { dir: string; projectDir: string; projectsBlock?: string } | undefined {
    const projectDir = this.store.projectSharedDir(projectId);
    if (projectDir === undefined) return undefined;
    const zone = { dir: this.store.sharedZoneDir(), projectDir };
    try {
      const others = this.store.listSharedProjects().filter((entry) => entry.name !== projectId);
      const projectsBlock = renderSharedProjects(
        others.map((entry) => ({
          name: entry.name,
          location: entry.dir,
          folders: this.sharedFolders(projectId, entry.name),
        })),
        this.blockPrompts.sharedProjectsUsage,
      );
      return projectsBlock ? { ...zone, projectsBlock } : zone;
    } catch (error) {
      // The list is a convenience; the run must not fail because one folder could not be listed.
      this.logger.warn("project.context.shared_projects_unreadable", { projectId, error: String(error) });
      return zone;
    }
  }

  /**
   * The top-level folder names of another project's shared folder, for its one-line description. A
   * failure drops only that project's folders line — the project stays listed by name and location.
   */
  private sharedFolders(projectId: string, other: string): readonly string[] | undefined {
    try {
      return this.store.listSharedFolders(other);
    } catch (error) {
      this.logger.warn("project.context.shared_folders_unreadable", {
        projectId,
        sharedProject: other,
        error: String(error),
      });
      return undefined;
    }
  }

  /**
   * The skill list. Caching (scan by stamp, eligibility on every call) is the source's business
   * (`createSkillsPromptSource`, T-1222) — this service only resolves the project skill folder.
   */
  private async buildSkillsPrompt(projectId: string | undefined): Promise<string | undefined> {
    return this.skillsPrompt(projectId ? this.store.projectSkillsDir(projectId) : undefined);
  }

  private logContext(
    reach: OutputReach,
    projectId: string,
    context: AssembledContext,
    withheld = false,
  ): void {
    this.logger.info("project.context.assembled", {
      projectId,
      reach,
      ...(withheld ? { withheld: "personal-memory" } : {}),
      stableChars: context.stable.length,
      variableChars: context.variable?.length ?? 0,
    });
  }
}
