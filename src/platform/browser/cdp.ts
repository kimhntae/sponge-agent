/**
 * platform/browser/cdp.ts
 *
 * A Chrome DevTools Protocol connection over the browser's WebSocket (T-046 D1): numbered commands with a
 * deadline each, and the events Chrome pushes. Flat sessions — a page's commands carry its `sessionId`.
 *
 * The socket is a port (`CdpSocket`) so the command bookkeeping is tested without Chrome; `connectCdp` binds it
 * to `ws`. Every command has a deadline: an input call that never answers (a minimized window ignores wheel
 * events, measured) must fail the tool call, not hold the project's queue forever.
 *
 * The deadline counts awake time (`AwakeTimer`, T-1515): on macOS a plain `setTimeout` keeps running while the
 * machine sleeps, so a command sent just before a sleep would fail the instant it wakes. The gateway hands its
 * wake signal through `timer`; without one the deadline is wall time (`realTimeTimer`).
 */
import { WebSocket } from "ws";
import { isRecord } from "../../contracts/parse.js";
import { realTimeTimer, type AwakeTimer } from "../clock/wake-signal.js";

export type CdpEvent = { readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string };

export type CdpFailure = "timeout" | "protocol" | "closed";

/** A CDP command that did not succeed. `kind` says why; the message names the method, never the params. */
export class CdpError extends Error {
  constructor(
    readonly kind: CdpFailure,
    readonly method: string,
    detail: string,
  ) {
    super(`${method}: ${detail}`);
    this.name = "CdpError";
  }
}

/**
 * A step that got an answer it cannot use — the same failure as a protocol error, so the fleet reports it as a
 * failed step (`cdp`) and the window stays. Callers outside this layer use this instead of the class.
 */
export function unexpectedAnswer(method: string, detail: string): CdpError {
  return new CdpError("protocol", method, detail);
}

export type CdpSendOptions = { readonly sessionId?: string; readonly timeoutMs?: number };

export interface CdpConnection {
  /** The command's result object, unchecked — callers read it through a parser in `contracts/browser/cdp-results.ts`. */
  send(method: string, params?: Record<string, unknown>, options?: CdpSendOptions): Promise<Record<string, unknown>>;
  /** Listens to every event; returns the function that stops listening. */
  on(listener: (event: CdpEvent) => void): () => void;
  close(): void;
  /** Settles once the socket is closed, from either side. */
  readonly closed: Promise<void>;
  isClosed(): boolean;
}

/** The socket under a connection: text frames in and out, and a close from either side. */
export interface CdpSocket {
  send(text: string): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

export const DEFAULT_CDP_TIMEOUT_MS = 15_000;

type Pending = { resolve: (value: Record<string, unknown>) => void; reject: (error: CdpError) => void; cancel: () => void; method: string };

export type CdpConnectionOptions = { readonly timeoutMs?: number; readonly timer?: AwakeTimer };

export function createCdpConnection(socket: CdpSocket, defaults: CdpConnectionOptions = {}): CdpConnection {
  const timer = defaults.timer ?? realTimeTimer;
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, Pending>();
  const listeners = new Set<(event: CdpEvent) => void>();
  let markClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  const finish = (): void => {
    if (closed) return;
    closed = true;
    for (const [id, entry] of pending) {
      entry.cancel();
      entry.reject(new CdpError("closed", entry.method, "connection closed"));
      pending.delete(id);
    }
    markClosed();
  };

  socket.onMessage((text) => {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      // Chrome sends JSON only; a frame that is not is dropped rather than crashing the gateway.
      return;
    }
    if (!isRecord(message)) return;
    const id = message["id"];
    if (typeof id === "number") {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      entry.cancel();
      const error = message["error"];
      if (isRecord(error)) {
        entry.reject(new CdpError("protocol", entry.method, typeof error["message"] === "string" ? error["message"] : "error"));
      } else {
        entry.resolve(isRecord(message["result"]) ? message["result"] : {});
      }
      return;
    }
    const method = message["method"];
    if (typeof method !== "string") return;
    const sessionId = message["sessionId"];
    const event: CdpEvent = {
      method,
      params: isRecord(message["params"]) ? message["params"] : {},
      ...(typeof sessionId === "string" ? { sessionId } : {}),
    };
    for (const listener of listeners) listener(event);
  });
  socket.onClose(finish);

  return {
    send(method: string, params: Record<string, unknown> = {}, options: CdpSendOptions = {}): Promise<Record<string, unknown>> {
      if (closed) return Promise.reject(new CdpError("closed", method, "connection closed"));
      const id = ++nextId;
      const timeoutMs = options.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const cancel = timer.awakeTimeout(timeoutMs, () => {
          pending.delete(id);
          reject(new CdpError("timeout", method, `no answer in ${String(timeoutMs)}ms`));
        });
        pending.set(id, { resolve, reject, cancel, method });
        socket.send(JSON.stringify({ id, method, params, ...(options.sessionId ? { sessionId: options.sessionId } : {}) }));
      });
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      socket.close();
      finish();
    },
    closed: closedPromise,
    isClosed: () => closed,
  };
}

/** Opens the browser-level WebSocket Chrome printed in `/json/version`. */
export function connectCdp(url: string, options: CdpConnectionOptions = {}): Promise<CdpConnection> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    const onError = (error: Error): void => reject(error);
    ws.once("error", onError);
    ws.once("open", () => {
      ws.off("error", onError);
      // After open, an error is followed by close; the connection reports it as closed.
      ws.on("error", () => undefined);
      resolve(
        createCdpConnection(
          {
            send: (text) => ws.send(text),
            onMessage: (listener) => ws.on("message", (data) => listener(String(data))),
            onClose: (listener) => ws.on("close", listener),
            close: () => ws.close(),
          },
          options,
        ),
      );
    });
  });
}
