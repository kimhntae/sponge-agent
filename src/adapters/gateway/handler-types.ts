/**
 * adapters/gateway/handler-types.ts
 *
 * Shared types for gateway RPC method handlers.
 *
 * This module does not import method-handlers.ts (the assembly point), and connection and gateway are
 * exposed only as structural interfaces, which breaks the cycle. Handlers also import other modules.
 */
import type { GatewayActivity } from "../../contracts/gateway/protocol-mismatch.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";
import type { TranscriptLine } from "../../contracts/gateway/transcript-line.js";

/** Sentinel: tells the caller that the handler has already pushed the response frame itself. */
export const MANUAL_RESPONSE = Symbol("sponge.manual_response");

/** Gateway surface handlers may touch (run → connection routing). */
export interface HandlerGateway {
  registerRun(runId: string, connId: string): void;
  /**
   * Sends an event to the windows of a session except `exceptConnId` (T-234). Optional so handler tests can
   * pass a bare gateway; the real gateway always has it.
   */
  pushToSession?(sessionKey: string, event: string, payload: unknown, exceptConnId?: string): number;
  /** The recent turns and connection-submitted run in progress a new window of the session starts from (T-234). */
  sessionCatchUp?(sessionKey: string): SessionCatchUp;
}

/**
 * What `sessionCatchUp` answers, spread into the `session.init` response as is — so its field names are the wire's
 * (`SessionInitResult`). `recentNewerLines` is present only when the conversation has lines a newer build wrote (T-1752).
 */
export type SessionCatchUp = {
  recent: TranscriptLine[];
  recentNewerLines?: number;
  activeRunId?: string;
  activeRunChannel?: string;
};

/**
 * Gateway surface a connection needs (handshake·dispatch·lifecycle).
 * Implemented structurally by InMemoryWsGateway. This keeps ws-connection from importing the gateway
 * implementation, which blocks a circular dependency.
 */
export interface ConnectionGateway extends HandlerGateway {
  readonly protocolVersion: number;
  /** `hello-ok`'s `server.version`: the build identity, or the package version when it is unknown (T-1734). */
  readonly serverVersion: string;
  readonly logger: StructuredLogger;
  readonly methods: string[];
  readonly methodHandlers: Map<string, MethodHandler>;
  /**
   * The configured gateway auth token. If set, a non-loopback connection must present an authToken
   * matching this value in the handshake to authenticate. If unset, non-loopback connections are rejected
   * for every method except system.ping.
   */
  readonly authToken?: string;
  removeConnection(connection: HandlerConnection): void;
  /**
   * What would be interrupted if this Gateway were replaced, sent with a protocol-mismatch rejection so a
   * CLI of another build can decide whether restarting it is safe. Undefined when it cannot be known.
   */
  activitySnapshot(): GatewayActivity | undefined;
}

/** Connection surface handlers may touch (frame push + routing identity). */
export interface HandlerConnection {
  readonly connId: string;
  readonly gateway: HandlerGateway;
  push(frame: unknown): void;
  /**
   * Records the session key `session.init` confirmed, together with its project (overwrites both). A run
   * submitted from any window reaches every window holding the same key (T-233). The recorded project is
   * the basis for routing out-of-band notices (cron results, security warnings) per project; switching
   * projects overwrites it.
   */
  attachSession(sessionKey: StoreSessionKey): void;
  /**
   * Records the key the `sponge chat` window sent for itself (T-422), so a `project.*` request with that key
   * is answered for the project this connection has open.
   */
  attachWindow(windowKey: string): void;
}

export type MethodContext = {
  connection?: HandlerConnection;
  gateway?: HandlerGateway;
  requestId?: string;
  /** Server-side trust decision for the connection (loopback or same process), not a client claim. */
  remoteTrusted?: boolean;
};

export type MethodHandler = (params: unknown, context?: MethodContext) => Promise<unknown>;
