import { randomUUID, timingSafeEqual } from "node:crypto";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { ErrorCodes, buildError, validateRequestFrame } from "../../contracts/gateway/frames.js";
import { PERMISSION_CHALLENGE_METHOD, buildPermissionChallengeParams, buildHelloPayload, parsePermissionResponse, permissionAnswerOf } from "../../contracts/gateway/payloads.js";
import { CLIENT_MODE_PROBE, parseConnectParams } from "../../contracts/gateway/params.js";
import {
  type ApprovalAnswer,
  type ApprovalChoice,
  type ApprovalRequest,
} from "../../contracts/security/approval.js";
import { PERMISSION_SETTLED_EVENT, type PermissionSettledReason } from "../../contracts/gateway/session-switched.js";
import { PROTOCOL_MISMATCH_MESSAGE, buildProtocolMismatchDetails } from "../../contracts/gateway/protocol-mismatch.js";
import { MANUAL_RESPONSE, type MethodContext, type ConnectionGateway } from "./handler-types.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import { errorMessage } from "../../contracts/errors.js";
import { asRecord } from "../../contracts/parse.js";
import { gatewayErrorOf } from "./handlers/gateway-error.js";

/**
 * Methods allowed without authentication. The handshake (connect) takes a separate path, and
 * every other state-changing or secret-exposing RPC can only be called on an authenticated
 * connection. system.ping is allowed unauthenticated because it is a liveness check with no side effects.
 */
const UNAUTHENTICATED_METHODS = new Set<string>(["system.ping"]);

/** Compares both length and content in constant time. A length mismatch returns false immediately. */
function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type WsConnectionOptions = {
  /**
   * Where every frame for the client goes (the real WS server sends it on the socket). A connection
   * has one exit: with `onPush` nothing is kept, and without it frames wait in the outbox until a
   * same-process reader takes them with `drainOutbox()`. Keeping both let a watching client's
   * stream pile up in Gateway memory, since nothing drained it while the client stayed quiet.
   */
  onPush?: (frame: unknown) => void;
  /**
   * Whether the connection is a trusted local client (loopback). The real WS server determines
   * this from the remote address and passes it in. In-memory connections (same process) are trusted.
   */
  remoteTrusted?: boolean;
};

export class InMemoryWsConnection {
  readonly gateway: ConnectionGateway;
  private readonly logger: StructuredLogger;
  readonly connId: string;
  connected: boolean;
  closed: boolean;
  closeCode: number | null;
  closeReason: string | null;
  readonly challengeNonce: string;
  private readonly outbox: unknown[];
  private readonly onPushCallback?: (frame: unknown) => void;
  private readonly pendingPermissions = new Map<string, (answer: ApprovalAnswer) => void>();
  /**
   * Approvals another window of the session already answered (T-234). This window's answer may still be on
   * its way; it is dropped quietly instead of being read as an unknown request. Removed when it arrives.
   */
  private readonly settledPermissions = new Set<string>();
  /**
   * Whether the connection is loopback or same-process. Server-side input to the session.init owner check.
   */
  readonly remoteTrusted: boolean;
  /**
   * Whether this connection is authenticated: true when it is loopback, or when a gateway authToken
   * is configured and the handshake presented a matching token. Starts from `remoteTrusted` — the loopback
   * verdict needs nothing from the handshake — and is settled again when the handshake arrives.
   */
  private authenticated: boolean;
  /** Project that session.init last settled. Absent if the connection has not opened any project yet. */
  private attachedProjectId: string | undefined;
  /** Session key that session.init last settled. A run's events go to every window holding its key (T-233). */
  private attachedSessionKey: StoreSessionKey | undefined;
  /** The key the CLI window sent for itself (T-422). Absent for an old CLI and for non-window clients. */
  private attachedWindowKey: string | undefined;
  /**
   * Whether the handshake's `client.mode` is `probe`: a one-shot connection that sends one request
   * and disconnects (`gateway status` queries, `project new` submissions). An attached CLI did not
   * leave, so it does not trigger idle detection.
   */
  private probe = false;

  constructor(gateway: ConnectionGateway, options?: WsConnectionOptions) {
    this.gateway = gateway;
    this.logger = gateway.logger.child({ component: "gateway-connection" });
    this.connId = randomUUID();
    this.connected = false;
    this.closed = false;
    this.closeCode = null;
    this.closeReason = null;
    this.challengeNonce = randomUUID();
    this.outbox = [];
    this.onPushCallback = options?.onPush;
    this.remoteTrusted = options?.remoteTrusted ?? true; // in-memory (same process) is trusted by default
    this.authenticated = this.remoteTrusted;
    this.push({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: this.challengeNonce, ts: Date.now() },
    });
  }

  get projectId(): string | undefined {
    return this.attachedProjectId;
  }

  /**
   * Records the session this window shows, and with it the session's project. Both are overwritten
   * together, so a `/project` switch (which calls session.init again) cannot leave them pointing apart.
   */
  attachSession(sessionKey: StoreSessionKey): void {
    this.attachedSessionKey = sessionKey;
    this.attachedProjectId = describeSessionKey(sessionKey).projectId;
  }

  get sessionKey(): StoreSessionKey | undefined {
    return this.attachedSessionKey;
  }

  /** Records the window key `session.init` carried (T-422). The connection is the window's only record. */
  attachWindow(windowKey: string): void {
    this.attachedWindowKey = windowKey;
  }

  get windowKey(): string | undefined {
    return this.attachedWindowKey;
  }

  /**
   * Whether this is an attached client (a CLI window or other client): the handshake is complete and it is
   * not a one-shot connection. A connection that drops before the handshake is not a client. The
   * connection mode is decided in the handshake, so a status query that times out while the Gateway
   * is slow falls in this group. Counting it as "the CLI left" would let the query shut the Gateway down.
   * An unauthenticated connection is not a client either: a token-less remote socket must not keep the
   * Gateway resident (T-1215).
   */
  get isClient(): boolean {
    return this.connected && !this.probe && this.authenticated;
  }

  /**
   * Whether the handshake authenticated this connection. An unauthenticated connection stays open only
   * so `system.ping` keeps working: it must not receive pushed events either, and it does not keep
   * the Gateway resident (T-1215).
   */
  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Takes the frames waiting for a same-process reader. Always empty on a connection with `onPush`. */
  drainOutbox(): unknown[] {
    const frames = this.outbox.slice();
    this.outbox.length = 0;
    return frames;
  }

  receive(frame: unknown): void {
    if (this.closed) {
      return;
    }
    const f = asRecord(frame);
    this.logger.debug("gateway.connection.receive", {
      connId: this.connId,
      method: f?.["method"],
      type: f?.["type"],
    });
    if (!this.connected) {
      this.handleHandshake(frame);
      return;
    }
    // Intercepts permission challenge responses (res frames) before normal request handling.
    const response = parsePermissionResponse(frame);
    if (response !== undefined && this.settlePermissionAnswer(response.requestId, response.answer)) {
      return; // Permission response handled; skip normal req processing
    }
    this.handleRequest(frame);
  }

  // ── Permission Challenge ────────────────────────────────────────────────

  /**
   * Pushes a permission challenge req frame to the CLI client and waits for its answer.
   * Returns `"unavailable"` if the connection is missing or closed.
   *
   * The frame stays compatible with older clients (Phase B D-B8): `command` is always set (a one-line
   * summary for path approvals). Old CLIs show only that and answer with `{allowed}`. New fields
   * (`mode`, `paths`, `scopes`) are read only by new CLIs.
   */
  pushPermissionChallenge(requestId: string, request: ApprovalRequest): Promise<ApprovalAnswer> {
    if (!this.connected || this.closed) return Promise.resolve("unavailable");
    return new Promise<ApprovalAnswer>((resolve) => {
      this.pendingPermissions.set(requestId, resolve);
      this.push({
        type: "req",
        method: PERMISSION_CHALLENGE_METHOD,
        id: requestId,
        params: buildPermissionChallengeParams(request),
      });
    });
  }

  /**
   * An answer given as its payload fields (in-process callers and tests). Returns true if the requestId is
   * registered, false otherwise. What `allowed` and `scope` mean is `permissionAnswerOf` in the contract.
   */
  handlePermissionResponse(requestId: string, allowed: boolean, scope?: unknown): boolean {
    return this.settlePermissionAnswer(requestId, permissionAnswerOf({ allowed, scope }));
  }

  /** Resolves the pending question with `answer`. A late answer to a question another window settled is dropped. */
  private settlePermissionAnswer(requestId: string, answer: ApprovalChoice | "deny"): boolean {
    if (this.settledPermissions.delete(requestId)) {
      this.logger.debug("gateway.permission.late_answer_dropped", { connId: this.connId, requestId });
      return true;
    }
    const resolve = this.pendingPermissions.get(requestId);
    if (!resolve) return false;
    this.pendingPermissions.delete(requestId);
    resolve(answer);
    return true;
  }

  /**
   * Another window answered this approval (T-234): this window's wait ends without an answer and the window
   * is told to close its dialog. Does nothing when this window is not waiting on it.
   */
  settlePermission(requestId: string, reason: PermissionSettledReason): void {
    const resolve = this.pendingPermissions.get(requestId);
    if (!resolve) return;
    this.pendingPermissions.delete(requestId);
    this.settledPermissions.add(requestId);
    resolve("unavailable");
    this.push({ type: "event", event: PERMISSION_SETTLED_EVENT, payload: { requestId, reason } });
  }

  push(frame: unknown): void {
    if (this.onPushCallback) {
      this.onPushCallback(frame);
      return;
    }
    this.outbox.push(frame);
  }

  close(code: number, reason: string): void {
    // Nobody can answer in this window any more; the gateway waits for the session's other windows.
    for (const resolve of this.pendingPermissions.values()) resolve("unavailable");
    this.pendingPermissions.clear();
    this.settledPermissions.clear();
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.gateway.removeConnection(this);
  }

  respondError(id: string, code: string, message: string, details?: unknown): void {
    this.push({
      type: "res",
      id,
      ok: false,
      error: buildError(code, message, details),
    });
  }

  private handleHandshake(frame: unknown): void {
    if (!validateRequestFrame(frame)) {
      this.close(1008, "invalid request frame");
      return;
    }
    if (frame.method !== "connect") {
      this.respondError(
        frame.id,
        ErrorCodes.INVALID_REQUEST,
        "invalid handshake: first request must be connect",
      );
      this.close(1008, "invalid handshake");
      return;
    }
    const connectCheck = parseConnectParams(frame.params);
    if (!connectCheck.ok) {
      this.respondError(
        frame.id,
        ErrorCodes.INVALID_REQUEST,
        `invalid connect params: ${connectCheck.reason}`,
      );
      this.close(1008, "invalid connect params");
      return;
    }
    const { minProtocol, maxProtocol, authToken: providedToken, client } = connectCheck.value;

    // Auth verdict: loopback is always trusted (D16). A remote connection is authenticated only when
    // the gateway authToken is configured and the presented token matches. Only the socket address
    // (remoteTrusted) and the server-held token are trusted, not the client's own claim.
    // Settled before the protocol check, so a rejection never shows Gateway activity to a connection
    // that could not see it after a successful handshake either (T-1215).
    const configuredToken = this.gateway.authToken;
    this.authenticated =
      this.remoteTrusted ||
      (configuredToken !== undefined &&
        providedToken !== undefined &&
        tokensMatch(providedToken, configuredToken));

    if (maxProtocol < this.gateway.protocolVersion || minProtocol > this.gateway.protocolVersion) {
      const activity = this.authenticated ? this.gateway.activitySnapshot() : undefined;
      this.respondError(
        frame.id,
        ErrorCodes.INVALID_REQUEST,
        PROTOCOL_MISMATCH_MESSAGE,
        buildProtocolMismatchDetails(this.gateway.protocolVersion, activity),
      );
      this.close(1002, PROTOCOL_MISMATCH_MESSAGE);
      return;
    }

    this.probe = client.mode === CLIENT_MODE_PROBE;
    this.connected = true;
    this.logger.info("gateway.handshake.connected", {
      connId: this.connId,
      protocol: this.gateway.protocolVersion,
      authenticated: this.authenticated,
      remoteTrusted: this.remoteTrusted,
    });
    this.push({
      type: "res",
      id: frame.id,
      ok: true,
      payload: buildHelloPayload({
        protocolVersion: this.gateway.protocolVersion,
        serverVersion: this.gateway.serverVersion,
        connId: this.connId,
        methods: this.gateway.methods,
      }),
    });
  }

  private handleRequest(frame: unknown): void {
    if (!validateRequestFrame(frame)) {
      const id = asRecord(frame)?.["id"];
      this.respondError(
        typeof id === "string" ? id : "invalid",
        ErrorCodes.INVALID_REQUEST,
        "invalid request frame",
      );
      return;
    }
    // Auth gate: unauthenticated connections (non-loopback with a mismatched token) are rejected
    // for everything except harmless methods. This blocks remote access from leaking into
    // state-changing or secret-exposing RPCs such as config.get/patch, chat, sessions, and
    // project (ISSUE-S1).
    if (!this.authenticated && !UNAUTHENTICATED_METHODS.has(frame.method)) {
      this.logger.warn("gateway.request.forbidden", {
        connId: this.connId,
        method: frame.method,
        requestId: frame.id,
      });
      this.respondError(
        frame.id,
        ErrorCodes.FORBIDDEN,
        "connection not authenticated: loopback or a valid gateway auth token is required",
      );
      return;
    }
    const handler = this.gateway.methodHandlers.get(frame.method);
    if (!handler) {
      this.respondError(frame.id, ErrorCodes.INVALID_REQUEST, `unknown method: ${frame.method}`);
      return;
    }
    const context: MethodContext = {
      connection: this,
      gateway: this.gateway,
      requestId: frame.id,
      remoteTrusted: this.remoteTrusted,
    };
    Promise.resolve()
      .then(() => handler(frame.params, context))
      .then((payload) => {
        if (payload === MANUAL_RESPONSE) {
          return;
        }
        this.logger.info("gateway.request.responded", {
          connId: this.connId,
          method: frame.method,
          requestId: frame.id,
        });
        this.push({ type: "res", id: frame.id, ok: true, payload });
      })
      .catch((error) => {
        this.logger.error("gateway.request.failed", {
          connId: this.connId,
          method: frame.method,
          requestId: frame.id,
          message: errorMessage(error),
        });
        const gatewayError = gatewayErrorOf(error);
        if (gatewayError) {
          this.push({ type: "res", id: frame.id, ok: false, error: gatewayError });
          return;
        }
        this.respondError(
          frame.id,
          ErrorCodes.UNAVAILABLE,
          errorMessage(error),
        );
      });
  }
}
