/**
 * adapters/tools/registrations.ts
 *
 * The registration table: how each tool group is built for one session (T-1526). Beside the catalog
 * (`catalog.ts`), which holds what each tool *is*; this holds what each group *needs* and how it is wired.
 *
 * Adding a tool is registering it here — an entry in `TOOL_REGISTRATIONS` and, if it needs a dependency of its
 * own, a field in `ToolEnvironment` — plus its definition in the catalog. The session executor takes
 * `ToolEnvironment` as part of its own options and hands every entry the session handle (`ToolSession`), so it
 * is not edited for a new tool. Before this, a tool touched four places: the executor's options and its wiring
 * block, the bootstrap's option type and its body.
 *
 * Order matters only for the list a model sees; it is the order the bootstrap had (pinned by
 * `test/app/bootstrap/tool-registrations.test.ts`).
 *
 * The rule for optional dependencies is in `app/bootstrap/tools.ts`'s header: a dependency whose absence would
 * skip a check travels in one object with the feature that needs it (`cron.dryRun`), or its absence leaves the
 * tool out (the shell without a permission gate).
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { ChannelMessageOps } from "../../contracts/channels/message-ops.js";
import type { RunFileSender, ScheduledResultFiles } from "../../contracts/channels/file-send.js";
import type { ProviderId } from "../../contracts/providers/descriptor.js";
import type { CronRegistrar } from "../../contracts/cron/registrar.js";
import type { CronDryRunPort } from "../../contracts/cron/dry-run.js";
import type { DeclaredFileMoves } from "../../contracts/projects/declared-moves.js";
import type { ProjectDistillPort } from "../../contracts/projects/distill.js";
import type { OpenCreatedProject } from "../../contracts/projects/project-admin.js";
import type { ReceivedFileStore } from "../../contracts/sessions/received-file.js";
import type { TurnPictureStore } from "../../contracts/sessions/turn-picture.js";
import type { UserProfileStorePort, UserProfileVerifier } from "../../contracts/projects/user-profile.js";
import type { OwnerCommandAdmin } from "../../contracts/commands/owner-commands.js";
import type { BrowserGrantPort, BrowserPressScopes } from "../../contracts/security/browser-grants.js";
import type { SiteExperiencePort } from "../../contracts/browser/site-experience.js";
import type { BrowserVisitLogPort } from "../../contracts/browser/visit-log.js";
import type { PermissionGate } from "../../contracts/permission/types.js";
import type { WebAddressGatePort } from "../../contracts/security/web-address-gate.js";
import type { AuthorizeWebAddresses } from "../../contracts/security/web-grants.js";
import type { Tool } from "../../contracts/tools/registry.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { SkillLoader } from "../../platform/skills/loader.js";
import type { SkillDraftStore } from "../../platform/skills/draft-store.js";
import type { BrowserFleet } from "../../platform/browser/fleet.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";
import { listFileNames } from "../../platform/fs/list-dirs.js";
import { processTimeZone } from "../../platform/locale/os-time-zone.js";
import { createBashTool } from "./bash/persistent-registry.js";
import { PersistentShellManager } from "./bash/persistent-shell-manager.js";
import type { BashGateInput } from "./bash/permission-gate.js";
import { createWebToolDeps, createWebTools, type WebToolDeps } from "./web/index.js";
import type { PdfReader } from "../../contracts/tools/pdf.js";
import type { ResolveHost } from "../../contracts/tools/resolve-host.js";
import { createTelegramMessageTools } from "./telegram/message-tools.js";
import { createSendFileTool } from "./delivery/send-file-tool.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import { createFsTools } from "./fs/index.js";
import { createCronTools } from "./cron/index.js";
import type { TwoReceiverNotice } from "./cron/cron-tool-deps.js";
import { createProjectDistillTool } from "./projects/distill-tool.js";
import { createSystemJobsHistoryTool, type SystemJobHistoryReader } from "./projects/system-jobs-history-tool.js";
import { createUserProfileTool } from "./projects/user-profile-tool.js";
import { createProjectAdminTools } from "./projects/project-admin-tools.js";
import { createBrowserTools } from "./browser/browser-tools.js";
import type { BrowserWindows } from "./browser/browser-windows.js";
import { createPictureViewTool, type PictureViewToolDeps } from "./sessions/picture-view-tool.js";
import { createReceivedFileTool } from "./sessions/received-file-tool.js";
import { createToolOutputTool, type ToolOutputToolDeps } from "./sessions/tool-output-tool.js";
import { createSkillTools } from "./skills/index.js";
import type { ToolSession } from "./session-handle.js";

/**
 * What the tools need that is one per process — the same for every session. Each optional group means "this
 * environment has the feature": absent, its tools are not registered. Which sessions may *see* a registered tool
 * is not decided here — the session executor hides what the trust clamp denies.
 */
export type ToolEnvironment = {
  config: Record<string, unknown>;
  /** The display language of what tools send straight to the user. */
  locale: Locale;
  logger?: StructuredLogger;
  /**
   * Env-var keys and result caches for the web tools, built once and shared by every session. Absent: this
   * session's web tools get no env keys and caches of their own.
   */
  web?: WebToolDeps;
  /** Opens a PDF for `read_file` (T-2397), its time limits counting awake time. Absent: wall time. */
  readPdf?: PdfReader;
  /**
   * The LLM providers switched on, which decide the availability of provider-side `web_search` backends
   * (claude-native rides on the claudecode provider). Empty when absent.
   */
  enabledProviders?: ReadonlySet<ProviderId>;
  /**
   * Asks before `web_fetch`, the shell or a schedule opens a web address that first appeared after web text was read
   * (spec PM-33). Required, so a wiring that forgets it does not compile: without it nothing would ask, and nothing
   * would say so. `"not-asked"` is for an assembly that has no conversation to ask in.
   */
  webAddresses: WebAddressGatePort | "not-asked";
  /** The persistent shells; created per registry when absent. */
  shellManager?: PersistentShellManager;
  /**
   * The bash gate (tier judgment and outside-path approval). Without it the shell is not registered — a shell
   * without the gate cannot be expressed. The session executor requires it.
   */
  permissionGate?: PermissionGate<BashGateInput>;
  /**
   * When present, `skill_view` registers; without it skill loading falls back to the probabilistic path (the model
   * reads the location itself). The write tools and `skill_status` also need `draftStore` and the session's skill
   * root (closed default — that check is in `skills/index.ts`).
   */
  skillLoader?: SkillLoader;
  draftStore?: SkillDraftStore;
  /**
   * Message operations a channel provides (react, edit, delete). The tools are registered **only for sessions on
   * that channel** (`onlyOnChannel`) — a Telegram message-edit tool in a CLI session would confuse the model.
   */
  messageOpsByChannel?: Partial<Record<ChannelType, ChannelMessageOps>>;
  /**
   * The cron tools — scheduler contract and the `cron_create` pre-check (G6) **as one object**: an environment that
   * can schedule always pre-checks (2026-10-19). Shown only to `live-owner` sessions (`SCHEDULING_DENY_RULES`): a
   * scheduled instruction must not schedule again.
   */
  cron?: {
    registrar: CronRegistrar;
    dryRun: CronDryRunPort;
    /** The notice shown right after a schedule is registered — decided by how the gateway runs. */
    registrationNotice?: () => TwoReceiverNotice | undefined;
    /**
     * The conversation a session key looks at now, from the session store — so a job made from the CLI is
     * "this-session" in the owner's DM that shares its conversation (T-1821). Absent: the keys alone decide.
     */
    conversationOf?: (sessionKey: string) => string | undefined;
  };
  /**
   * Told of every file `move_file` moved (T-1776) — the instance the skeleton checks read. Absent: a running check
   * puts back what the tool took out of `archive/`.
   */
  declaredMoves?: DeclaredFileMoves;
  /** `project_distill` (daily log distillation). `live-owner` only: distillation can write `memory.md`. */
  projectDistill?: ProjectDistillPort;
  /** `system_jobs_history` (T-174 D7) — the owner's direct conversation only (`OWNER_RECORDS_DENY_RULES`). */
  systemJobHistory?: SystemJobHistoryReader;
  /**
   * `tool_output` (T-1152): reads one conversation's whole record (`JsonlTranscriptWriter.loadWhole`), bound to the
   * conversation of the session's current run. Every session trust sees it.
   */
  conversationRecords?: PictureViewToolDeps["load"];
  /**
   * `picture_view` (T-2231): the saved pictures of the turns, read by the session's project. Registered only together
   * with `conversationRecords`, which says which pictures belong to the conversation. The owner's direct conversation
   * only (`OWNER_RECORDS_DENY_RULES`).
   */
  turnPictures?: Pick<TurnPictureStore, "read">;
  /**
   * `received_file` (T-2409): the files the user sent, read by the session's project. Registered and shown by the rules of
   * `picture_view`.
   */
  receivedFiles?: Pick<ReceivedFileStore, "find" | "read">;
  /**
   * `user_profile_update` (spec PM-20), `live-owner` only, and the tool checks the session's trust again itself —
   * the one line independent of the policy table. Bypass state is deliberately not passed on: the approval window
   * of a profile change is not one that `/bypass` may skip.
   *
   * `timer`: what the verifier's time limit counts (T-1564) — the gateway's wake signal. Absent: wall time.
   */
  userProfile?: { store: UserProfileStorePort; verifier?: UserProfileVerifier; timer?: AwakeTimer };
  /**
   * The project tools (T-818). `service` is read at call time: the owner command service is built after the session
   * executor. `openProject` opens a created project in a conversation of its own where the channel has one. Shown
   * to the live owner only (`PROJECT_ADMIN_DENY_RULES`).
   */
  projectAdmin?: { service: () => OwnerCommandAdmin | undefined; openProject?: OpenCreatedProject };
  /**
   * The project browser (T-046): the fleet of project Chromes and the window records built once, the site grant
   * store, and the resolver the address check uses. Shown to the owner's conversations and scheduled runs, never
   * to a third party (`BROWSER_DENY_RULES`); a scheduled run's pace counts pages per run (`getRunId`).
   */
  browser?: {
    readonly fleet: BrowserFleet;
    readonly windows: BrowserWindows;
    readonly grants: BrowserGrantPort;
    /** The session scope of presses in the logged-in window (T-1859). Absent: each press is asked once. */
    readonly pressScopes?: BrowserPressScopes;
    readonly resolveHost: ResolveHost;
    /** Where the tools remember each site (T-1473) — the same store the context assembly reads. */
    readonly experience?: SiteExperiencePort;
    /** Where refused opens are written (T-1501). */
    readonly visits?: BrowserVisitLogPort;
    /**
     * Where each project's browser step log is (T-1868): the pictures a screenshot showed the model. Required, so a
     * wiring that forgets it does not compile — the log would otherwise be silently off.
     */
    readonly stepsDir: (projectId: string) => string;
    /** What the tools' load and settle waits count (T-1515) — the gateway's wake signal. Absent: wall time. */
    readonly timer?: AwakeTimer;
  };
  /**
   * `send_file` (T-1863): the channels that send a file into a live run's conversation, the scheduled-result delivery
   * that carries a scheduled run's files, and each project's browser step log (the latest screenshot). Read at call
   * time, `scheduled` is a getter: the delivery is built after the session executor. Hidden from third-party
   * sessions by the trust clamp (`sendsFiles`). Absent: the tool is not registered.
   */
  files?: {
    readonly live: Partial<Record<ChannelType, RunFileSender>>;
    readonly scheduled: () => ScheduledResultFiles | undefined;
    readonly stepsDir: (projectId: string) => string;
  };
};

export type ToolRegistration = {
  /** The group's name, for reading the table. */
  readonly group: string;
  /** The group's tools for this session; empty when the environment lacks what the group needs. */
  readonly register: (env: ToolEnvironment, session: ToolSession) => readonly Tool[];
};

/** The session's view of the PM-33 question — one for every tool that opens an address or saves one to open. */
function authorizeFor(env: ToolEnvironment, session: ToolSession): AuthorizeWebAddresses | undefined {
  const gate = env.webAddresses;
  return gate === "not-asked" ? undefined : (request) => gate.authorize(session, request);
}

const withLogger = (env: ToolEnvironment) => (env.logger ? { logger: env.logger } : {});

export const TOOL_REGISTRATIONS: readonly ToolRegistration[] = [
  {
    group: "bash",
    register: (env, session) => {
      const shell = session.shell;
      const permissionGate = env.permissionGate;
      if (!shell || !permissionGate) return [];
      const workingDir = session.workingDir;
      const skillLoader = env.skillLoader;
      const authorize = authorizeFor(env, session);
      return [
        createBashTool({
          manager: env.shellManager ?? new PersistentShellManager({ workingDir, logger: env.logger }),
          permissionGate,
          workingDir,
          sessionKey: session.key,
          getSessionKernel: shell.kernel,
          // Keys this session's enabled skills need stay in the shell env; sponge's other secrets do not, and neither
          // do the keys of a bundled skill the owner turned off. The same skill set the session sees (its own project's skills, never another project's).
          ...(skillLoader
            ? {
                getSkillEnvNames: async (): Promise<ReadonlySet<string>> => {
                  const skills = await skillLoader.loadEligibleSkills(
                    session.skillsRoot ? { projectSkillsDir: session.skillsRoot } : undefined,
                  );
                  return new Set(skills.flatMap((skill) => skill.metadata.sponge?.requires?.env ?? []));
                },
                getWithdrawnEnvNames: () =>
                  skillLoader.withdrawnEnvNames(session.skillsRoot ? { projectSkillsDir: session.skillsRoot } : undefined),
              }
            : {}),
          ...(authorize ? { authorizeAddresses: authorize } : {}),
          logger: env.logger,
          getChannelContext: shell.channelContext,
          // The shell starts in the project folder; files created at its top level are listed (spec WM-03).
          listTopLevelFiles: () => listFileNames(workingDir),
          // What a command removed or moved of the project skeleton is put back after it (T-1741).
          ...(shell.skeletonGuard ? { skeletonGuard: shell.skeletonGuard } : {}),
        }),
      ];
    },
  },
  {
    group: "web",
    register: (env, session) =>
      createWebTools(
        env.config,
        env.logger,
        env.enabledProviders ?? new Set(),
        env.web ?? createWebToolDeps({}),
        authorizeFor(env, session),
      ),
  },
  {
    // Only the tools whose definition is bound to this session's channel (`onlyOnChannel`).
    group: "messages",
    register: (env, session) => {
      const channel = session.assembledOnChannel;
      const ops = channel ? env.messageOpsByChannel?.[channel] : undefined;
      if (!channel || !ops) return [];
      return createTelegramMessageTools({ ops, getChannelContext: session.getChannelContext, ...withLogger(env) }).filter(
        (tool) => tool.definition.security.onlyOnChannel === channel,
      );
    },
  },
  {
    // Path-taking tools only declare the paths they touch; `PathBoundaryPolicy` judges them before execution. The
    // walker tools leave out sealed zones and personal-layer files by the boundary and trust read at call time.
    group: "fs",
    register: (env, session) =>
      createFsTools({
        workingDir: session.workingDir,
        getBoundary: session.getBoundary,
        getTrust: session.getTrust,
        ...(env.declaredMoves ? { declaredMoves: env.declaredMoves } : {}),
        ...(env.readPdf ? { readPdf: env.readPdf } : {}),
        ...withLogger(env),
      }),
  },
  {
    group: "cron",
    register: (env, session) => {
      const cron = env.cron;
      if (!cron) return [];
      const browser = env.browser;
      const authorize = authorizeFor(env, session);
      return createCronTools({
        registrar: cron.registrar,
        getSessionKey: () => session.key,
        // Only the live owner lists the whole project's jobs.
        getTrust: session.getTrust,
        locale: env.locale,
        dryRun: cron.dryRun,
        // A getter: the channel is recorded after the registry is built, so a snapshot would freeze a Telegram
        // session's job as the local route's.
        getOrigin: () => ({ channelType: session.getChannelType(), sessionKey: session.key }),
        getNotice: session.getNotice,
        ...(cron.registrationNotice ? { registrationNotice: cron.registrationNotice } : {}),
        ...(cron.conversationOf ? { conversationOf: cron.conversationOf } : {}),
        // The "register without the pre-check?" window, scope `once`, never through the grant store.
        requestApproval: session.requestApproval,
        ...(authorize ? { authorizeAddresses: authorize } : {}),
        // The same store `browser_open` records in, so `/grants` lists and revokes these too (T-2162).
        ...(browser
          ? {
              approveSiteAlways: ({ site, domain }) =>
                browser.grants.add(session.key, { site, domain, window: "anonymous" }, "persistent", session.getChannelType()),
            }
          : {}),
        ...withLogger(env),
      });
    },
  },
  {
    // The project comes from the session key.
    group: "distill",
    register: (env, session) =>
      env.projectDistill ? [createProjectDistillTool({ port: env.projectDistill, getSessionKey: () => session.key })] : [],
  },
  {
    // This session's project only, derived from the key like distill.
    group: "system-jobs-history",
    register: (env, session) =>
      env.systemJobHistory
        ? [
            createSystemJobsHistoryTool({
              history: env.systemJobHistory,
              getSessionKey: () => session.key,
              // Run times are written in the Gateway process's zone, the same basis as the scheduler's.
              timeZone: processTimeZone(),
            }),
          ]
        : [],
  },
  {
    group: "user-profile",
    register: (env, session) => {
      const profile = env.userProfile;
      if (!profile) return [];
      return [
        createUserProfileTool({
          store: profile.store,
          sessionKey: session.key,
          ...(profile.verifier ? { verifier: profile.verifier } : {}),
          ...(profile.timer ? { timer: profile.timer } : {}),
          getTrust: session.getTrust,
          getNotice: session.getNotice,
          requestApproval: session.requestApproval,
          locale: env.locale,
          ...withLogger(env),
        }),
      ];
    },
  },
  {
    // The owner command service behind them judges the caller's trust again.
    group: "project-admin",
    register: (env, session) => {
      const admin = env.projectAdmin;
      if (!admin) return [];
      return createProjectAdminTools({
        getService: admin.service,
        sessionKey: session.key,
        getTrust: session.getTrust,
        ...(admin.openProject ? { openProject: admin.openProject } : {}),
        requestApproval: session.requestApproval,
        ...withLogger(env),
      });
    },
  },
  {
    // The answer of the approval window is recorded in the site grant store by the tool; the verdict checks trust
    // again. The run id lets a scheduled run's page limit start over with each run of the job (T-1472).
    group: "browser",
    register: (env, session) => {
      const browser = env.browser;
      if (!browser) return [];
      return createBrowserTools({
        fleet: browser.fleet,
        windows: browser.windows,
        grants: browser.grants,
        ...(browser.pressScopes ? { pressScopes: browser.pressScopes } : {}),
        resolveHost: browser.resolveHost,
        ...(browser.experience ? { experience: browser.experience } : {}),
        ...(browser.visits ? { visits: browser.visits } : {}),
        stepsDir: browser.stepsDir,
        ...(browser.timer ? { timer: browser.timer } : {}),
        sessionKey: session.key,
        homeDir: session.workspaceRoot,
        getTrust: session.getTrust,
        getRunId: session.getRunId,
        channelType: session.getChannelType,
        requestApproval: session.requestApproval,
        ...withLogger(env),
      });
    },
  },
  {
    // The project folder bounds what may be sent; the run decides where it goes (`send-file-tool.ts`).
    group: "send-file",
    register: (env, session) => {
      const files = env.files;
      if (!files) return [];
      return [
        createSendFileTool({
          projectDir: session.workspaceRoot,
          workingDir: session.workingDir,
          stepsDir: files.stepsDir(describeSessionKey(session.key).projectId),
          getTrust: session.getTrust,
          getRunId: session.getRunId,
          getChannelType: session.getChannelType,
          live: files.live,
          scheduled: files.scheduled,
          ...withLogger(env),
        }),
      ];
    },
  },
  {
    // The cut-history reader; the conversation comes from the run, never from the model.
    group: "tool-output",
    register: (env, session) => {
      const read = env.conversationRecords;
      if (!read) return [];
      // It resolves a reference against the lines that are there; whether all were read is not its question.
      const load: ToolOutputToolDeps["load"] = async (sessionKey, sessionId) => (await read(sessionKey, sessionId)).entries;
      return [createToolOutputTool({ load, getConversation: session.getConversation })];
    },
  },
  {
    // The pictures the user sent; which ones may open is the current run's conversation record, never the model's word.
    group: "picture-view",
    register: (env, session) =>
      env.conversationRecords && env.turnPictures
        ? [
            createPictureViewTool({
              load: env.conversationRecords,
              read: env.turnPictures.read,
              getConversation: session.getConversation,
              getTrust: session.getTrust,
              timeZone: processTimeZone(),
              ...withLogger(env),
            }),
          ]
        : [],
  },
  {
    // The files the user sent, opened by the same rules as the pictures. A copy's destination is a declared write.
    group: "received-file",
    register: (env, session) =>
      env.conversationRecords && env.receivedFiles
        ? [
            createReceivedFileTool({
              load: env.conversationRecords,
              files: env.receivedFiles,
              workingDir: session.workingDir,
              getConversation: session.getConversation,
              getTrust: session.getTrust,
              timeZone: processTimeZone(),
              ...(env.readPdf ? { readPdf: env.readPdf } : {}),
              ...withLogger(env),
            }),
          ]
        : [],
  },
  {
    group: "skills",
    register: (env, session) => {
      const skillLoader = env.skillLoader;
      if (!skillLoader) return [];
      return createSkillTools({
        skillLoader,
        ...withLogger(env),
        ...(env.draftStore ? { draftStore: env.draftStore } : {}),
        ...(session.skillsRoot ? { skillsRoot: session.skillsRoot } : {}),
        getNotice: session.getNotice,
        locale: env.locale,
      });
    },
  },
];
