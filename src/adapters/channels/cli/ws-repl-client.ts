/**
 * WsReplClient — REPL client that connects to the WebSocket gateway.
 *
 * The socket, reconnects, and the RPC methods the screen issues, assembled from two parts (T-1242):
 * `rpc-channel.ts` correlates each request with its answer and ends every wait once, and `run-view.ts` decides
 * which run the screen is drawing. Inbound, `handleFrame` routes a response to the request waiting on it, a
 * `confirm` request to the permission-challenge callback, any other gateway request to an error answer, an
 * `agent` event to the run view, and an out-of-band event (cron, system job, security alert, approval settled
 * elsewhere, conversation switched elsewhere) to the matching `WsReplClientCallbacks` member.
 */

import { WebSocket } from "ws";
import { buildConnectParams } from "../../../contracts/gateway/client-hello.js";
import { PERMISSION_CHALLENGE_METHOD, type ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import {
  parseChatSendResponse,
  parseModelSetResponse,
  parseModelsListResponse,
  parseSessionCompactResponse,
  parseSessionsResumeResponse,
  readOkReason,
  readRpcErrorLog,
  readRpcErrorMessage,
  readTranscriptLines,
} from "../../../contracts/gateway/command-responses.js";
import { buildError, ErrorCodes } from "../../../contracts/gateway/frames.js";
import { asRecord, isRecord, parseJsonRecord } from "../../../contracts/parse.js";
import {
  buildPermissionResponse,
  parsePermissionChallengeParams,
  parseSessionInitOk,
  type PermissionChallengeParams,
} from "../../../contracts/gateway/payloads.js";
import type { ApprovalChoice } from "../../../contracts/security/approval.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { cliText, type CliText } from "./cli-text.js";
import { parseCronActivityPayload, type CronActivityPayload } from "../../../contracts/cron/activity.js";
import {
  parseSystemJobActivityPayload,
  SYSTEM_JOB_ACTIVITY_EVENT,
  type SystemJobActivityPayload,
} from "../../../contracts/gateway/system-job-activity.js";
import { parseCronResultPayload } from "../../../contracts/cron/delivery.js";
import {
  SECURITY_ALERT_EVENT,
  parseSecurityAlertPayload,
} from "../../../contracts/gateway/security-alert.js";
import {
  PERMISSION_SETTLED_EVENT,
  SESSION_SWITCHED_EVENT,
  parsePermissionSettledPayload,
  parseSessionSwitchedPayload,
} from "../../../contracts/gateway/session-switched.js";
import { isKnownStream, type RuntimeStream } from "../../../contracts/runtime-events.js";
import { CHROME_START_WAIT_MS } from "../../../core/browser/chrome-start.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type {
  DefaultModelMismatchBlockedPayload,
  ProjectDeletedBlockedPayload,
  SessionInitResult,
  SkillTurnedOffBlockedPayload,
  PicturesOwnerOnlyBlockedPayload,
} from "../../../contracts/gateway/payloads.js";

/**
 * Why a `chat.send` was answered without a run: the sender closes the message's line by this reason.
 * `rpc-error` is this client's own reason: the gateway answered with an RPC error frame, not a payload (T-465).
 */
export type ChatSendRejection =
  | DefaultModelMismatchBlockedPayload["reason"]
  | ProjectDeletedBlockedPayload["reason"]
  | SkillTurnedOffBlockedPayload["reason"]
  | PicturesOwnerOnlyBlockedPayload["reason"]
  | "rpc-error";
import { readNewerLines, type TranscriptLine } from "../../../contracts/gateway/transcript-line.js";
import { errorMessage } from "../../../contracts/errors.js";
import { RpcChannel, type RpcHandlers, type RpcTimer, type Unanswered } from "./rpc-channel.js";
import { RunView, type RunViewCallbacks } from "./run-view.js";
import type { Outgoing } from "./outgoing.js";

/**
 * The answer of `sessions.resume`. `messages` are the restored conversation's recent turns; a line that does
 * not have the transcript shape is dropped (the screen loses one line, the switch itself already happened).
 * `reason` is the gateway's (`busy`, `not_found`) or, when the answer could not be read, `invalid_response`.
 * `newerLines` counts the conversation's lines a newer build wrote, left out of `messages` (T-1752); 0 when none.
 */
export type ResumeSessionResult =
  | { ok: true; messages: TranscriptLine[]; newerLines: number }
  | { ok: false; reason: string };

/**
 * Why this window's conversation changed (T-1228): its own `/clear` or `/resume`, a `/project` switch, the first
 * join, a reconnect, or another window's `/clear`/`/resume`. The screen gets the same value. `join` is apart from
 * `switch` because the window had no conversation before it, so there is nothing to clear from the screen (T-2190).
 */
export type ConversationChange = "clear" | "resume" | "switch" | "join" | "reconnect" | "elsewhere";

/** The run members (`RunViewCallbacks`, documented in `run-view.ts`) and everything else the client reports. */
export type WsReplClientCallbacks = RunViewCallbacks & {
  onConnected(hello: unknown): void;
  onPermissionChallenge(requestId: string, challenge: PermissionChallengeParams): void;
  /**
   * This approval closed (T-234): another window answered, or the deadline passed (`reason: "timeout"`, T-835).
   * `reason` is passed on as received; absent or unknown means answered elsewhere.
   */
  onPermissionSettled?(requestId: string, reason?: string): void;
  /**
   * Another window of the session switched the conversation (T-234): `cleared` (`/clear`) or `resumed`
   * (`/resume`, with the recent turns of the conversation switched to, and how many of its lines a newer build
   * wrote — 0 when none, T-1752). The screen follows it.
   */
  onSessionSwitched?(kind: "cleared" | "resumed", messages: TranscriptLine[], newerLines: number): void;
  onDefaultModelMismatchBlocked?(payload: {
    savedProfileId: string;
    fallbackProfileId: string;
    profiles: ModelProfileEntry[];
    originalMessage: Outgoing;
  }): void;
  onModelsReceived?(models: ModelProfileEntry[], openPicker?: boolean): void;
  onModelSet?(profileId: string, model: string): void;
  /**
   * Invoked when compaction was **not needed** (the context was already small enough). It is not
   * a failure, so it must be handled differently from both `onCompacted` and `onCompactFailed`.
   * Routing it to `onCompacted` would draw a compaction boundary on screen and reset the context
   * occupancy although nothing was compacted.
   */
  onCompactSkipped?(reason: string): void;
  onCompactFailed?(reason?: string): void;
  /**
   * Invoked when no compaction answer will arrive: the response timed out or the connection dropped
   * while waiting. Unlike `onCompactFailed`, the outcome is unknown — the gateway may still have
   * compacted the session — so the screen must release held input without claiming a failure.
   */
  onCompactUnresolved?(reason: string): void;
  /**
   * Invoked when `/clear`'s session reset fails. The screen is already cleared, so if this is
   * silently ignored the user believes they are in a "new session" while the previous context
   * remains — the same state as the original bug.
   */
  onSessionResetFailed?(reason?: string): void;
  /**
   * `/clear`'s session reset was confirmed (`ok: true`). The server ends the conversation's session state with
   * it, bypass included, so the status line turns bypass off only here — a reset that failed or went unanswered
   * leaves the server's bypass as it was, and the shown state with it (T-1213).
   */
  onSessionReset?(): void;
  onCronActivity?(activity: CronActivityPayload): void;
  /** A system job run started or finished (T-174 D5). */
  onSystemJobActivity?(activity: SystemJobActivityPayload): void;
  /**
   * The connection to a gateway that had answered the handshake dropped. Run events go only to the
   * connection that sent the run and a reconnect is a new connection, so nothing the screen still waits on
   * (the turn, input queued behind it, a permission question, a system job shown as running) can finish.
   * Called on every such close while a reconnect is pending — a retry that connects and drops again calls it
   * again, so the screen must treat a repeat with nothing left to close as a no-op. Called before the lost
   * notice so the closed turn reads above it; not called when the user closes the client.
   */
  onConnectionLost?(): void;
  /**
   * Delivers a cron run result (out-of-band — not tied to any run). It has the same display form as
   * `onNotice`, so callers reuse the existing `showSystemMessage` path as-is (no new wiring).
   */
  onCronResult?(sessionKey: string, text: string): void;
  /**
   * Reports a security alert (out-of-band) — a protected file was changed during a run by a route
   * other than the tools. It must be distinguished from cron results, so it has its own callback (callers
   * render it in the warning color).
   */
  onSecurityAlert?(sessionKey: string, text: string): void;
  onError(err: Error): void;
  onClose(): void;
};

export type WsReplClientConnectOptions = {
  url: string;
  callbacks: WsReplClientCallbacks;
  connectTimeoutMs?: number;
  /**
   * Optional structured logger. Records frame validation failures.
   *
   * It is optional because the client must work without a logger (tests, lightweight callers),
   * and validation failures are fail-soft, so the feature does not change when no log is present.
   */
  logger?: StructuredLogger;
};

export class WsReplClient {
  /** Connection notices in the display language settled when the CLI process started. */
  private readonly text: CliText["connection"];
  private ws: WebSocket | null = null;
  private nextId = 1;
  /**
   * The conversation key this window is on — the one source of it (T-1228): input, commands and the status
   * line read it through `currentSessionKey()`. Set only by `enterConversation`, so a `/project` switch whose
   * `session.init` is refused or unanswered leaves the window on the conversation it shows. A conversation
   * switch event for another key (this window moved while it was on its way) is not this window's.
   */
  private sessionKey: string | undefined;
  /** Requests waiting for their answer — every request goes through it, so each wait ends exactly once. */
  private readonly rpc: RpcChannel;
  /** Which run the screen is drawing; lives across reconnects. */
  private readonly runs: RunView;
  /**
   * Count of conversation changes (`enterConversation`). The screen moves to the new conversation at once,
   * but compaction responses requested before the change arrive later. If the value at response time differs
   * from the value at request time, that response belongs to the conversation that was left.
   */
  private resetGeneration = 0;
  private lastChange: ConversationChange | undefined;
  private callbacks: WsReplClientCallbacks | undefined;
  private logger: StructuredLogger | undefined;

  private reconnectMeta: {
    url: string;
    callbacks: WsReplClientCallbacks;
    startedAt: number;
    attempt: number;
  } | null = null;
  /**
   * Whether `onClose` already ran for the current window. Giving up reports it first, and the close of the
   * socket that failed the last attempt arrives afterwards on the no-reconnect branch; the window hears it once.
   */
  private closeReported = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Whether the user was already told about the disconnect. Not repeated per retry; announced once
   * on recovery.
   */
  private disconnectNotified = false;
  /**
   * Whether a handshake has ever succeeded. Before that there is no session to restore, so a closed
   * socket is a connect failure for the caller to report, not an outage to announce and retry
   * (2026-10-13 F-9, TC-CHAT-14).
   */
  private hasConnected = false;
  private readonly RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
  private readonly RECONNECT_TIMEOUT_MS = 60_000;
  /**
   * How long a `/compact` answer is awaited. Held input stays blocked until the answer, so the wait
   * must end. The gateway's own summary call gives up after 60s and falls back to pruning, so a healthy
   * gateway always answers well within this; it only catches a gateway that cannot answer at all.
   * Shorter would report a compaction that is about to succeed as unresolved.
   */
  private readonly COMPACT_RESPONSE_TIMEOUT_MS = 120_000;
  /**
   * How long every request without a wait of its own is awaited. None of them goes through an LLM or starts
   * Chrome — the slowest, `context.inspect`, lists the session's tools — so a gateway that has not answered by
   * then is not going to. A late answer is dropped; the request has already ended.
   */
  private static readonly RPC_RESPONSE_TIMEOUT_MS = 30_000;
  /**
   * How long a `browser.login` answer is awaited (T-2213). The gateway answers once the window is open, and may
   * first wait for Chrome to start: that whole wait, then the usual one for the rest. Shorter would report a
   * failure while the window is still coming.
   * Not covered: a start and a page load that both run to their limits, and a queue behind the project's other
   * browser work.
   */
  private static readonly BROWSER_LOGIN_RESPONSE_TIMEOUT_MS = CHROME_START_WAIT_MS + WsReplClient.RPC_RESPONSE_TIMEOUT_MS;

  /**
   * The key this window sends for itself (`cli:w-…`, T-422) on `session.init` and every `project.*` request,
   * so the gateway answers `/project` for the project this window shows. Absent: requests carry no key and
   * the gateway uses its default CLI binding.
   */
  private readonly windowKey: string | undefined;

  /** `timer` replaces the wait timers (tests); the system timers otherwise. */
  constructor(options: { locale: Locale; windowKey?: string; timer?: RpcTimer }) {
    this.text = cliText(options.locale).connection;
    this.windowKey = options.windowKey;
    this.rpc = new RpcChannel({
      // Bound late, so a frame writer swapped on the instance is the one requests use.
      send: (frame) => this.sendFrame(frame),
      timeoutMs: WsReplClient.RPC_RESPONSE_TIMEOUT_MS,
      describe: (why) => this.unansweredReason(why),
      report: (method, why, userWaiting) => this.reportUnanswered(method, why, userWaiting),
      ...(options.timer ? { timer: options.timer } : {}),
    });
    this.runs = new RunView({
      callbacks: () => this.callbacks,
      logger: () => this.logger,
      unknownRunError: this.text.runFailedUnknown,
    });
  }

  /** The conversation key this window is on, or undefined before the first `session.init` answer. */
  currentSessionKey(): string | undefined {
    return this.sessionKey;
  }

  /** How this window came to the conversation it is on, or undefined before the first `session.init` answer. */
  conversationChange(): ConversationChange | undefined {
    return this.lastChange;
  }

  /**
   * This window is now on conversation `key` (T-1228). Every way the conversation changes comes through here,
   * so the three steps always go together: the key, the generation that makes a late compaction answer of the
   * old conversation stale, and leaving another seat's run watched on it. The steps do not depend on `why`: it goes
   * to the log and, through `conversationChange()`, to the screen.
   */
  private enterConversation(key: string, why: ConversationChange): void {
    this.logger?.info("cli.conversation.entered", { why });
    this.sessionKey = key;
    this.lastChange = why;
    this.resetGeneration += 1;
    this.runs.leaveForeign();
  }

  /** The window key as a request field, for the requests that name a window. */
  private windowField(): { channelKey?: string } {
    return this.windowKey !== undefined ? { channelKey: this.windowKey } : {};
  }

  async connect(opts: WsReplClientConnectOptions): Promise<void> {
    const ws = new WebSocket(opts.url);
    this.ws = ws;
    this.callbacks = opts.callbacks;
    this.logger = opts.logger;
    if (!this.reconnectMeta) {
      this.closeReported = false;
      this.reconnectMeta = { url: opts.url, callbacks: opts.callbacks, startedAt: 0, attempt: 0 };
    }

    return new Promise<void>((resolve, reject) => {
      const connectId = this.makeId("connect");
      const timeout = setTimeout(() => {
        reject(new Error(this.text.connectTimeout(opts.url)));
      }, opts.connectTimeoutMs ?? 10_000);

      ws.on("open", () => {
        // The handshake goes **over this socket**. `sendFrame` uses `this.ws` (the latest attempt), so
        // with overlapping reconnects, an earlier handshake could go to a not-yet-open socket and fail.
        ws.send(JSON.stringify({
          type: "req",
          id: connectId,
          method: "connect",
          params: buildConnectParams({ id: "sponge-cli", mode: "repl" }),
        }));
      });

      ws.on("message", (data) => {
        // A frame that is not a JSON record is dropped with a warning and the connection stays up (T-712):
        // one bad frame must not end the conversation. Only reason and length are logged — a frame can carry conversation.
        const text = data.toString();
        const parsed = parseJsonRecord(text);
        if (!parsed.ok) {
          this.logger?.warn("cli.ws.frame_rejected", { reason: parsed.reason, length: text.length });
          return;
        }
        const frame = parsed.value;

        // Handshake response
        if (frame["type"] === "res" && frame["id"] === connectId) {
          clearTimeout(timeout);
          if (frame["ok"] === true) {
            // A connection that came up ends the outage. The give-up clock and the backoff measure one
            // outage, not the client's lifetime: left running, the next disconnect more than a minute
            // later was already "timed out" and the CLI quit without a single attempt (2026-10-13 F-6).
            this.hasConnected = true;
            if (this.reconnectMeta) {
              this.reconnectMeta.startedAt = 0;
              this.reconnectMeta.attempt = 0;
            }
            opts.callbacks.onConnected(frame["payload"]);
            if (this.disconnectNotified) {
              this.disconnectNotified = false;
              this.notifyConnection(this.text.reconnected);
            }
            resolve();
          } else {
            const err = new Error(`gateway handshake failed: ${JSON.stringify(frame["error"])}`);
            reject(err);
          }
          return;
        }

        this.handleFrame(frame, opts.callbacks);
      });

      ws.on("error", (err) => {
        clearTimeout(timeout);
        const error = connectErrorOf(err);
        opts.callbacks.onError(error);
        reject(error);
      });

      ws.on("close", () => {
        if (!this.hasConnected) {
          // Settles a close that came without an `error` event; after one, this reject is a no-op.
          clearTimeout(timeout);
          reject(new Error(`the gateway closed the connection before the handshake: ${opts.url}`));
          return;
        }
        // No answer to a request sent on this socket can arrive any more; a reconnect is a new connection.
        this.rpc.endAll("connection-lost");
        this.runs.connectionClosed();
        // The reconnect re-enters the same conversation on a new connection. Every wait was ended just above,
        // so nothing asked on the old socket is dropped; a request sent after the reconnect is newer and stays.
        if (this.reconnectMeta && this.sessionKey !== undefined) this.enterConversation(this.sessionKey, "reconnect");
        if (this.reconnectMeta) {
          // Nor a run's or system job's end event: the screen closes what it still shows as running, outcome
          // unknown. Nothing can start while disconnected, so a repeat finds nothing left to close.
          opts.callbacks.onConnectionLost?.();
          if (!this.disconnectNotified) {
            this.disconnectNotified = true;
            this.notifyConnection(this.text.lost);
          }
          this._startReconnect();
        } else if (!this.closeReported) {
          this.closeReported = true;
          opts.callbacks.onClose();
        }
      });
    });
  }

  /**
   * Returns whether the frame was written. When it was not, `onNotSent` runs just before the not-sent notice,
   * so a caller can show the user's line first and the notice under it (both happen synchronously here).
   * `onRejected` runs when the gateway answers without a run, so a caller that queued the line closes it (T-430):
   * before the deleted-project and RPC-error notices (the line goes above them), and after the model-mismatch
   * callback (the re-selection it opens exists by then).
   * Before the first `session.init` answer there is no conversation to send to (an empty `sessionKey`): the message
   * counts as not sent, without a frame the gateway would only refuse.
   */
  sendMessage(
    message: Outgoing,
    sessionKey: string,
    modelProfileId?: string,
    onNotSent?: () => void,
    onRejected?: (reason: ChatSendRejection) => void,
  ): boolean {
    const notSent = (): void => {
      onNotSent?.();
      this.notifyConnection(this.text.messageNotSent);
    };
    if (sessionKey === "") {
      notSent();
      return false;
    }
    // Normal progress of chat.send (accepted/final) arrives separately as runId-based event frames,
    // so here we only detect the block response caused by a defaultModel mismatch. A missing answer
    // says nothing about the run, so only a message that was never sent is reported.
    const text = typeof message === "string" ? message : message.text;
    const pictures = typeof message === "string" ? undefined : message.pictures;
    return this.request(
      "chat.send",
      { sessionKey, message: text, ...(pictures ? { pictures } : {}), ...(modelProfileId ? { models: [modelProfileId] } : {}) },
      {
        onAnswer: (payload) => {
          const answer = this.readRunAnswer(payload, "cli.chat_send.rpc_error", onRejected);
          const blocked = answer.blocked;
          // A run started: say so when it did not get the pictures (an older Gateway, or not the owner's session).
          if (pictures && answer.runId !== undefined && !blocked && answer.pictures !== pictures.length) {
            const [kind, line] = answer.pictures === undefined
              ? ["pictures-not-delivered", this.text.picturesNotDelivered]
              : ["pictures-owner-only", this.text.picturesOwnerOnly];
            this.callbacks?.onNotice?.(kind, line, { severity: "warning" });
          }
          if (blocked?.kind === "default-model-mismatch") {
            this.callbacks?.onDefaultModelMismatchBlocked?.({
              savedProfileId: blocked.savedProfileId,
              fallbackProfileId: blocked.fallbackProfileId,
              profiles: blocked.profiles,
              originalMessage: message,
            });
            onRejected?.("default-model-mismatch");
          }
        },
        onUnanswered: (why) => {
          if (why === "not-sent") notSent();
        },
      },
      { id: this.makeId("chat.send") },
    );
  }

  /**
   * `/skills new <name> [purpose]`: asks the Gateway to put the "draft this skill" turn into the session. The sentence is
   * built there — it names a tool, and only the Gateway knows the name the session's model calls it by. The run
   * that follows is this window's own, like one `chat.send` started.
   * Returns whether the frame was written; like `sendMessage`, a request without a conversation yet (an empty
   * `sessionKey`) counts as not sent. The not-sent notice is shown here, before this returns.
   */
  requestSkillNew(name: string, sessionKey: string, purpose?: string): boolean {
    if (sessionKey === "") {
      this.notifyConnection(this.text.messageNotSent);
      return false;
    }
    return this.request(
      "skill.new",
      { sessionKey, name, ...(purpose !== undefined ? { purpose } : {}) },
      {
        onAnswer: (payload) => {
          this.readRunAnswer(payload, "cli.skill_new.rpc_error");
        },
        onUnanswered: (why) => {
          if (why === "not-sent") this.notifyConnection(this.text.messageNotSent);
        },
      },
      { id: this.makeId("skill.new") },
    );
  }

  /**
   * The first answer to a request that starts a run (`chat.send`, `skill.new`). Records the run as this window's
   * own and shows a refusal: an RPC error frame (bad params, a failed profile lookup, ...) means nothing ran — the
   * gateway's own wording is English and already in its log, so the screen shows a sentence in the display
   * language and the detail goes to the log only (T-465); a deleted project or a turned-off skill gets the gateway's sentence.
   * Returns the refusal for the caller's own handling (the model-mismatch picker is `chat.send`'s).
   */
  private readRunAnswer(
    payload: unknown,
    rpcErrorEvent: string,
    onRejected?: (reason: ChatSendRejection) => void,
  ): ReturnType<typeof parseChatSendResponse> {
    const rpcError = readRpcErrorLog(payload);
    if (rpcError) {
      this.logger?.warn(rpcErrorEvent, rpcError);
      onRejected?.("rpc-error");
      this.callbacks?.onNotice?.("chat-send-failed", this.text.messageFailed, { severity: "warning" });
      return {};
    }
    const answer = parseChatSendResponse(payload);
    if (answer.runId !== undefined) this.runs.markOwn(answer.runId);
    const blocked = answer.blocked;
    // The session's project was deleted, or the message called a skill that is off: nothing ran, and the gateway's
    // sentence says what to do next.
    if (blocked?.kind === "project-deleted" || blocked?.kind === "skill-turned-off") {
      onRejected?.(blocked.kind);
      this.callbacks?.onNotice?.(blocked.kind, blocked.text, { severity: "warning" });
    }
    if (blocked?.kind === "pictures-owner-only") {
      onRejected?.(blocked.kind);
      this.callbacks?.onNotice?.(blocked.kind, blocked.text ?? this.text.messageFailed, { severity: "warning" });
    }
    return answer;
  }

  /**
   * `openPicker` is the user's `/model` (waited on: a missing answer is reported); the connect-time call is a
   * background refresh, so only a request that was never sent is reported.
   */
  fetchModels(openPicker = true): void {
    // Opening the picker asks the Gateway to list the models again, local servers and remote providers alike, so a
    // model that is new since the last listing shows. The connect-time request does not, so connecting never waits.
    this.request("models.list", openPicker ? { refreshLocal: true } : {}, {
      onAnswer: (payload) => {
        // An RPC error frame is not an empty list: do not open an empty picker. The English detail goes to the
        // log only; the screen gets a sentence in the display language (T-475).
        if (this.reportRpcError("models.list", payload, "models-list-failed", this.text.modelsListFailed)) return;
        this.callbacks?.onModelsReceived?.(parseModelsListResponse(payload), openPicker);
      },
    }, { userWaiting: openPicker });
  }

  setModel(profileId: string): void {
    this.request("model.set", { profileId }, {
      onAnswer: (payload) => {
        // A config-file refusal carries a reason sentence meant for the screen (a newer sponge wrote the file, or
        // it is broken); every other error keeps the generic sentence. Unknown codes fall back to the generic one.
        const error = readRpcErrorLog(payload);
        const shown = error?.code === ErrorCodes.CONFIG_WRITE_REFUSED ? error.message : this.text.modelSetFailed;
        if (this.reportRpcError("model.set", payload, "model-set-failed", shown)) return;
        const result = parseModelSetResponse(payload);
        if (result) this.callbacks?.onModelSet?.(result.profileId, result.model);
      },
    });
  }

  /**
   * Round trip for session.init. If sessionKey is omitted, the gateway resolves the project:<id>:cli:main
   * key via the lastProject binding and returns it. On reconnect, the existing key is passed through
   * as-is to re-register.
   */
  sessionInit(
    cwd: string,
    sessionKey?: string,
    options: { wantsRecent?: boolean; redraw?: boolean } = {},
  ): Promise<SessionInitResult> {
    // wantsMissed: This CLI shows missed notifications, so the server may empty the inbox and send them.
    // wantsRecent: a new window asks (T-234); a reconnect keeps its screen.
    // redraw: a `/project` switch to another conversation also asks, and reports an empty history too so
    // the old project's screen is cleared (T-884).
    const redraw = options.redraw === true;
    const wantsRecent = options.wantsRecent === true || redraw;
    const params = {
      ...(sessionKey ? { sessionKey } : {}),
      cwd,
      wantsMissed: true,
      ...(wantsRecent ? { wantsRecent } : {}),
      ...this.windowField(),
    };
    return this.ask<SessionInitResult>("session.init", params, (payload, resolve, reject) => {
      // Failure responses have a different schema that the parser would filter out, so they are
      // checked first.
      const failure = readOkReason(payload);
      if (failure.ok === false) {
        reject(new Error(failure.reason ?? "session.init failed"));
        return;
      }
      const parsed = parseSessionInitOk(payload);
      // If parsing fails, the caller's key is kept when one was passed (fail-soft).
      // It continues without trust coordinates; only the trust badge is not shown.
      const resolved = parsed?.sessionKey ?? sessionKey;
      if (!resolved) {
        reject(new Error("session.init returned no sessionKey"));
        return;
      }
      // A `/project` switch to another conversation, or the first join. An answer for the conversation this
      // window is already on (a reconnect, a switch to the shown project) changes nothing: its compaction answer
      // and the run it watches stay valid.
      if (redraw || resolved !== this.sessionKey) {
        this.enterConversation(resolved, !redraw && this.sessionKey === undefined ? "join" : "switch");
      }
      // Joined here, while the answer frame is handled, so no later frame of the run can arrive first.
      if (wantsRecent) {
        this.runs.join(parsed?.recent ?? [], parsed?.activeRunId, parsed?.activeRunChannel, redraw, parsed?.recentNewerLines ?? 0);
      }
      resolve({
        sessionKey: resolved,
        ...(parsed?.trust ? { trust: parsed.trust } : {}),
        ...(parsed?.telegramBound !== undefined ? { telegramBound: parsed.telegramBound } : {}),
        ...(parsed?.workspaceDir ? { workspaceDir: parsed.workspaceDir } : {}),
        ...(parsed?.missed ? { missed: parsed.missed } : {}),
        // An empty array is a snapshot ("nothing running"), so test for undefined, not truthiness.
        ...(parsed?.runningSystemJobs !== undefined ? { runningSystemJobs: parsed.runningSystemJobs } : {}),
        ...(parsed?.cronJobs !== undefined ? { cronJobs: parsed.cronJobs } : {}),
        ...(parsed?.bypass !== undefined ? { bypass: parsed.bypass } : {}),
      });
    });
  }

  /** Round trip for project.*, skill.*, and context.* RPCs. Returns the payload as-is. */
  projectRequest(
    method:
      | "context.inspect"
      | "usage.get"
      | "systemJobs.usage"
      | "context.set"
      | "context.list"
      | "context.clear"
      | "grants.list"
      | "grants.revoke"
      | "bypass.get"
      | "bypass.set"
      | "structure.show"
      | "structure.apply"
      | "structure.reject"
      | "structure.undo"
      | "structure.rename"
      | "browser.login"
      | "browser.clear"
      | "browser.history"
      | "project.list"
      | "project.current"
      | "project.use"
      | "project.new"
      | "project.delete"
      | "skill.list"
      | "skill.show"
      | "skill.approve"
      | "skill.delete"
      | "skill.trash"
      | "skill.restore"
      | "skill.setEnabled"
      | "sessions.history",
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    // Only `project.*` answers depend on which window asks (T-422).
    const sent = method.startsWith("project.") ? { ...params, ...this.windowField() } : params;
    return this.ask<Record<string, unknown>>(method, sent, (payload, resolve, reject) => {
      const error = readRpcErrorMessage(payload, "project request failed");
      if (error !== undefined) {
        reject(new Error(error));
        return;
      }
      resolve(isRecord(payload) ? payload : {});
    }, method === "browser.login" ? { timeoutMs: WsReplClient.BROWSER_LOGIN_RESPONSE_TIMEOUT_MS } : {});
  }

  /**
   * Approval response. Except for `"deny"`, the scope is sent along — the gateway reads `allowed:true`
   * without a `scope` as "once" (for old client compatibility), so new clients always specify it.
   */
  respondPermission(requestId: string, answer: ApprovalChoice | "deny"): void {
    this.sendFrame(buildPermissionResponse(requestId, answer));
  }

  /**
   * Stops the run in `sessionKey`. The run's own events report the stop, so a normal answer changes nothing; the
   * user is waiting on the stop, so a missing answer and an RPC error answer are both reported.
   */
  abort(sessionKey: string): void {
    this.request("chat.abort", { sessionKey }, {
      onAnswer: (payload) => {
        this.reportRpcError("chat.abort", payload, "abort-failed", this.text.abortFailed);
      },
    }, { id: this.makeId("chat.abort") });
  }

  compact(sessionKey: string): void {
    const requestedAt = this.resetGeneration;
    this.request("sessions.compact", { sessionKey }, {
      onAnswer: (payload) => {
        // A `/clear` happened during compaction. This response (compacted, skipped, or failed) is from the
        // old session: showing it would print an old summary or a stray failure. The server skips it
        // too (`ok:false`).
        if (requestedAt !== this.resetGeneration) {
          this.logger?.info("cli.compact.stale_response_dropped", { sessionKey });
          return;
        }
        // 3-state contract — see `SessionCompactionOutcome` in contracts/compaction/session-compactor.ts.
        // `ok` means "the request was processed normally", not "compacted", so `compacted` must be checked too.
        const outcome = parseSessionCompactResponse(payload);
        // Said before the result: the answer waited behind a run of the conversation (another seat's — this
        // window holds its own `/compact` until its run ends), which is why it took that long.
        if (outcome.notice !== undefined) this.callbacks?.onNotice?.("compact-waited", outcome.notice);
        if (outcome.kind === "compacted") {
          this.callbacks?.onCompacted?.(outcome.summary);
        } else if (outcome.kind === "skipped") {
          this.callbacks?.onCompactSkipped?.(outcome.reason ?? this.text.compactNotNeeded);
        } else {
          this.callbacks?.onCompactFailed?.(outcome.reason);
        }
      },
      onUnanswered: (why) => {
        // Never sent, so the outcome is certain: a failure, which also releases held input.
        if (why === "not-sent") {
          this.callbacks?.onCompactFailed?.(this.text.notConnected);
          return;
        }
        // Sent but unanswered: the gateway may still have compacted, so it is not called a failure.
        // A wait from before a `/clear` belongs to the old session and ends silently, like its late answer would.
        if (requestedAt !== this.resetGeneration) return;
        this.callbacks?.onCompactUnresolved?.(this.unansweredReason(why));
      },
    }, { timeoutMs: this.COMPACT_RESPONSE_TIMEOUT_MS });
  }

  /**
   * `/clear` — starts a new gateway session (branches to a new sessionId, previous transcript preserved).
   * The server handler already exists and is reused; no new RPC is added.
   */
  resetSession(sessionKey: string): void {
    this.enterConversation(sessionKey, "clear");
    this.request("sessions.reset", { sessionKey }, {
      onAnswer: (payload) => {
        const answer = readOkReason(payload);
        if (answer.ok !== true) this.callbacks?.onSessionResetFailed?.(answer.reason);
        else this.callbacks?.onSessionReset?.();
      },
      // The screen is already cleared, so a reset that cannot be confirmed must be reported.
      onUnanswered: (why) => this.callbacks?.onSessionResetFailed?.(this.unansweredReason(why)),
    });
  }

  /**
   * `/resume` — switches this session key back to a conversation closed with `/clear`. Resolves with the
   * gateway's answer (`ok:false` is an answer, not an error); rejects when no answer comes (not connected,
   * timed out, connection lost) or the gateway returned an RPC error.
   *
   * Only a confirmed switch enters the conversation, like `/clear`: a compaction answer still on its way
   * belongs to the conversation that was left. A refused switch keeps the conversation, so it stays valid.
   */
  resumeSession(sessionKey: string, sessionId: string): Promise<ResumeSessionResult> {
    return this.ask<ResumeSessionResult>("sessions.resume", { sessionKey, sessionId }, (payload, resolve, reject) => {
      const error = readRpcErrorMessage(payload, "sessions.resume failed");
      if (error !== undefined) {
        reject(new Error(error));
        return;
      }
      const answer = parseSessionsResumeResponse(payload);
      if (answer.ok) {
        this.enterConversation(sessionKey, "resume");
        this.noteDroppedLines(answer.dropped);
        resolve({ ok: true, messages: answer.messages, newerLines: answer.newerLines });
        return;
      }
      resolve(answer);
    });
  }

  close(): void {
    // The user is leaving: stop waiting without reporting anything — a failure line would land on a
    // screen that is closing, and the process ends with the waits.
    this.rpc.dispose();
    this.reconnectMeta = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  // ── Private ──────────────────────────────────────────────────────────────

  /** One request through the channel (see `rpc-channel.ts`); a request the user waits on unless it says not. */
  private request(
    method: string,
    params: Record<string, unknown>,
    handlers: RpcHandlers,
    options: { id?: string; timeoutMs?: number; userWaiting?: boolean } = {},
  ): boolean {
    return this.rpc.request(method, params, handlers, options);
  }

  private ask<T>(
    method: string,
    params: Record<string, unknown>,
    decide: (payload: unknown, resolve: (value: T) => void, reject: (error: Error) => void) => void,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    return this.rpc.ask(method, params, decide, options);
  }

  private unansweredReason(why: Unanswered): string {
    if (why === "not-sent") return this.text.notConnected;
    return why === "timed-out" ? this.text.responseTimedOut : this.text.responseConnectionLost;
  }

  /**
   * Reports an RPC error answer and returns `true`, or returns `false` when the answer is not one. The English
   * detail goes to the log only; the screen gets `message` in the display language.
   */
  private reportRpcError(method: string, payload: unknown, kind: string, message: string): boolean {
    const error = readRpcErrorLog(payload);
    if (!error) return false;
    this.logger?.warn("cli.rpc_error", { method, ...error });
    this.callbacks?.onNotice?.(kind, message, { severity: "warning" });
    return true;
  }

  /**
   * A request without its own handling ended unanswered. A request that was never sent is always reported; a
   * timeout or a dropped connection only when the user waits on it — a background request's late or lost
   * answer changes nothing on screen.
   */
  private reportUnanswered(method: string, why: Unanswered, userWaiting: boolean): void {
    if (why === "not-sent") {
      this.notifyConnection(this.text.requestNotSent(method));
      return;
    }
    if (!userWaiting) return;
    this.callbacks?.onNotice?.("request-unanswered", this.text.requestUnanswered(method, this.unansweredReason(why)), {
      severity: "warning",
    });
  }

  private _startReconnect(): void {
    const meta = this.reconnectMeta;
    if (!meta) return;
    // A failed attempt reaches here from both the `close` handler and the `connect()` catch, so only one
    // retry is scheduled; overlapping retries would open more than one connection in parallel.
    if (this.reconnectTimer) return;

    if (meta.startedAt === 0) meta.startedAt = Date.now();
    const elapsed = Date.now() - meta.startedAt;

    if (elapsed >= this.RECONNECT_TIMEOUT_MS) {
      process.stderr.write(`${this.text.gaveUpStderr}\n`);
      this.notifyConnection(this.text.gaveUp);
      this.reconnectMeta = null;
      this.closeReported = true;
      meta.callbacks.onClose();
      return;
    }

    const delay = this.RECONNECT_DELAYS_MS[Math.min(meta.attempt, this.RECONNECT_DELAYS_MS.length - 1)];
    meta.attempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // `connect` replaces the logger with what it is given, so a reconnect passes the current one on.
      void this.connect({ url: meta.url, callbacks: meta.callbacks, logger: this.logger }).catch(() => {
        this._startReconnect();
      });
    }, delay);
  }

  private handleFrame(frame: Record<string, unknown>, cb: WsReplClientCallbacks): void {
    // Pending RPC responses (model.set, models.list, etc.)
    const id = frame["id"];
    if (frame["type"] === "res" && typeof id === "string") {
      if (this.rpc.answer(id, frame["ok"], frame["payload"], frame["error"])) return;
    }

    // Permission challenge: gateway → client (type=req, method=confirm)
    if (frame["type"] === "req" && frame["method"] === PERMISSION_CHALLENGE_METHOD) {
      cb.onPermissionChallenge(frame["id"] as string, parsePermissionChallengeParams(frame["params"]));
      return;
    }

    // Any other gateway request: this build does not know it. It is answered with the error the gateway gives an
    // unknown method of ours, so the gateway's wait ends instead of running into its timeout.
    if (frame["type"] === "req") {
      this.answerUnknownRequest(frame);
      return;
    }

    // Cron job start and end (CLI Ambient Status WS-2). It is a global event not tied to any run or session,
    // so it arrives under its own event name, separate from the "agent" stream.
    if (frame["type"] === "event" && frame["event"] === "cronActivity") {
      const activity = parseCronActivityPayload(frame["payload"]);
      if (activity) cb.onCronActivity?.(activity);
      return;
    }

    // System job start and end (T-174 D5) — the system job queue's own event, apart from `cronActivity`.
    if (frame["type"] === "event" && frame["event"] === SYSTEM_JOB_ACTIVITY_EVENT) {
      const activity = parseSystemJobActivityPayload(frame["payload"]);
      if (activity) cb.onSystemJobActivity?.(activity);
      return;
    }

    // Delivers a cron run result. Like the event above, it is not tied to any run or session.
    if (frame["type"] === "event" && frame["event"] === "cronResult") {
      const result = parseCronResultPayload(frame["payload"]);
      if (result) cb.onCronResult?.(result.sessionKey, result.text);
      return;
    }

    // Security alert: out-of-band like cron results, but distinct in meaning, so it has its own event name.
    if (frame["type"] === "event" && frame["event"] === SECURITY_ALERT_EVENT) {
      const alert = parseSecurityAlertPayload(frame["payload"]);
      if (alert) cb.onSecurityAlert?.(alert.sessionKey, alert.text);
      return;
    }

    // Another window answered an approval this window also shows (T-234).
    if (frame["type"] === "event" && frame["event"] === PERMISSION_SETTLED_EVENT) {
      const settled = parsePermissionSettledPayload(frame["payload"]);
      if (settled) cb.onPermissionSettled?.(settled.requestId, settled.reason);
      return;
    }

    // Another window switched the conversation (T-234).
    if (frame["type"] === "event" && frame["event"] === SESSION_SWITCHED_EVENT) {
      const switched = parseSessionSwitchedPayload(frame["payload"]);
      if (!switched || switched.sessionKey !== this.sessionKey) return;
      // Like this window's own `/clear` or `/resume`: an answer still on its way belongs to the old conversation.
      this.enterConversation(switched.sessionKey, "elsewhere");
      if (switched.kind === "resumed") {
        cb.onSessionSwitched?.("resumed", this.transcriptLines(switched.messages), readNewerLines(switched.newerLines));
      } else {
        cb.onSessionSwitched?.("cleared", [], 0);
      }
      return;
    }

    // All runtime events come as type=event, event="agent"
    if (frame["type"] !== "event" || frame["event"] !== "agent") return;

    const payload = asRecord(frame["payload"]);
    if (!payload) return;

    const rawStream = payload["stream"];
    // Silently ignores a stream this build does not know, so an older CLI does not break when a newer
    // server sends a new stream (forward compatibility).
    if (typeof rawStream !== "string" || !isKnownStream(rawStream)) return;
    const stream: RuntimeStream = rawStream;
    const runId = typeof payload["runId"] === "string" ? payload["runId"] : "";

    this.runs.handleAgentEvent(cb, stream, runId, payload["data"]);
  }

  /** Answers a gateway request this build does not know, and logs its method (never its params). */
  private answerUnknownRequest(frame: Record<string, unknown>): void {
    const method = typeof frame["method"] === "string" ? frame["method"] : String(frame["method"]);
    this.logger?.warn("cli.ws.unknown_request", { method });
    const id = frame["id"];
    if (typeof id !== "string") return;
    this.sendFrame({
      type: "res",
      id,
      ok: false,
      error: buildError(ErrorCodes.INVALID_REQUEST, `unknown method: ${method}`),
    });
  }

  /**
   * Transcript lines of a restored conversation. A line without the transcript shape is dropped (the
   * screen loses one line, the switch itself already happened).
   */
  private transcriptLines(raw: unknown): TranscriptLine[] {
    const { messages, dropped } = readTranscriptLines(raw);
    this.noteDroppedLines(dropped);
    return messages;
  }

  private noteDroppedLines(dropped: number): void {
    if (dropped > 0) this.logger?.warn("cli.resume.messages_dropped", { dropped });
  }

  /**
   * Sends a frame if connected and says whether it went out. A frame that could not be sent must not
   * vanish silently — `/clear` and messages sent after the gateway died once did, with no indication
   * (2026-09-28 F-10, TC-CHAT-08) — so every request's caller reports `false` (`request()` ends the wait
   * as not sent).
   */
  private sendFrame(frame: unknown): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
      return true;
    }
    return false;
  }

  private notifyConnection(message: string): void {
    this.callbacks?.onNotice?.("connection", message);
  }

  private makeId(prefix: string): string {
    return `${prefix}-${this.nextId++}`;
  }
}

/**
 * Node tries every address of a host (IPv6 and IPv4) and, when all fail, raises an AggregateError
 * whose own message is empty — printed as is, the user saw only the class name. Its parts carry the
 * real causes (`connect ECONNREFUSED 127.0.0.1:3999`), so they become the message.
 */
export function connectErrorOf(err: unknown): Error {
  if (err instanceof AggregateError && err.message === "") {
    const parts = err.errors.map((e: unknown) => errorMessage(e));
    return new Error(parts.length > 0 ? [...new Set(parts)].join("; ") : "AggregateError");
  }
  return err instanceof Error ? err : new Error(String(err));
}
