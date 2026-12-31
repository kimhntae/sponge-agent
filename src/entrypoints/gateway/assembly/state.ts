/**
 * entrypoints/gateway/assembly/state.ts
 *
 * Assembly 2 — state storage and the agent runtime: session and project stores, project inbox,
 * skill drafts, model aliases, `SpongeAgentRuntime`, base prompt and skill bundle, sandbox decision.
 * Built before cron, channels, MCP, and approval, so the later pieces take these from it.
 * The profile accessor behind the profile closures of `runtime` (`listModelProfileIds`, `listFallbackProfileIds`,
 * `resolveDefaultModelId`, `resolveContextWindow`) comes from the model catalog, which runs first.
 * Cells waited on: none. Cells filled: none.
 *
 * The compactor factory of `sessionStore` lazily references `runtime`, and the transcript writer the web address gate
 * that reads the records it writes. This is a cycle inside the same piece,
 * so it is not turned into a cell. Relative paths to `skills/` and `prompts/` from the repo root via
 * `import.meta.url` are relative to this file's location (`assembly/`) — update them if the folder moves. The
 * direct read of `process.env["SPONGE_DEBUG_TRANSCRIPT"]` was moved over as-is from before the split.
 */
import { FileReceivedFileStore } from "../../../platform/received-files/received-file-store.js";
import { FileTurnPictureStore } from "../../../platform/pictures/turn-picture-store.js";
import { fileURLToPath } from "node:url";
import { SpongeAgentRuntime } from "../../../app/agent/runtime.js";
import { JsonlTranscriptWriter } from "../../../platform/transcript/writer.js";
import { WebGrantFileStore } from "../../../platform/projects/web-grant-file.js";
import { mayReturnExternalText } from "../../../app/security/tool-capability-tables.js";
import { WebAddressGate } from "../../../app/security/web-address-gate.js";
import { WebGrantStore } from "../../../app/security/web-grant-store.js";
import { FileBackedSessionStore } from "../../../app/agent/file-session-store.js";
import { ConversationListFiles, SessionStoreFiles } from "../../../platform/config/sessions/store.js";
import { readHistoryLimit, readTelegramChannelConfig } from "../../../contracts/config/config-readers.js";
import { createSeatClassifier } from "./seat-class.js";
import type { SessionCompactor } from "../../../contracts/compaction/session-compactor.js";
import { ProfileStore } from "../../../platform/models/profile-store.js";
import { ProjectStore } from "../../../platform/projects/store.js";
import { PersonalLayerWriter } from "../../../platform/projects/personal-layer-writer.js";
import { MissedInbox } from "../../../platform/projects/missed-inbox.js";
import { createMissedDelivery } from "../../../app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../core/concurrency/command-lane.js";
import { RollbackCandidateStore } from "../../../platform/projects/rollback-candidate-store.js";
import { createProvenanceTracker } from "../../../app/security/provenance-tracker.js";
import { createRollbackReviewService } from "../../../app/security/rollback-review-service.js";
import { createManagedFileRestore } from "../../../app/projects/managed-file-restore.js";
import { CommandOriginals } from "../../../app/projects/command-originals.js";
import { DeclaredMoves } from "../../../app/projects/declared-moves.js";
import { SkillDraftStore } from "../../../platform/skills/draft-store.js";
import { SkillDraftService } from "../../../app/skills/skill-draft-service.js";
import { BuiltinSkillService } from "../../../app/skills/builtin-skill-service.js";
import { createDisabledSkillsSource, saveSkillEnabled } from "../../../platform/config/skill-switches.js";
import { loadPromptTemplates } from "../../../platform/prompts/loader.js";
import { UserProfileStore } from "../../../platform/projects/user-profile-store.js";
import { INITIAL_USER_PROFILE } from "../../../core/projects/user-profile.js";
import { StructureReviewStore } from "../../../platform/projects/structure-review-store.js";
import { HomeMover } from "../../../platform/projects/home-mover.js";
import { StructureReviewService } from "../../../app/projects/structure-review-service.js";
import { SkeletonNames } from "../../../app/projects/skeleton-names.js";
import { loadGuide } from "../../../platform/projects/guide-loader.js";
import { normalizeStoreSessionKey, projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import { createProjectLiveness } from "../../../app/projects/project-liveness.js";
import { createSkillLoader } from "../../../app/bootstrap/skills.js";
import { parseSandboxConfig } from "../../../contracts/config/sandbox-config.js";
import { detectSandboxAvailability } from "../../../platform/sandbox/availability.js";
import type { Foundation } from "./foundation.js";
import { defaultModelIdOf, type ModelCatalog } from "./model-catalog.js";
import { errorMessage } from "../../../contracts/errors.js";
import { UserStoreDamageNotice } from "../../../app/notifications/user-store-damage.js";
import { isDeniedByGlobalRules } from "../../../app/security/tool-capability-tables.js";
import { TOOL_OUTPUT_TOOL_NAME } from "../../../contracts/sessions/tool-output.js";
import { gatewayText, userStoreDamageLine } from "../gateway-text.js";
import { ProjectRegistryNotice } from "../../../app/notifications/project-registry-notice.js";
import type { UserStoreProblemListener } from "../../../contracts/projects/user-store-problem.js";
import type { StatusNotices } from "./status-notices.js";

/** Recent turns sent to the model when the config sets no usable `historyLimit`. */
const DEFAULT_HISTORY_LIMIT = 20;
/**
 * Turns the history window drops at once when a conversation passes its limit (T-1862): between cuts the history's
 * earlier part stays the same, so the claudecode CLI session can be continued and a prompt-cache prefix holds.
 */
const HISTORY_WINDOW_STEP = 5;
/**
 * Recent turns, this one included, whose tool lines go out as they are; the turns before send traces (T-2022). With
 * the step above that is 5 to 9 past turns. Tool results older than 5 turns were half of all past tool results sent
 * (T-1931), while follow-up questions are about the last few.
 */
const WHOLE_TOOL_TURNS = 10;
/**
 * Lines sponge recorded in a conversation (scheduled results, alerts, skill changes) sent to the model, apart from the
 * turn count, and how many of the oldest are dropped at once past that (T-1934): 6 to 10 remain. An owner conversation
 * receives two or three a day, so the last two days of scheduled results stay for questions about them; Telegram
 * requests had carried a median of 18 and up to 32.
 */
const RECORDED_LINE_LIMIT = 10;
const RECORDED_LINE_STEP = 5;

export async function assembleState(
  deps: Pick<Foundation, "dataLayoutPaths" | "logger" | "spongeConfig" | "injectionScan" | "hookRegistry" | "credentialMonitor" | "locale" | "globalToolRules"> &
    // Optional so focused wiring tests can omit it; the gateway always passes it (T-1236).
    Partial<Pick<Foundation, "wakeSignal" | "storedSecrets">> &
    Pick<ModelCatalog, "profilesAccessor"> & {
    /**
     * The folder sponge is installed in (`GatewayHost.installRoot`). If absent,
     * it is derived from this file's location.
     */
    installRoot: string | undefined;
  },
  /**
   * The status board's counts and reporters (`assembly/status-notices.ts`, T-1824). Optional so focused wiring
   * tests can omit it; the gateway always passes it.
   */
  statusNotices?: Pick<StatusNotices, "writeFailures" | "reportUserStoreDamage">,
) {
  const { dataLayoutPaths, logger, spongeConfig, injectionScan, hookRegistry, credentialMonitor, locale, profilesAccessor, wakeSignal, globalToolRules, storedSecrets } = deps;
  const writeFailures = statusNotices?.writeFailures;

  // An unreadable project list stops every project's system jobs, so the owner is told (T-1520). Made before the
  // store so the store gets it at construction; it holds the report until
  // `projectRegistryNotice.connect(notifyOwner)` in `entrypoints/gateway/start.ts` connects it.
  const projectRegistryNotice = new ProjectRegistryNotice({
    text: gatewayText(locale).projectRegistryUnreadable(dataLayoutPaths.projectRegistryFile),
    logger: logger.child({ component: "project-registry" }),
  });
  // The only construction point that passes a logger: in this long-running process the store warns about a project
  // registry it cannot read and about entries with an invalid name. The other points are short CLI commands.
  const projectStore = new ProjectStore({
    dataDir: dataLayoutPaths.root,
    logger: logger.child({ component: "project-store" }),
    locale,
    onRegistryUnreadable: projectRegistryNotice.report,
  });
  // Read once now, so a file that was already unreadable before this start is told at start, not at the first job.
  projectStore.loadRegistry();
  // Whether a project may still get files written. The session store and the transcript writer refuse writes for
  // a project that is not live, so a deleted project's state folder is not brought back by any RPC (T-1231).
  const projectIsLive = createProjectLiveness(projectStore);
  // What the user-data stores report about a damaged file (T-1318). Made before them so each store gets it at
  // construction; it holds the reports until `wireUserStoreDamageNotice` connects the owner notice path.
  const userStoreDamage = new UserStoreDamageNotice({
    format: (problem) => userStoreDamageLine(locale, problem),
    logger: logger.child({ component: "user-store-damage" }),
  });
  // The listener the user-data stores get: the owner notice above, and the same line kept on the status board so
  // `sponge gateway status` and `sponge chat` show it too (T-1824).
  const reportUserStoreProblem: UserStoreProblemListener = (problem) => {
    userStoreDamage.report(problem);
    statusNotices?.reportUserStoreDamage(problem);
  };
  // The one object over each store file kind for this process: it owns the read cache and the write queue.
  const sessionStoreFiles = new SessionStoreFiles();
  const telegramOwnerId = readTelegramChannelConfig(spongeConfig)?.ownerId;
  const sessionStore = new FileBackedSessionStore(
    {
      dataDir: dataLayoutPaths.root,
      files: sessionStoreFiles,
      conversationFiles: new ConversationListFiles(),
      classifySeat: createSeatClassifier(typeof telegramOwnerId === "number" ? { telegram: telegramOwnerId } : {}),
      liveProject: projectIsLive,
      onConversationListProblem: reportUserStoreProblem,
      locale,
      ...(writeFailures ? { writeFailures: writeFailures.sessionStore } : {}),
    },
    logger.child({ component: "session-store" }),
    // runtime needs this store, and the store's compactSession needs runtime.
    // A lazy factory only breaks the value cycle. The real call happens when the user asks to compact,
    // and by then assembly has finished. The type dependency goes through SessionCompactor in contracts.
    // The store normalizes the request key before it calls the compactor, so the key is passed on as is.
    (): SessionCompactor => ({
      compactSession: (sessionKey) => runtime.compactSession(sessionKey),
    }),
  );
  // The only writer of the personal layer (memory.md·todo.md·memory/) on code paths. Built once here and
  // handed to the daily log, write watch, distillation, and the restores — the store itself refuses personal files.
  const personalLayerWriter = new PersonalLayerWriter(projectStore, logger.child({ component: "personal-layer" }));
  // Projects make their own shared folder on first write, but cannot make the zone around it.
  projectStore.ensureSharedZone();
  // The user profile (spec PM-20). Made once with empty slots so the user has a file to fill by hand; an
  // existing file is never touched. A failure here does not stop startup: a run works without a profile.
  const userProfileStore = new UserProfileStore(dataLayoutPaths.userProfileFile);
  try {
    if (userProfileStore.ensureInitial(INITIAL_USER_PROFILE)) logger.info("user_profile.created", {});
  } catch (error) {
    logger.warn("user_profile.create_failed", { error: errorMessage(error) });
  }
  // The weekly structure review (spec WM-04). Its files sit in each project's state folder. The service
  // behind `/structure` needs no model, so it exists from here on whatever providers are configured;
  // the half that proposes is built with the maintenance job (`assembly/maintenance.ts`).
  const structureReviewStore = new StructureReviewStore({
    layoutOf: (projectId) => dataLayoutPaths.projectStructureReview(projectId),
    logger: logger.child({ component: "structure-review" }),
    onProblem: reportUserStoreProblem,
  });
  // Which skeleton names each older project has received (`project.json` `skeletonNames`). One instance: the
  // review proposes the moves that release a held name and `/structure` applies or undoes them.
  const skeletonNames = new SkeletonNames({ manifests: projectStore, logger: logger.child({ component: "skeleton-names" }) });
  // The moves `move_file` and the structure review make, told to the skeleton checks that are running (T-1776) —
  // one instance for all three.
  const declaredMoves = new DeclaredMoves({
    homeOf: (projectId) => projectStore.projectDir(projectId),
    logger: logger.child({ component: "declared-moves" }),
  });
  const structureReviewService = new StructureReviewService({
    store: structureReviewStore,
    moverFor: (projectId) => new HomeMover(projectStore.projectDir(projectId)),
    readStructure: (projectId) => projectStore.readProjectFile(projectId, "STRUCTURE.md"),
    writeStructure: (projectId, content) => {
      // The same pre-write copy every other STRUCTURE.md write takes, kept outside the project folder.
      projectStore.snapshotFile(projectId, "STRUCTURE.md", `structure-review-${Date.now()}`);
      projectStore.rewriteProjectFile(projectId, "STRUCTURE.md", content);
    },
    declaredMoves,
    now: () => new Date(),
    locale,
    logger: logger.child({ component: "structure-review" }),
    skeletonNames,
  });
  // Projects whose STRUCTURE.md write was reverted over the cap — the write-watch hook sets it, and the next
  // context assembly reports it once.
  const structureReverted = new Set<string>();
  // When each project-health notice was last told the owner (T-1895) — one map for every session of the process, so
  // a project's Telegram and CLI conversations share one rest. Kept in memory on purpose: a restart tells once more.
  const healthNoticeTold = new Map<string, number>();
  // The managed files' content right before a bash command — one instance for the write watch (a hook) and the
  // skeleton check (inside the bash tool).
  const commandOriginals = new CommandOriginals({
    store: projectStore,
    logger: logger.child({ component: "command-originals" }),
  });
  // Cron results and security warnings queued with no CLI window open. Kept outside the project folder.
  const missedInbox = new MissedInbox({
    projectDir: (projectId) => projectStore.projectDir(projectId),
    inboxFile: (projectId) => projectStore.missedInboxFile(projectId),
    takenFile: (projectId) => projectStore.missedInboxTakenFile(projectId),
    logger: logger.child({ component: "missed-inbox" }),
    ...(writeFailures ? { writeFailures: writeFailures.missedInbox } : {}),
  });
  // A delivery cut off by the last shutdown left its items in the taken file: they go back to the inbox.
  // With an unreadable registry there is no project to recover; the taken files stay for the next start.
  const recoverable = projectStore.listProjectNames();
  for (const projectId of recoverable.ok ? recoverable.value : []) missedInbox.recoverTaken(projectId);
  // The one delivery of that inbox, shared by Telegram and the CLI: its project lanes keep two deliveries of one
  // project from overlapping across channels (T-1823), so no channel builds its own.
  const deliverMissed = createMissedDelivery(missedInbox, new CommandLaneRegistry());
  // WS-3 provenance: which sessions saw a low-severity tool result (the write-watch hook reads it), the
  // pending rollback candidates (kept outside the project folder), and the owner's review at run start.
  const provenanceTracker = createProvenanceTracker({ injectionScan });
  const rollbackCandidates = new RollbackCandidateStore({
    projectDir: (projectId) => projectStore.projectDir(projectId),
    candidatesFile: (projectId) => projectStore.rollbackCandidatesFile(projectId),
    logger: logger.child({ component: "rollback-candidates" }),
    onProblem: reportUserStoreProblem,
  });
  const rollbackReview = createRollbackReviewService({
    candidates: rollbackCandidates,
    store: projectStore,
    restore: createManagedFileRestore({ store: projectStore, writer: personalLayerWriter }),
    logger: logger.child({ component: "rollback-review" }),
  });
  // Skill draft (.pending) and trash (.trash) file IO. Shared by the write tool and /skills approve.
  const approvalsFileFor = (skillsDir: string): string | undefined => projectStore.skillApprovalsFileOf(skillsDir);
  const skillDraftStore = new SkillDraftStore({ approvalsFileFor });
  const profileStore = new ProfileStore(dataLayoutPaths.profilesFile, {
    logger: logger.child({ component: "profile-store" }),
    ...(writeFailures ? { writeFailures: writeFailures.profileStore } : {}),
  });
  // `historyLimit` falls back to the default when unset; a value that is not a positive integer also does, with a warning.
  const historyLimitRead = readHistoryLimit(spongeConfig);
  const historyLimit = historyLimitRead.kind === "ok" ? historyLimitRead.value : DEFAULT_HISTORY_LIMIT;
  if (historyLimitRead.kind === "invalid") {
    logger.warn("config.history_limit_invalid", {
      value: spongeConfig["historyLimit"],
      used: historyLimit,
      message: "historyLimit must be a positive integer; the default is used.",
    });
  }
  const transcriptWriter = new JsonlTranscriptWriter({
    dataDir: dataLayoutPaths.root,
    logger: logger.child({ component: "transcript-writer" }),
    credentialScanner: credentialMonitor,
    debugEnabled: process.env["SPONGE_DEBUG_TRANSCRIPT"] === "1",
    liveProject: projectIsLive,
    ...(writeFailures ? { writeFailures: writeFailures.transcript } : {}),
    onAppend: (sessionKey, sessionId, entry) => webAddressGate.recordAppended(sessionKey, sessionId, entry),
  });
  /** Web address approvals (spec PM-33): `/grants` and the session end see them through `grantAdmin` (approvals). */
  const webGrantLogger = logger.child({ component: "web-grants" });
  const webGrantStore = new WebGrantStore({
    file: new WebGrantFileStore({
      file: (projectId) => dataLayoutPaths.projectState(projectId).webGrantsFile,
      logger: webGrantLogger,
    }),
    logger: webGrantLogger,
  });
  // What each conversation read and was given comes from its record, so it is built next to the writer.
  const webAddressGate = new WebAddressGate({
    grants: webGrantStore,
    loadRecord: (sessionKey, sessionId) => transcriptWriter.loadWhole(sessionKey, sessionId),
    carriesOthersText: mayReturnExternalText,
    logger: logger.child({ component: "web-address" }),
  });
  // The pictures the owner sends with a message (T-2229): the channel saves them, the runtime reads them back.
  const turnPictures = new FileTurnPictureStore({ layout: dataLayoutPaths });
  // The files the owner sends with a message (T-2398): the channel saves them, the runtime reads a PDF back.
  const receivedFiles = new FileReceivedFileStore({ layout: dataLayoutPaths });
  const runtime = new SpongeAgentRuntime({
    turnPictures,
    receivedFiles,
    sessionStore,
    profileStore,
    // Only one that was read: otherwise the refused key came from the config file or an env var.
    ...(storedSecrets ? { isSecretStored: (name: string) => storedSecrets.peek(name) === "found" } : {}),
    transcriptWriter,
    logger: logger.child({ component: "runtime" }),
    locale,
    hookRegistry,
    historyLimit,
    historyStep: HISTORY_WINDOW_STEP,
    wholeToolTurns: WHOLE_TOOL_TURNS,
    // The global rules are the only ones that can take `tool_output` away (the trust clamp never does); the check is
    // the one the session executor hides tools by, so the history never points at a tool the session does not list.
    toolOutputReadable: !isDeniedByGlobalRules(globalToolRules, TOOL_OUTPUT_TOOL_NAME),
    recordedLineLimit: RECORDED_LINE_LIMIT,
    recordedLineStep: RECORDED_LINE_STEP,
    // The run timeout counts awake time: a run frozen by sleep is not killed the instant the machine wakes.
    // The same signal also spares a model the cooldown when its failure came from a sleep or a fresh wake.
    ...(wakeSignal ? { awakeTimer: wakeSignal, wake: wakeSignal } : {}),
    // Inputs for the fallback candidate chain. Without them, there is always one candidate and no fallback.
    listModelProfileIds: async () => {
      const { profiles } = await profilesAccessor.getProfiles();
      return profiles.map((profile) => profile.profileId);
    },
    // The config `models.fallbacks` as listed profile ids, in declaration order: they follow the chosen model.
    listFallbackProfileIds: async () => {
      const { profiles } = await profilesAccessor.getProfiles();
      return profilesAccessor.fallbackProfileIds(profiles);
    },
    // Replaces the "default" sentinel with the real defaultModel id. Placed at the chain head: pins
    // attempt 1. If the model is in cooldown, the runtime yields.
    resolveDefaultModelId: () => defaultModelIdOf(profilesAccessor),
    // Denominator for the auto-compaction threshold check. It uses the same catalog value as the CLI's
    // "Context low" warning, so the warning and compaction never trigger at different points.
    resolveContextWindow: (modelRef) => profilesAccessor.getContextWindow(modelRef),
  });

  const bundledSkillsDir = fileURLToPath(new URL("../../../../skills", import.meta.url));
  // Every model prompt, read once. A missing or invalid file throws here and startup fails. Not wrapped
  // (see the loader's header).
  const prompts = loadPromptTemplates(fileURLToPath(new URL("../../../../prompts", import.meta.url)));
  // Guide docs; startup works without them (see the loader header). The TOC goes to the context assembly
  // service, and the folder goes to the session executor's path boundary.
  const guide = loadGuide(
    deps.installRoot ?? fileURLToPath(new URL("../../../..", import.meta.url)),
    logger.child({ component: "guide" }),
    prompts.guideUsage.body,
    locale,
  );
  // The bundled skills the owner turned off, read from the config file on each use. One source for both loaders (this
  // one and the prompt's, `assembly/session-executor.ts`) and the owner's list.
  const configPath = dataLayoutPaths.configFile;
  const disabledSkills = createDisabledSkillsSource({ configPath, logger: logger.child({ component: "skills" }) });
  const skillLoader = createSkillLoader(bundledSkillsDir, approvalsFileFor, logger, injectionScan, disabledSkills);
  const builtinSkillService = new BuiltinSkillService({
    loader: skillLoader,
    skillsRootFor: (sessionKey) => projectStore.projectSkillsDir(projectIdOfSessionKey(sessionKey)),
    disabledSkills,
    saveEnabled: (name, enabled) => saveSkillEnabled(configPath, name, enabled, { logger }),
  });

  // Backs the /skills RPC (list, show, approve, delete, trash, restore). Verdicts match SkillLoader's.
  // userSkillsRoot is the target of `/skills approve --user` — the same user directory the loader scans.
  // The catalog (`skill.list`) reads the same loader as the model's skill prompt (bundled, shared, and the
  // session's project tier, with the same injection scan), so the CLI lists what the model sees.
  // Built after the runtime: an approval is kept in the approving conversation, queued behind its work like
  // a scheduled run's result; a failed append is logged, never thrown — the approval already happened.
  const skillDraftLogger = logger.child({ component: "skill-drafts" });
  const skillDraftService = new SkillDraftService({
    draftStore: skillDraftStore,
    skillsRootFor: (sessionKey) =>
      projectStore.projectSkillsDir(projectIdOfSessionKey(sessionKey)),
    eligibleSkills: (overrides) => skillLoader.loadEligibleSkills(overrides),
    unmetSkills: (overrides) => skillLoader.unmetSkills(overrides),
    unusedBuiltin: (sessionKey, name) => builtinSkillService.unused(sessionKey, name),
    userSkillsRoot: dataLayoutPaths.userSkillsDir,
    locale,
    logger: skillDraftLogger,
    recordInConversation: (sessionKey, text, runId) => {
      runtime.appendAfterSessionWork(normalizeStoreSessionKey(sessionKey), text, runId).catch((error: unknown) => {
        skillDraftLogger.warn("skill.approve.record_failed", {
          sessionKey,
          reason: errorMessage(error),
        });
      });
    },
  });

  // Filesystem boundary. The parser never throws; it falls back to defaults. No setting disables or relaxes
  // isolation.
  // Path boundary is always computed. Without a kernel sandbox, bash is not exposed
  // (`bashKernelBackend` in `app/bootstrap/session-executor.ts`).
  const sandboxParse = parseSandboxConfig(spongeConfig["sandbox"]);
  for (const warning of sandboxParse.warnings) {
    logger.warn("sandbox.config.invalid", { detail: warning });
  }
  // `PATH` is read here (an entrypoint) and injected — the Linux backend looks for bwrap and slirp4netns on it.
  const sandboxAvailability = detectSandboxAvailability({ searchPath: process.env["PATH"] });
  logger.info("sandbox.init", {
    availability: sandboxAvailability.kind,
    ...(sandboxAvailability.kind === "available" ? { backend: sandboxAvailability.backend } : {}),
    ...(sandboxAvailability.kind === "unavailable" ? { reason: sandboxAvailability.reason } : {}),
  });

  return {
    sessionStore,
    turnPictures,
    receivedFiles,
    projectStore,
    projectIsLive,
    personalLayerWriter,
    structureReverted,
    healthNoticeTold,
    commandOriginals,
    declaredMoves,
    missedInbox,
    deliverMissed,
    provenanceTracker,
    rollbackCandidates,
    userStoreDamage,
    projectRegistryNotice,
    rollbackReview,
    skillDraftStore,
    skillDraftService,
    builtinSkillService,
    disabledSkills,
    runtime,
    bundledSkillsDir,
    prompts,
    userProfileStore,
    structureReviewStore,
    structureReviewService,
    skeletonNames,
    guide,
    skillLoader,
    transcriptWriter,
    webGrantStore,
    webAddressGate,
    profileStore,
    sandboxParse,
    sandboxAvailability,
  };
}

export type State = Awaited<ReturnType<typeof assembleState>>;
