import { WebSocketServer, WebSocket } from "ws";
import http from "node:http";
import type { IncomingMessage } from "node:http";
import type { InMemoryWsGateway } from "./in-memory-ws-gateway.js";
import { isAllowedOrigin } from "./browser-origin.js";
import { isLoopbackHost } from "../../core/security/loopback.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Time to wait for clients to answer the close frame on shutdown; the socket is dropped after that. */
const CLOSE_GRACE_MS = 500;
/**
 * The default binding is loopback only. The legitimate personal-agent client (the CLI) is local, and a
 * connection that carries an `Origin` header (a browser page) is always refused (`browser-origin.ts`).
 * Remote exposure requires explicitly setting the host and an authToken.
 */
const DEFAULT_BIND_HOST = "127.0.0.1";

export type WsServerAdapterOptions = {
  gateway: InMemoryWsGateway;
  port?: number;
  /** Bind address. Defaults to 127.0.0.1 (loopback only); set "0.0.0.0" explicitly to expose remotely. */
  host?: string;
  handshakeTimeoutMs?: number;
  /** Where errors after binding go. Without it they are dropped, as before (tests). */
  logger?: StructuredLogger;
};

/**
 * WsServerAdapter
 *
 * Bridges a real `ws` WebSocket server to `InMemoryWsGateway`.
 *
 * - On each new connection, opens a logical `InMemoryWsConnection` (which
 *   immediately sends the `connect.challenge` event).
 * - Frames received from the wire are parsed as JSON and forwarded to
 *   `connection.receive()`.
 * - Frames from `connection.push()` (including broadcast events) go straight to
 *   the real WebSocket via the `onPush` callback — nothing is queued or polled.
 * - Connections that do not complete the handshake within `handshakeTimeoutMs`
 *   are closed with 1008 Policy Violation.
 */
export class WsServerAdapter {
  private readonly gateway: InMemoryWsGateway;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly handshakeTimeoutMs: number;
  /** Result of listen; failures are stored as values, so no unhandledRejection fires if nobody awaits. */
  private readonly listening: Promise<Error | undefined>;
  private listenFailed = false;
  /** Set once the port is bound. Errors before that are bind failures, which `listening` already reports. */
  private bound = false;

  constructor(options: WsServerAdapterOptions) {
    this.gateway = options.gateway;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

    // We **own** the HTTP server and attach ws to it, so a bind failure and shutdown stay ours to handle
    // (see `listening` and `close`). ws intercepts only `Upgrade` requests; the gateway serves no HTTP
    // content, so every other request gets 404.
    this.httpServer = http.createServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    });
    this.wss = new WebSocketServer({ server: this.httpServer });

    // An explicit host binding completes asynchronously, so await this Promise before reading the port.
    // If the port cannot be bound, `error` fires (e.g. EADDRINUSE). Without a listener, it goes to
    // uncaughtException, leaving a portless process. The result is stored and `whenListening()` reports it.
    this.listening = new Promise<Error | undefined>((resolve) => {
      const onError = (error: Error): void => {
        this.listenFailed = true;
        resolve(error);
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", () => {
        this.httpServer.off("error", onError);
        this.bound = true;
        resolve(undefined);
      });
    });
    // ws re-emits the attached http server's `error` as its own event; with no listener, it throws here.
    // A bind failure is already captured by the Promise above, so only errors after binding are logged —
    // they used to be dropped without a trace.
    const logger = options.logger;
    this.wss.on("error", (error: Error) => {
      if (this.bound) logger?.warn("gateway.ws.server_error", { error: error.message });
    });
    this.httpServer.listen({ port: options.port, host: options.host ?? DEFAULT_BIND_HOST });
    this.wss.on("connection", (ws, req) => this.handleConnection(ws, req));
  }

  /** Waits until binding finishes; call before reading the port. Rejects with the bind error on failure. */
  async whenListening(): Promise<void> {
    const error = await this.listening;
    if (error !== undefined) throw error;
  }

  get port(): number {
    const addr = this.httpServer.address();
    if (typeof addr === "object" && addr !== null) return addr.port;
    throw new Error("Server not bound to a port");
  }

  close(): Promise<void> {
    // A server that failed to bind has nothing open; `httpServer.close()` fails with "not running".
    if (this.listenFailed) {
      this.wss.close();
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      // `ws` 8's `wss.close()` **does not close open connections** and defers its callback until they drop.
      // With a CLI attached, SIGTERM stalled here. Cron stopped and the pid file was removed, but the
      // gateway kept serving requests (half-stopped, 2026-09-28 F-9). Each connection gets 1001
      // (going away) so clients reconnect; silent ones are dropped after a grace period.
      for (const client of this.wss.clients) client.close(1001, "gateway shutting down");
      const straggler = setTimeout(() => {
        for (const client of this.wss.clients) client.terminate();
      }, CLOSE_GRACE_MS);
      straggler.unref();
      // Close ws first to clean up open sockets, then close the http server; in reverse order,
      // a leftover WebSocket keeps the http server's close callback from ever firing.
      this.wss.close((wsErr) => {
        clearTimeout(straggler);
        // Keep-alive HTTP connections (a stray browser or probe) block close for the same reason.
        this.httpServer.closeAllConnections();
        this.httpServer.close((httpErr) => {
          const err = wsErr ?? httpErr;
          if (err) reject(err);
          else resolve();
        });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    // Keeps browser pages out of the loopback trust boundary; see `browser-origin.ts` for why.
    // **Must reject before the connection opens**: opening and then closing would briefly register it
    // in the gateway registry, during which frames could be received.
    if (!isAllowedOrigin(req.headers.origin)) {
      ws.close(1008, "origin not allowed");
      return;
    }

    // Server-side owner check input (D16): the socket address, not the client's claim.
    const remoteTrusted = isLoopbackHost(req.socket.remoteAddress);
    const conn = this.gateway.openConnection({
      remoteTrusted,
      onPush: (frame) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(frame));
        }
      },
    });

    // Enforce handshake timeout
    const handshakeTimer = setTimeout(() => {
      if (!conn.connected && !conn.isClosed()) {
        conn.close(1008, "handshake timeout");
        ws.close(1008, "handshake timeout");
      }
    }, this.handshakeTimeoutMs);

    ws.on("message", (data) => {
      let frame: unknown;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        ws.close(1008, "invalid JSON");
        return;
      }
      conn.receive(frame);

      if (conn.connected) {
        clearTimeout(handshakeTimer);
      }
      if (conn.isClosed() && ws.readyState === WebSocket.OPEN) {
        ws.close(conn.closeCode ?? 1000, conn.closeReason ?? "");
      }
    });

    ws.on("close", () => {
      clearTimeout(handshakeTimer);
      if (!conn.isClosed()) {
        this.gateway.removeConnection(conn);
      }
    });

    ws.on("error", () => {
      clearTimeout(handshakeTimer);
      if (!conn.isClosed()) {
        this.gateway.removeConnection(conn);
      }
    });
  }
}
