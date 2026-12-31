/**
 * core/config/data-layout.ts
 *
 * **Every path** under the sponge data folder (`~/.sponge` or `SPONGE_DATA_DIR`) comes from here.
 * Pure functions, no IO — the data folder location itself is passed in (only `getDefaultDataDir`
 * in `platform/config/default-paths.ts` reads environment variables).
 *
 * File names are never joined elsewhere with `path.join`; changing the layout must touch only this file
 * (enforced by `test/tooling/data-layout-literals.test.ts`). It lives in `core` because the seal decision
 * (`core/security`) and boundary computation (`app/security`) also need to know where config files are,
 * but `core` cannot import `platform`.
 *
 * Layout — grouped by kind. The only things the agent may read are `projects/<name>/` (home) and the
 * shared zone `shared/`; everything else is sealed (`core/security/sandbox-defaults.ts`). The reason
 * sponge-written state lives outside the home folder is spec WM-02.
 *
 *   config/   sponge.config.json · tool-policy.yaml · hooks/
 *   state/    projects.json · profiles.json · cache/model-cache.json · system-jobs.json · system-jobs-runs.jsonl
 *             secrets.json · secret-values.json
 *             projects/<name>/  project.json · skill-approvals.json · sessions.json · sessions/<sessionId>.jsonl · cron.json
 *                               · missed-notifications.json(.taken) · snapshots/ · structure-review/
 *                               · system-jobs.json · system-jobs-runs.jsonl · browser-sites.json · web-grants.json · browser-visits.jsonl
 *                               · browser-steps/<YYYY-MM-DD>/ (screenshots the model looked at, kept 7 days)
 *                               · browser/
 *                               · <file>.corrupt-<ms> (broken files moved aside — `quarantinedFiles`)
 *             archive/<name>-<stamp>/  home/ · state/ · shared/ — a deleted project's folders, moved here as-is
 *             cli-work/  oneshot/ · web-search/ — the fixed, empty working folders of the Claude Code CLI calls that
 *                        have no project (T-1884)
 *             cli-files/  what a running `claude` is started with: MCP config, long system prompt (T-2366). Emptied at start
 *             sandbox-files/  what a Linux shell's sandbox is started with: the seccomp filter (T-2367). Emptied at start
 *   logs/     gateway.log · gateway-boot.log · daemon.log · cli.log (every `sponge chat` window appends to it, and so does a `sponge` command with a record)
 *   run/      gateway.pid
 *   shared/   the zone every project reads (spec PM-18, PM-19)
 *             USER.md   the user profile — loaded into every project; only its dedicated tool writes it (spec PM-20)
 *             <name>/   one project's shared folder — only that project writes it; made on its first write
 *             skills/   user skills — read-only for every session
 *   projects/<name>/   project folder (home) · skills/ (project skills — their approval record is in the state folder)
 *
 * `shared/` holds project folders and other entries side by side, so a project may not take the name of
 * another folder there (`isReservedProjectName`). `USER.md` needs no such entry: a project name cannot
 * contain a dot (`core/routing/session-key.ts`).
 */
import path from "node:path";
import { PROJECT_SKILLS_DIR } from "../projects/instruction-layer.js";

/**
 * A state file that is moved aside to `<file>.corrupt-<ms>` when it is found broken
 * (`platform/fs/json-file.ts`). `holdsUserData` says what the copy holds: the user's own data
 * (schedules, undelivered notifications, pre-write originals) is never aged out by retention;
 * rebuildable state is (`app/system-jobs/jobs/retention.ts`). A file a newer build wrote is never moved aside — it
 * stays read-only (`contracts/persisted-format.ts`, T-1542; the covered files are listed in
 * `platform/config/persisted-format-scan.ts`).
 */
export type QuarantinedFile = { readonly file: string; readonly holdsUserData: boolean };

/** One project's sponge state, which the agent cannot read. Distinct from the project folder (home). */
export type ProjectStateLayout = {
  readonly dir: string;
  /** Project settings and persistent approval records. */
  readonly manifestFile: string;
  /**
   * Which project skills a person approved (`/skills approve`; the loader loads no project skill without an entry,
   * T-1179). In the state folder, not next to the skills in the home: the owner's chat writes the home with file
   * tools and the shell (spec PM-02), so a record there needed defenses of its own; here the seal covers it (spec
   * WM-02, T-1559). Its own file, not a field of `manifestFile`: the `/skills` commands and the grant stores would
   * otherwise rewrite one file from two writers.
   */
  readonly skillApprovalsFile: string;
  readonly missedInboxFile: string;
  /** The inbox while it is being delivered: moved here by `take`, removed once delivery is confirmed. */
  readonly missedInboxTakenFile: string;
  /** Session list: this project's session keys (channel seats) → the conversation each one shows. */
  readonly sessionStoreFile: string;
  /** This project's conversations (`sessionId` → its record), whichever seat shows them. */
  readonly conversationListFile: string;
  /** Folder where transcripts (`<sessionId>.jsonl`) accumulate. */
  readonly transcriptsDir: string;
  /** Scheduled jobs set in this project. */
  readonly cronFile: string;
  /** When each `watch` job last ran successfully — runtime state kept out of `cronFile`. */
  readonly cronWatchFile: string;
  /** How each job's last run ended — runtime state kept out of `cronFile` (`contracts/cron/last-run.ts`). */
  readonly cronLastRunFile: string;
  /** Copies taken of managed files before they are overwritten. */
  readonly snapshotsDir: string;
  /**
   * The restore points of the after-command skeleton check, one folder per session (T-1741,
   * `platform/projects/skeleton-restore-point.ts`). In the state folder so the shell cannot remove a point, and under
   * the same data folder as the home so its hard links stay on one filesystem. A cache: it may be deleted at any time.
   */
  readonly skeletonRestoreDir: string;
  /** Managed-file writes judged contaminated, waiting for the owner's rollback decision. */
  readonly rollbackCandidatesFile: string;
  /** This project's system jobs: when each last ran, the last result, the failure backoff (overwritten). */
  readonly systemJobsFile: string;
  /** This project's system job runs, one line each with LLM calls and tokens (appended). */
  readonly systemJobRunsFile: string;
  /**
   * The project browser's Chrome profile (spec PM-27, T-046). In the state folder so the sealed zone keeps the
   * agent's shell and file tools out of its cookies; one per project so projects share no login.
   */
  readonly browserProfileDir: string;
  /** The running project Chrome: its pid and profile path, read at gateway start to close a leftover one. */
  readonly browserPidFile: string;
  /**
   * What the browser tools remember about each site (T-1473): last visit, which window read it, last block. Next to
   * the approvals in `project.json` and outside `browser/`, so clearing the login state does not take it along.
   */
  readonly browserSitesFile: string;
  /**
   * The persistent web address approvals (spec PM-33). Beside the approvals in `project.json`, not in it, so a build
   * that does not know them keeps writing `project.json` (`contracts/security/web-grants.ts`).
   */
  readonly webGrantsFile: string;
  /**
   * Where the project browser went (T-1501): one line per move of a window and per refused `browser_open`, appended
   * and rotated by size. Outside `browser/`, so clearing the login state keeps it; never loaded into a session.
   * Not in `quarantinedFiles`: a broken line is skipped on reading and the file is never moved aside.
   */
  readonly browserVisitsFile: string;
  /**
   * The step log of the browser (T-1868): every picture a screenshot showed the model, in one folder per UTC day
   * (`<YYYY-MM-DD>/<HH-MM-SS-mmm>.jpg`). Next to the visit log and sealed like it, so a logged-in page the model looked
   * at does not land in the home folder where the agent's shell and file tools read. The state retention job removes
   * day folders past 7 days. Only a screenshot the user asked to keep goes to the home folder.
   */
  readonly browserStepsDir: string;
  /**
   * The pictures the user attached to a turn (T-2229), in one folder per UTC day like `browserStepsDir`
   * (`<YYYY-MM-DD>/<HH-MM-SS-mmm>-<8 hex>.<jpg|png>`, `core/sessions/turn-picture-id.ts`). Sealed with the rest of the
   * state folder, so no agent tool reads another conversation's pictures. The transcript holds only their ids.
   */
  readonly turnPicturesDir: string;
  /**
   * The files the user sent on a channel (T-2398), in one folder per UTC day like `turnPicturesDir`, under the names they
   * came with (`<YYYY-MM-DD>/<name>`, `core/sessions/received-file-name.ts`). Sealed like the pictures.
   */
  readonly receivedFilesDir: string;
};

/**
 * One project's structure review files (spec WM-04). They sit in the state folder, not the project
 * folder: a plan the agent could edit would not be the plan the user is shown.
 */
export type StructureReviewLayout = {
  readonly dir: string;
  /** When the review last reached an answer. */
  readonly stateFile: string;
  /** The one proposal waiting for the user. */
  readonly proposalFile: string;
  /** The last application, kept for undo. */
  readonly appliedFile: string;
};

/**
 * Where one deleted project is kept. It sits under `state/`, so it is sealed for reads and writes
 * like the rest of sponge's state, and it is **not** under `state/projects/`, so the stores that
 * list that folder never take an archive for a project.
 */
export type ProjectArchiveLayout = {
  readonly dir: string;
  /** The former project folder (home). */
  readonly homeDir: string;
  /** The former per-project state folder. */
  readonly stateDir: string;
  /** The former shared folder. Absent from the archive when the project never shared anything. */
  readonly sharedDir: string;
};

export type DataLayout = {
  readonly root: string;
  /** Config: if the agent edits these, the guardrails change. The whole folder is write-denied. */
  readonly configDir: string;
  /** State written by sponge. The whole folder is write-denied. */
  readonly stateDir: string;
  /** Parent of the per-project state folders. */
  readonly projectStatesDir: string;
  /** Parent of the archives of deleted projects. */
  readonly archiveDir: string;
  readonly configFile: string;
  readonly toolPolicyFile: string;
  readonly userHooksDir: string;
  readonly projectRegistryFile: string;
  readonly profilesFile: string;
  readonly modelCacheFile: string;
  /** Which secrets are stored and where, without their values (`contracts/secrets/secret-files.ts`). */
  readonly secretListFile: string;
  /** The secrets kept in a file instead of the keychain. Not in `quarantinedFiles`: a broken one is never moved aside. */
  readonly secretValuesFile: string;
  /** Global system jobs: when each last ran (overwritten). Per-project ones sit in `projectState`. */
  readonly systemJobsFile: string;
  /** Global system jobs: one line per run (appended). */
  readonly systemJobRunsFile: string;
  readonly gatewayLogFile: string;
  readonly gatewayBootLogFile: string;
  readonly daemonLogFile: string;
  /** Structured log of the CLI windows; every window process appends to this one file. */
  readonly cliLogFile: string;
  readonly gatewayPidFile: string;
  /** The zone every project reads: the per-project shared folders and the user skills. */
  readonly sharedDir: string;
  readonly userSkillsDir: string;
  /** The user profile, directly under the shared zone. */
  readonly userProfileFile: string;
  /** Parent of the project folders (homes). */
  readonly projectsDir: string;
  /**
   * The working folder of every claudecode one-shot call that names none (`toolsDisabled`, no `workingDir`). The CLI
   * keeps one `~/.claude/projects/<folder>` per working folder it starts in, so one fixed folder per kind of call keeps
   * that to one, where a fresh temp folder per call left one more behind each time (T-1884). Inside the sealed state
   * folder, so no agent tool can fill it; the assembly makes it, nothing removes it.
   */
  readonly oneshotCliWorkDir: string;
  /** The same for the claude-native web search (`--tools WebSearch` only, so it writes nothing there either). */
  readonly webSearchCliWorkDir: string;
  /**
   * Where the claudecode executor writes the files a `claude` process reads at its start. In the state folder because
   * `claude` obeys them outside the kernel boundary, so no session may write there (spec PM-35, T-2366). Rules of the
   * folder: `adapters/providers/claudecode/child-files.ts`.
   */
  readonly cliFilesDir: string;
  /**
   * Where `platform/sandbox/spawn-sandboxed.ts` puts the files a Linux shell's sandbox is started with. In the state
   * folder for the same reason as `cliFilesDir`: a session that could write there could change another shell's boundary
   * (spec PM-35, T-2367).
   */
  readonly sandboxFilesDir: string;
  /** Folder inspected by the file permission audit (`platform/security/fs-audit.ts`). */
  readonly auditStateDir: string;
  readonly auditSessionsDir: string;
  /** Project folder (home) — where the agent reads and writes without asking. */
  projectHome(name: string): string;
  /** A project's skills folder, inside its home. */
  projectSkillsDir(name: string): string;
  /**
   * The approval record of the project whose skills folder is exactly `skillsDir`, or `undefined` for any other path
   * (another spelling, a subfolder, the user skills). The skill code is handed the folder only; answering from the
   * one place that builds both paths keeps a folder from ever being paired with another project's record.
   */
  skillApprovalsFileOf(skillsDir: string): string | undefined;
  /**
   * One project's shared folder — the only place in the shared zone that project may write.
   * **Throws** for a reserved name: returning the path would hand the user skills folder out as a
   * write root.
   */
  projectShared(name: string): string;
  projectState(name: string): ProjectStateLayout;
  /** One project's structure review files, inside its state folder. */
  projectStructureReview(name: string): StructureReviewLayout;
  /** Archive of one deletion. `stamp` tells apart repeated deletions of the same name. */
  projectArchive(name: string, stamp: string): ProjectArchiveLayout;
};

/**
 * Name of the default data folder under the home directory (`~/.sponge`). Two places read it and
 * must agree: where the data folder is when `SPONGE_DATA_DIR` is unset (`platform/config/default-paths.ts`)
 * and the seal that always covers the original install (`core/security/sandbox-defaults.ts`). When each
 * wrote its own literal, changing one would have silently unsealed the original install for users who
 * set `SPONGE_DATA_DIR` (the 2026-09-28 F-8 hole).
 */
export const DEFAULT_DATA_DIR_NAME = ".sponge";

/**
 * Whether a project name is safe as a single path segment. The naming rules themselves are set by
 * `normalizeProjectId` in `core/routing/session-key.ts`. This is the final check, ensuring no path
 * outside the data folder is built even if a value skipped that validation.
 */
function assertPathSegment(name: string): void {
  if (!isPathSegment(name)) {
    throw new Error(`Invalid name for a data path: "${name}"`);
  }
}

function isPathSegment(name: string): boolean {
  return !(name === "" || name === "." || name === ".." || /[/\\]/.test(name));
}

/**
 * Names directly under the shared zone that are not project folders. A project with one of these names
 * would own that folder as its shared folder, so the name cannot be a project.
 */
const RESERVED_SHARED_NAMES: readonly string[] = ["skills"];

/**
 * Whether a project name collides with a non-project entry of the shared zone. Case is ignored: on a
 * case-insensitive filesystem `Skills` and `skills` are one folder.
 */
export function isReservedProjectName(name: string): boolean {
  return RESERVED_SHARED_NAMES.includes(name.toLowerCase());
}

export function dataLayout(dataDir: string): DataLayout {
  const projectsDir = path.join(dataDir, "projects");
  const configDir = path.join(dataDir, "config");
  const stateDir = path.join(dataDir, "state");
  const logsDir = path.join(dataDir, "logs");
  const projectStatesDir = path.join(stateDir, "projects");
  const archiveDir = path.join(stateDir, "archive");
  const sharedDir = path.join(dataDir, "shared");
  const projectHome = (name: string): string => {
    assertPathSegment(name);
    return path.join(projectsDir, name);
  };
  const projectSkillsDir = (name: string): string => path.join(projectHome(name), PROJECT_SKILLS_DIR);
  const projectState = (name: string): ProjectStateLayout => {
    assertPathSegment(name);
    const dir = path.join(projectStatesDir, name);
    return {
      dir,
      manifestFile: path.join(dir, "project.json"),
      skillApprovalsFile: path.join(dir, "skill-approvals.json"),
      missedInboxFile: path.join(dir, "missed-notifications.json"),
      missedInboxTakenFile: path.join(dir, "missed-notifications.json.taken"),
      sessionStoreFile: path.join(dir, "sessions.json"),
      conversationListFile: path.join(dir, "conversations.json"),
      transcriptsDir: path.join(dir, "sessions"),
      cronFile: path.join(dir, "cron.json"),
      cronWatchFile: path.join(dir, "cron-watch.json"),
      cronLastRunFile: path.join(dir, "cron-last-run.json"),
      snapshotsDir: path.join(dir, "snapshots"),
      skeletonRestoreDir: path.join(dir, "skeleton-restore"),
      rollbackCandidatesFile: path.join(dir, "rollback-candidates.json"),
      systemJobsFile: path.join(dir, "system-jobs.json"),
      systemJobRunsFile: path.join(dir, "system-jobs-runs.jsonl"),
      browserProfileDir: path.join(dir, "browser", "profile"),
      browserPidFile: path.join(dir, "browser", "chrome.pid"),
      browserSitesFile: path.join(dir, "browser-sites.json"),
      webGrantsFile: path.join(dir, "web-grants.json"),
      browserVisitsFile: path.join(dir, "browser-visits.jsonl"),
      browserStepsDir: path.join(dir, "browser-steps"),
      turnPicturesDir: path.join(dir, "turn-pictures"),
      receivedFilesDir: path.join(dir, "received-files"),
    };
  };
  return {
    root: dataDir,
    configDir,
    stateDir,
    projectStatesDir,
    archiveDir,
    configFile: path.join(configDir, "sponge.config.json"),
    toolPolicyFile: path.join(configDir, "tool-policy.yaml"),
    userHooksDir: path.join(configDir, "hooks"),
    projectRegistryFile: path.join(stateDir, "projects.json"),
    profilesFile: path.join(stateDir, "profiles.json"),
    modelCacheFile: path.join(stateDir, "cache", "model-cache.json"),
    secretListFile: path.join(stateDir, "secrets.json"),
    secretValuesFile: path.join(stateDir, "secret-values.json"),
    systemJobsFile: path.join(stateDir, "system-jobs.json"),
    systemJobRunsFile: path.join(stateDir, "system-jobs-runs.jsonl"),
    gatewayLogFile: path.join(logsDir, "gateway.log"),
    gatewayBootLogFile: path.join(logsDir, "gateway-boot.log"),
    daemonLogFile: path.join(logsDir, "daemon.log"),
    cliLogFile: path.join(logsDir, "cli.log"),
    gatewayPidFile: path.join(dataDir, "run", "gateway.pid"),
    sharedDir,
    userSkillsDir: path.join(sharedDir, "skills"),
    userProfileFile: path.join(sharedDir, "USER.md"),
    projectsDir,
    oneshotCliWorkDir: path.join(stateDir, "cli-work", "oneshot"),
    webSearchCliWorkDir: path.join(stateDir, "cli-work", "web-search"),
    cliFilesDir: path.join(stateDir, "cli-files"),
    sandboxFilesDir: path.join(stateDir, "sandbox-files"),
    auditStateDir: stateDir,
    auditSessionsDir: projectStatesDir,
    projectHome,
    projectShared(name) {
      assertPathSegment(name);
      if (isReservedProjectName(name)) {
        throw new Error(`Reserved name has no shared folder: "${name}"`);
      }
      return path.join(sharedDir, name);
    },
    projectSkillsDir,
    skillApprovalsFileOf(skillsDir) {
      // Exact match only: a name taken from the path is trusted only when it builds the very same path back.
      const name = path.basename(path.dirname(skillsDir));
      if (!isPathSegment(name) || projectSkillsDir(name) !== skillsDir) return undefined;
      return projectState(name).skillApprovalsFile;
    },
    projectState,
    projectStructureReview(name) {
      assertPathSegment(name);
      const dir = path.join(projectStatesDir, name, "structure-review");
      return {
        dir,
        stateFile: path.join(dir, "state.json"),
        proposalFile: path.join(dir, "proposal.json"),
        appliedFile: path.join(dir, "last-applied.json"),
      };
    },
    projectArchive(name, stamp) {
      assertPathSegment(name);
      assertPathSegment(stamp);
      const dir = path.join(archiveDir, `${name}-${stamp}`);
      return {
        dir,
        homeDir: path.join(dir, "home"),
        stateDir: path.join(dir, "state"),
        sharedDir: path.join(dir, "shared"),
      };
    },
  };
}

/**
 * The state files that are moved aside to `<file>.corrupt-<ms>` when found broken — the global ones when
 * `projectId` is undefined, otherwise that project's (its structure review files included). Retention
 * ages out copies only of the files that do not hold the user's data.
 */
export function quarantinedFiles(layout: DataLayout, projectId?: string): readonly QuarantinedFile[] {
  if (projectId === undefined) {
    return [
      { file: layout.systemJobsFile, holdsUserData: false },
      { file: layout.profilesFile, holdsUserData: false },
      { file: layout.secretListFile, holdsUserData: true },
    ];
  }
  const state = layout.projectState(projectId);
  const review = layout.projectStructureReview(projectId);
  return [
    // The user's schedules (T-1235), undelivered notifications, pre-write originals, the conversation index,
    // the web address approvals, and the structure review's plan and undo record.
    { file: state.cronFile, holdsUserData: true },
    { file: state.missedInboxFile, holdsUserData: true },
    { file: state.rollbackCandidatesFile, holdsUserData: true },
    { file: state.conversationListFile, holdsUserData: true },
    { file: state.webGrantsFile, holdsUserData: true },
    { file: review.stateFile, holdsUserData: true },
    { file: review.proposalFile, holdsUserData: true },
    { file: review.appliedFile, holdsUserData: true },
    // Rebuilt by the next run or tick.
    { file: state.sessionStoreFile, holdsUserData: false },
    { file: state.systemJobsFile, holdsUserData: false },
    { file: state.cronLastRunFile, holdsUserData: false },
    { file: state.cronWatchFile, holdsUserData: false },
    { file: state.browserSitesFile, holdsUserData: false },
  ];
}
