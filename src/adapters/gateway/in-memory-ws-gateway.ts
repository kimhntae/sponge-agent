import type { SessionTrust } from "../../contracts/projects/context.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../core/routing/session-key.js";
import { RESUME_RESTORE_TURNS } from "../../core/sessions/conversation-list.js";
import { toTranscriptLines } from "./transcript-lines.js";
import type { RuntimeLike, AgentServiceLike } from "../../contracts/runtime.js";
import type { ChannelAdapter } from "../../contracts/channels/adapter.js";
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import type { UsageAggregator } from "../../platform/observability/usage.js";
import type { SessionStore } from "../../contracts/sessions/store.js";
import type { SkillLoader } from "../../platform/skills/loader.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../contracts/security/approval.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { buildGatewayMethodHandlers } from "./method-handlers.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { ProfilesAccessor } from "../../contracts/models/profiles-accessor.js";
import type { SkillDraftAdmin } from "../../contracts/skills/draft-admin.js";
import type { BuiltinSkillAdmin } from "../../contracts/skills/builtin-admin.js";
import type { MethodHandler, SessionCatchUp } from "./handler-types.js";
import type { GatewayActivity } from "../../contracts/gateway/protocol-mismatch.js";
import type { ContextPartsSource, SessionToolContextAccessor } from "./handlers/context-handlers.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../contracts/gateway/frames.js";
import { asRecord, isRecord } from "../../contracts/parse.js";
import { SPONGE_VERSION } from "../../contracts/gateway/client-hello.js";
import type { KeepAliveReason } from "../../contracts/gateway/payloads.js";
import { InMemoryWsConnection, type WsConnectionOptions } from "./ws-connection.js";

export { DEFAULT_PROTOCOL_VERSION } from "../../contracts/gateway/frames.js";
export { InMemoryWsConnection } from "./ws-connection.js";

/** The trigger that raised an idle verdict — recorded in the log. */
export type IdleTrigger = "disconnect" | "run-ended" | "job-removed" | "maintenance-ended" | "first-client-timeout";

export type GatewayOptions = {
  protocolVersion?: number;
  runtime: RuntimeLike;
  agentService: AgentServiceLike;
  logger: StructuredLogger;
  /** Display language of handler error sentences. Settled once at gateway start. */
  locale: Locale;
  methodHandlers?: Record<string, MethodHandler>;
  modelProfiles?: ModelProfileEntry[];
  fetchProfiles?: () => Promise<ModelProfileEntry[]>;
  channels?: Map<string, ChannelAdapter>;
  usageAggregator?: UsageAggregator;
  /** Path to sponge.config.json. The model.set handler uses it to save defaultModel. */
  configPath?: string;
  /** Enables session RPCs. When injected, enables sessions.list/reset/delete/compact, etc. */
  sessionStore?: SessionStore;
  /** Enables skills RPCs. When injected, enables skills.status and skills.bins. */
  skillLoader?: SkillLoader;
  /** Enables skill.* RPCs (list, show, approve, delete, trash, restore). */
  skillDraftService?: SkillDraftAdmin;
  /** Enables `skill.setEnabled`, the `builtin` list of `skill.list`, and `chat.send`'s answer for a turned-off `/name`. */
  builtinSkillService?: BuiltinSkillAdmin;
  /** The owner commands behind `grants.*`, `bypass.*`, `structure.*` and `project.*`. */
  ownerCommands?: Parameters<typeof buildGatewayMethodHandlers>[0]["ownerCommands"];
  /**
   * Called when an idle verdict is needed with no client attached: on the last connection close
   * and from `checkIdle`.
   */
  onIdle?: (trigger: IdleTrigger) => void;
  /**
   * Collects the reasons the Gateway stays resident. Pass the same function as `onIdle` so the `status` RPC
   * shows the same reasons.
   */
  getKeepAliveReasons?: Parameters<typeof buildGatewayMethodHandlers>[0]["getKeepAliveReasons"];
  /** System job state per job and scope, returned by the `status` RPC. */
  getSystemJobs?: Parameters<typeof buildGatewayMethodHandlers>[0]["getSystemJobs"];
  /** Session lane counts, returned by the `health` RPC. */
  getLaneHealth?: Parameters<typeof buildGatewayMethodHandlers>[0]["getLaneHealth"];
  /** Failed Gateway log writes, returned by the `health` and `status` RPCs. */
  getLogWriteErrors?: Parameters<typeof buildGatewayMethodHandlers>[0]["getLogWriteErrors"];
  /** Inbound connection state per channel, returned by the `health` RPC. */
  getChannelHealth?: Parameters<typeof buildGatewayMethodHandlers>[0]["getChannelHealth"];
  /** Whether the project list cannot be read, returned by the `status` RPC (T-1520). */
  getProjectRegistryUnreadable?: Parameters<typeof buildGatewayMethodHandlers>[0]["getProjectRegistryUnreadable"];
  /** The files kept read-only because of their format, returned by the `status` RPC (T-1760). */
  getNewerFormatFiles?: Parameters<typeof buildGatewayMethodHandlers>[0]["getNewerFormatFiles"];
  /** Failed conversation-record and session-store writes, returned by the `status` RPC (T-1544). */
  getStoreWriteErrors?: Parameters<typeof buildGatewayMethodHandlers>[0]["getStoreWriteErrors"];
  /** The status board's notices, returned by the `status` RPC (T-1824). */
  getNotices?: Parameters<typeof buildGatewayMethodHandlers>[0]["getNotices"];
  /** Profiles accessor shared from the entrypoint. If omitted, one is created internally. */
  profilesAccessor?: ProfilesAccessor;
  /**
   * For `context.inspect` (CLI `/usage`). Without it, instrumentation runs with the system prompt
   * sections missing.
   */
  contextParts?: ContextPartsSource;
  getSessionToolContext?: SessionToolContextAccessor;
  getSessionTrust?: (sessionKey: StoreSessionKey) => SessionTrust | undefined;
  /** Accessor for the `/context` session context. */
  sessionContext?: Parameters<typeof buildGatewayMethodHandlers>[0]["sessionContext"];
  /** What `sessions.reset` and `sessions.delete` clear for the key (grants, bypass, `/context`, shell). */
  sessionEnd?: Parameters<typeof buildGatewayMethodHandlers>[0]["sessionEnd"];
  /** Registry lookup; turns on the deleted-project refusal of `chat.send` and `agent`. */
  isProjectRegistered?: Parameters<typeof buildGatewayMethodHandlers>[0]["isProjectRegistered"];
  /** Builds the `/skills new` turn; turns on `skill.new`. */
  skillNewTurn?: Parameters<typeof buildGatewayMethodHandlers>[0]["skillNewTurn"];
  /** Lets `chat.send` take pictures. */
  chatPictures?: Parameters<typeof buildGatewayMethodHandlers>[0]["chatPictures"];
  /**
   * Gateway auth token. When set, non-loopback connections must present a matching
   * authToken in the handshake to authenticate. Loopback connections (local CLI, same process) are trusted
   * regardless of the token (D16).
   */
  authToken?: string;
  /**
   * This Gateway's build identity (T-1734), read once by the entrypoint. `hello-ok` carries it as `server.version`
   * and `status` as `build`. When unknown, `hello-ok` carries the package version and `status` omits `build`.
   */
  buildIdentity?: string;
};

/**
 * Adds sessionKey and stream to the log so dropped run events can be traced.
 * Only applies when the payload is a RuntimeEvent.
 */
function runEventFields(payload: unknown): { sessionKey?: unknown; stream?: unknown } {
  if (!isRecord(payload)) return {};
  const { sessionKey, stream } = payload;
  return { sessionKey, stream };
}

export class InMemoryWsGateway {
  readonly protocolVersion: number;
  readonly runtime: RuntimeLike;
  readonly agentService: AgentServiceLike;
  readonly logger: StructuredLogger;
  readonly connections = new Set<InMemoryWsConnection>();
  readonly methodHandlers: Map<string, MethodHandler>;
  readonly authToken?: string;
  /** What `hello-ok` reports as `server.version`: the build identity, or the package version when it is unknown. */
  readonly serverVersion: string;
  private readonly runIdToConnId = new Map<string, string>();
  /** Runs whose end event went out, newest last — their late events are dropped (T-950 D8). */
  private readonly endedRunIds: string[] = [];
  private static readonly ENDED_RUNS_KEPT = 64;
  private readonly onIdleCallback: ((trigger: IdleTrigger) => void) | undefined;
  private readonly getKeepAliveReasons: GatewayOptions["getKeepAliveReasons"];
  /** Whether a non-probe connection has ever been received. See `checkIdle`. */
  private everHadClient = false;
  /** Whether the first-client limit passed with no client ever attached. See `checkFirstClient`. */
  private firstClientLimitPassed = false;

  constructor(options: GatewayOptions) {
    this.protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    this.runtime = options.runtime;
    this.agentService = options.agentService;
    this.logger = options.logger;
    this.onIdleCallback = options.onIdle;
    this.getKeepAliveReasons = options.getKeepAliveReasons;
    if (options.authToken !== undefined) this.authToken = options.authToken;
    this.serverVersion = options.buildIdentity ?? SPONGE_VERSION;

    this.methodHandlers = new Map(
      Object.entries(
        buildGatewayMethodHandlers({
          agentService: this.agentService,
          locale: options.locale,
          logger: this.logger.child({ component: "gateway-handlers" }),
          modelProfiles: options.modelProfiles,
          fetchProfiles: options.fetchProfiles,
          channels: options.channels,
          usageAggregator: options.usageAggregator,
          configPath: options.configPath,
          sessionStore: options.sessionStore,
          skillLoader: options.skillLoader,
          skillDraftService: options.skillDraftService,
          ...(options.builtinSkillService ? { builtinSkillService: options.builtinSkillService } : {}),
          ...(options.ownerCommands ? { ownerCommands: options.ownerCommands } : {}),
          profilesAccessor: options.profilesAccessor,
          contextParts: options.contextParts,
          getSessionToolContext: options.getSessionToolContext,
          getSessionTrust: options.getSessionTrust,
          sessionContext: options.sessionContext,
          ...(options.sessionEnd ? { sessionEnd: options.sessionEnd } : {}),
          ...(options.getKeepAliveReasons ? { getKeepAliveReasons: options.getKeepAliveReasons } : {}),
          ...(options.getSystemJobs ? { getSystemJobs: options.getSystemJobs } : {}),
          ...(options.getLaneHealth ? { getLaneHealth: options.getLaneHealth } : {}),
          ...(options.getLogWriteErrors ? { getLogWriteErrors: options.getLogWriteErrors } : {}),
          ...(options.getChannelHealth ? { getChannelHealth: options.getChannelHealth } : {}),
          ...(options.getProjectRegistryUnreadable
            ? { getProjectRegistryUnreadable: options.getProjectRegistryUnreadable }
            : {}),
          ...(options.getNewerFormatFiles ? { getNewerFormatFiles: options.getNewerFormatFiles } : {}),
          ...(options.getStoreWriteErrors ? { getStoreWriteErrors: options.getStoreWriteErrors } : {}),
          ...(options.getNotices ? { getNotices: options.getNotices } : {}),
          ...(options.buildIdentity !== undefined ? { buildIdentity: options.buildIdentity } : {}),
          // Same snapshot a protocol-mismatch rejection carries; the probe asking for `status` is not a client.
          getActivity: (reasons) => this.activityOf(reasons),
          ...(options.isProjectRegistered ? { isProjectRegistered: options.isProjectRegistered } : {}),
          ...(options.skillNewTurn ? { skillNewTurn: options.skillNewTurn } : {}),
          ...(options.chatPictures ? { chatPictures: options.chatPictures } : {}),
        }),
      ),
    );
    if (options.methodHandlers) {
      for (const [method, handler] of Object.entries(options.methodHandlers)) {
        this.registerMethod(method, handler);
      }
    }
    this.runtime.onEvent((event) => {
      this.pushRunEvent(event.runId, event.sessionKey, event.sessionId, "agent", event);
      if (
        event.stream === "run.completed" ||
        event.stream === "run.failed" ||
        event.stream === "run.aborted"
      ) {
        this.unregisterRun(event.runId);
      }
    });
  }

  /**
   * Methods advertised by `hello-ok`, built on each request from the registered handlers (`methodHandlers`).
   *
   * Why the list is not written by hand: a hand-written list drifted whenever a handler was added
   * (`usage.get`, `agents.*`, `grants.*` and others stayed "callable but not advertised"). If the map is
   * the only source, the two cannot drift. The list is not copied into a field; it is built on every read,
   * so a `registerMethod` after construction is reflected too.
   *
   * `connect` is handled by the handshake (`ws-connection.ts`), not by a handler,
   * so it is pinned to the front.
   * Each call returns a new array, so a caller that changes it does not change internal state.
   */
  get methods(): string[] {
    return [...new Set(["connect", ...this.methodHandlers.keys()])];
  }

  registerMethod(method: string, handler: MethodHandler): void {
    this.methodHandlers.set(method, handler);
  }

  openConnection(options?: WsConnectionOptions): InMemoryWsConnection {
    const connection = new InMemoryWsConnection(this, options);
    this.connections.add(connection);
    return connection;
  }

  removeConnection(connection: InMemoryWsConnection): void {
    this.connections.delete(connection);
    // Probe connections and connections dropped before the handshake never trigger an idle verdict —
    // lookups and one-off submissions (even timed-out ones) must not switch off the Gateway.
    if (!connection.isClient) return;
    this.everHadClient = true;
    if (!this.hasClientConnection()) {
      this.logger.info("gateway.idle", { reason: "all-connections-closed" });
      this.onIdleCallback?.("disconnect");
    }
  }

  /**
   * Attached clients and unfinished runs. Runs come from the same keep-alive collector the idle verdict and
   * the `status` RPC use; without that collector the run count is unknown, so the snapshot is undefined.
   * A connection being rejected has not finished its handshake, so it is not counted as a client.
   */
  activitySnapshot(): GatewayActivity | undefined {
    if (this.getKeepAliveReasons === undefined) return undefined;
    return this.activityOf(this.getKeepAliveReasons());
  }

  /** The activity for keep-alive reasons already read — `status` reports them alongside, so it reads them once. */
  private activityOf(reasons: readonly KeepAliveReason[]): GatewayActivity {
    let activeRuns = 0;
    for (const reason of reasons) {
      if (reason.kind === "run") activeRuns += reason.runs;
    }
    let clients = 0;
    for (const connection of this.connections) {
      if (connection.isClient) clients += 1;
    }
    return { activeRuns, clients };
  }

  /** Whether at least one client (a CLI window or other client that finished the handshake) is attached. */
  private hasClientConnection(): boolean {
    for (const connection of this.connections) {
      if (connection.isClient) return true;
    }
    return false;
  }

  /**
   * Called when a reason to stay resident may have disappeared (run end, job removal, distillation end).
   * If no client is attached, it re-runs the idle verdict through `onIdle`.
   *
   * On a Gateway that has **never received** a client connection, this does nothing until its first-client limit
   * passes (`checkFirstClient`): before that, a CLI that is still starting may yet attach. After the limit the
   * Gateway is judged like one whose last client left, so a reason that kept it then (a startup system job, a
   * run) is re-checked when it ends.
   */
  checkIdle(trigger: IdleTrigger): void {
    if ((!this.everHadClient && !this.firstClientLimitPassed) || this.hasClientConnection()) return;
    this.onIdleCallback?.(trigger);
  }

  /**
   * Called once when the first-client limit passes after startup (T-1314). If no client has ever attached — the
   * CLI that launched this Gateway died, or `sponge gateway start` exited without one — it runs the same idle
   * verdict as a last disconnect. A client attached now or earlier means the disconnect path already owns the
   * verdict, so this does nothing. Probe, unauthenticated and pre-handshake connections are not clients here
   * either: a status lookup must not keep an orphaned Gateway alive.
   */
  checkFirstClient(): void {
    if (this.everHadClient || this.hasClientConnection()) return;
    this.firstClientLimitPassed = true;
    this.logger.info("gateway.idle", { reason: "no-client-yet" });
    this.onIdleCallback?.("first-client-timeout");
  }

  registerRun(runId: string, connId: string): void {
    this.runIdToConnId.set(runId, connId);
  }

  /** Called once the run's end event went out: forgets its window and remembers it ended (T-950 D8). */
  unregisterRun(runId: string): void {
    this.runIdToConnId.delete(runId);
    if (this.endedRunIds.includes(runId)) return;
    this.endedRunIds.push(runId);
    if (this.endedRunIds.length > InMemoryWsGateway.ENDED_RUNS_KEPT) this.endedRunIds.shift();
  }

  /**
   * Sends a run event to every window watching the run (T-233, T-950): the connection that submitted it,
   * each open connection whose session key is `sessionKey`, and each open connection whose seat points at the
   * run's conversation `sessionId` right now — each once. The submitter is added even when its recorded key
   * differs, so the window that sent the message never loses its own answer.
   *
   * A run nobody submitted over a connection (Telegram) is sent too: only the owner's direct conversations
   * are pointed at by more than one seat, so the conversation match never reaches another person's or a
   * group's turn, and cron runs live on their own seat and conversation. An event of a run whose end event
   * already went out is dropped — a late emit must not be drawn as the next turn.
   */
  pushRunEvent(runId: string, sessionKey: string, sessionId: string | undefined, event: string, payload: unknown): void {
    if (this.endedRunIds.includes(runId)) {
      this.logger.debug("gateway.push.run_ended", { runId, wsEvent: event, ...runEventFields(payload) });
      return;
    }
    const connId = this.runIdToConnId.get(runId);
    const windows = this.sessionConnections(sessionKey, connId, sessionId);
    if (windows.length === 0 && connId === undefined) {
      this.logger.debug("gateway.push.no_conn", {
        runId,
        wsEvent: event,
        ...runEventFields(payload),
      });
      return;
    }
    let submitterFound = false;
    for (const connection of windows) {
      if (connection.connId === connId) submitterFound = true;
      connection.push({ type: "event", event, payload });
    }
    if (connId === undefined || submitterFound) return;
    // A field named `event` would overwrite the log event name (`gateway.pushToConnId.conn-not-found`).
    // The name stays as it was so existing log searches keep matching.
    this.logger.warn("gateway.pushToConnId.conn-not-found", { runId, connId, wsEvent: event });
  }

  /**
   * The windows of a session: every open connection whose session key is `sessionKey` (normalized, so
   * spellings of one session match), plus the connection `extraConnId` even when it holds another key — the
   * window that submitted a run never loses its own run — plus, when `sessionId` is given, every connection
   * whose seat points at that conversation now (read from the session store on each call, so a switch by any
   * path is seen at once). Each connection once, in connection order. The one place that decides who sees a
   * session's runs, approvals and conversation switches (T-233, T-234, T-950). Approvals and switches pass no
   * `sessionId`: they follow the seat, not the conversation.
   */
  private sessionConnections(
    sessionKey: string | undefined,
    extraConnId?: string,
    sessionId?: string,
  ): InMemoryWsConnection[] {
    const key = sessionKey === undefined ? undefined : normalizeStoreSessionKey(sessionKey);
    const windows: InMemoryWsConnection[] = [];
    for (const connection of this.deliverable()) {
      const isExtra = extraConnId !== undefined && connection.connId === extraConnId;
      const onSeat = key !== undefined && connection.sessionKey === key;
      if (!isExtra && !onSeat && !this.seatShows(connection, sessionId)) continue;
      windows.push(connection);
    }
    return windows;
  }

  /** Whether the window's seat points at conversation `sessionId` right now. */
  private seatShows(connection: InMemoryWsConnection, sessionId: string | undefined): boolean {
    if (sessionId === undefined || connection.sessionKey === undefined) return false;
    return this.agentService.getSession(connection.sessionKey)?.sessionId === sessionId;
  }

  /**
   * Sends an event to the windows of a session except `exceptConnId` (the window that caused it, which
   * learns from its own answer). Returns how many windows it went to.
   */
  pushToSession(sessionKey: string, event: string, payload: unknown, exceptConnId?: string): number {
    let delivered = 0;
    for (const connection of this.sessionConnections(sessionKey)) {
      if (connection.connId === exceptConnId) continue;
      connection.push({ type: "event", event, payload });
      delivered += 1;
    }
    return delivered;
  }

  /**
   * What a new window of a session needs to join it (T-234): the recent turns, read the same way `/resume`
   * reads them, and the run in progress whose events will reach the window — the same rule as
   * `pushRunEvent` (T-950 D4): the run on this seat, else the run of the conversation the seat points at,
   * whichever seat started it. A run whose end already went out is left out. Its channel goes with it, since
   * the window never receives that run's `run.started` (T-1004).
   */
  sessionCatchUp(sessionKey: string): SessionCatchUp {
    const history = this.agentService.getChatHistory(sessionKey, { includeTools: true, turns: RESUME_RESTORE_TURNS });
    // Lines a newer build wrote are left out of `recent`; the window says so under them (T-1752).
    const shown = {
      recent: toTranscriptLines(history.messages),
      ...(history.newerLines > 0 ? { recentNewerLines: history.newerLines } : {}),
    };
    const runStore = this.runtime.runStore;
    const sessionId = this.agentService.getSession(sessionKey)?.sessionId;
    const activeRunId =
      runStore.getActiveRunIdForSession(sessionKey) ??
      (sessionId === undefined ? null : runStore.getActiveRunIdForConversation(sessionId));
    if (activeRunId === null || this.endedRunIds.includes(activeRunId)) return shown;
    const activeRunChannel = runStore.getRunChannel(activeRunId);
    return { ...shown, activeRunId, ...(activeRunChannel !== undefined ? { activeRunChannel } : {}) };
  }

  /**
   * The project the connected window with this key has open (T-422); undefined when no live connection
   * carries the key or it has opened no session yet.
   */
  windowProject(windowKey: string): string | undefined {
    for (const connection of this.liveWindows()) {
      if (connection.windowKey === windowKey) return connection.projectId;
    }
    return undefined;
  }

  /**
   * Every project a connected window has a session open in — with or without a window key, so the window
   * of an old CLI counts too (T-422). A project in this set must not be deleted under that window.
   * `exceptConnectionId` leaves out the connection that asked, whose own project its binding decides.
   */
  openProjects(exceptConnectionId?: string): ReadonlySet<string> {
    const open = new Set<string>();
    for (const connection of this.liveWindows()) {
      if (connection.connId === exceptConnectionId) continue;
      if (connection.projectId !== undefined) open.add(connection.projectId);
    }
    return open;
  }

  /** Connections that are up and showing a session `session.init` settled. */
  private *liveWindows(): Iterable<InMemoryWsConnection> {
    for (const connection of this.deliverable()) {
      if (connection.sessionKey !== undefined) yield connection;
    }
  }

  /**
   * Connections the Gateway may push to: handshake done, not closed, and authenticated. The one place
   * that decides who may receive an event — broadcasts, a session's windows and a project's windows all
   * walk only this (T-1215). An unauthenticated connection is kept open for `system.ping` alone, and
   * pushing to it would hand a token-less remote socket what the request gate refuses it.
   */
  private *deliverable(): Iterable<InMemoryWsConnection> {
    for (const connection of this.connections) {
      if (connection.connected && !connection.closed && connection.isAuthenticated) yield connection;
    }
  }

  /**
   * Sends the event to every connection that has opened `projectId` and returns the
   * **number of connections it was sent to**. Zero means no window will receive it,
   * so the caller stores it in the project inbox.
   */
  pushToProject(projectId: string, event: string, payload: unknown): number {
    let delivered = 0;
    for (const connection of this.deliverable()) {
      if (connection.projectId !== projectId) continue;
      connection.push({ type: "event", event, payload });
      delivered += 1;
    }
    return delivered;
  }

  /**
   * Routes an approval request for a path outside the project to the windows of the run's session — the
   * same windows its events reach — with one request id (T-234). Shared by file tools and bash (Phase B D-B4).
   *
   * The first real answer from any window decides; the other windows are told to close their dialog
   * (`settlePermission`) and a late answer from them is dropped. A window that closes stops counting; when
   * every window has closed the promise stays open, so the router's timeout denies as before. With no open
   * window (unknown runId, Telegram, etc.), returns `undefined`, and the router moves to the next surface or
   * denies. Without `sessionKey` only the submitting window is asked.
   *
   * `signal` is the router's deadline (T-298): when it aborts before any answer, every window is told to
   * close its dialog with the same settled event an answer elsewhere sends, marked `timeout`, and the
   * promise ends as a denial. Without it, dialogs close only on an answer.
   */
  pushApprovalToRun(
    runId: string,
    requestId: string,
    request: ApprovalRequest,
    sessionKey?: string,
    signal?: AbortSignal,
  ): Promise<ApprovalAnswer> | undefined {
    const connId = this.runIdToConnId.get(runId);
    if (!connId) return undefined;
    const windows = this.sessionConnections(sessionKey, connId);
    if (windows.length === 0) return undefined;
    const askedAt = Date.now();
    return new Promise<ApprovalAnswer>((resolve) => {
      let decided = false;
      const onDeadline = () => {
        if (decided) return;
        decided = true;
        for (const window of windows) window.settlePermission(requestId, "timeout");
        resolve("deny");
      };
      for (const window of windows) {
        void window.pushPermissionChallenge(requestId, request).then((answer) => {
          // A closed window is not an answer: the others may still answer, or the router times out.
          if (decided || answer === "unavailable") return;
          decided = true;
          signal?.removeEventListener("abort", onDeadline);
          // Which window answered and how fast: with several windows the first answer decides (T-234), so
          // this is the only record of who approved (T-1160). No path or command text, as in the router.
          this.logger.info("gateway.approval.answered", {
            kind: request.kind,
            answer,
            connId: window.connId,
            elapsedMs: Date.now() - askedAt,
          });
          resolve(answer);
          for (const other of windows) {
            if (other !== window) other.settlePermission(requestId, "answered");
          }
        });
      }
      if (signal?.aborted) onDeadline();
      else signal?.addEventListener("abort", onDeadline, { once: true });
    });
  }

  broadcast(event: string, payload?: unknown): void {
    // `wsEvent`, not `event`: a field named `event` would overwrite the log entry's own event name.
    this.logger.debug("gateway.broadcast", {
      wsEvent: event,
      runId: asRecord(payload)?.["runId"],
    });
    for (const connection of this.deliverable()) {
      connection.push({
        type: "event",
        event,
        payload,
      });
    }
  }
}
