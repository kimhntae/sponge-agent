/**
 * RpcChannel — request correlation for the CLI's gateway connection: each request waits for its answer by id,
 * and every wait ends exactly once — by its answer, its timeout, the connection dropping, or not being sent at
 * all. Whichever comes first removes the entry, so anything arriving later finds nothing.
 *
 * A request the user is waiting on is the default (`userWaiting` omitted): when its caller gives no handler for a
 * missing answer, the channel hands every unanswered end to `report`, so a new request is never silent by
 * omission (T-1242). A background request (`userWaiting: false`) reports the same way and the client decides to
 * mention only the unsent case. A caller with its own `onUnanswered` (a run's first answer, compaction, reset,
 * `ask`) handles every end itself and `report` is not called.
 *
 * Knows nothing of sockets, wording or the screen: frames go out through `send`, and timers, the reason text and
 * the default report are injected, so the waits are tested without a socket or fake global timers.
 */
import { randomUUID } from "node:crypto";

/** Why a request's answer will not come: never sent (no connection), timed out, or the connection dropped. */
export type Unanswered = "not-sent" | "timed-out" | "connection-lost";

/**
 * Starts the timer a wait uses and returns the function that cancels it. The default reads the global timers at
 * call time and unrefs each one.
 */
export type RpcTimer = (fire: () => void, ms: number) => () => void;

const systemTimer: RpcTimer = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  // A pending wait never keeps the process alive on exit.
  timer.unref?.();
  return () => clearTimeout(timer);
};

export type RpcHandlers = {
  /** The answer, or `{ error }` when the gateway answered with an RPC error frame. */
  onAnswer(payload: unknown): void;
  /** Why no answer will come. Omitted: the channel's `report` gets it instead. */
  onUnanswered?(why: Unanswered): void;
};

export type RpcRequestOptions = {
  /** The frame id; a random UUID by default. */
  id?: string;
  /** How long the answer is awaited; the channel's default when omitted. */
  timeoutMs?: number;
  /** Whether the user waits on the outcome (default `true`). Passed to `report` for a request without `onUnanswered`. */
  userWaiting?: boolean;
};

export type RpcChannelOptions = {
  /** Writes one frame; `false` when it could not be sent. */
  send(frame: Record<string, unknown>): boolean;
  /** The default wait for an answer. */
  timeoutMs: number;
  /** The reason text an awaited (`ask`) request rejects with. */
  describe(why: Unanswered): string;
  /** The default handling of a missing answer for a request without its own `onUnanswered`. */
  report(method: string, why: Unanswered, userWaiting: boolean): void;
  timer?: RpcTimer;
};

type PendingRequest = {
  readonly method: string;
  readonly userWaiting: boolean;
  readonly handlers: RpcHandlers;
  readonly cancel: () => void;
};

export class RpcChannel {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly startTimer: RpcTimer;

  constructor(private readonly options: RpcChannelOptions) {
    this.startTimer = options.timer ?? systemTimer;
  }

  /** Whether request `id` is still waiting for its answer. */
  has(id: string): boolean {
    return this.pending.has(id);
  }

  /** How many requests are waiting. */
  get size(): number {
    return this.pending.size;
  }

  /**
   * Sends one request and waits for its answer — the only way a request is sent. Returns whether the frame was
   * written; when it was not, the wait has already ended as `not-sent`.
   */
  request(
    method: string,
    params: Record<string, unknown>,
    handlers: RpcHandlers,
    options: RpcRequestOptions = {},
  ): boolean {
    const id = options.id ?? randomUUID();
    const cancel = this.startTimer(() => this.end(id, "timed-out"), options.timeoutMs ?? this.options.timeoutMs);
    this.pending.set(id, { method, userWaiting: options.userWaiting !== false, handlers, cancel });
    const sent = this.options.send({ type: "req", id, method, params });
    if (!sent) this.end(id, "not-sent");
    return sent;
  }

  /**
   * `request()` for a caller that awaits the outcome: the promise always settles — `decide` settles it from the
   * answer, and a missing answer rejects with `describe(why)`. `timeoutMs` as in `request()`.
   */
  ask<T>(
    method: string,
    params: Record<string, unknown>,
    decide: (payload: unknown, resolve: (value: T) => void, reject: (error: Error) => void) => void,
    options: Pick<RpcRequestOptions, "timeoutMs"> = {},
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.request(method, params, {
        onAnswer: (payload) => decide(payload, resolve, reject),
        onUnanswered: (why) => reject(new Error(this.options.describe(why))),
      }, options);
    });
  }

  /**
   * Routes a response frame to its waiting request. Returns `false` when no request waits on `id` (already
   * ended, or never this channel's). An error response (`ok: false`) passes `{ error }` instead of the payload,
   * so the requester can tell it apart.
   */
  answer(id: string, ok: unknown, payload: unknown, error?: unknown): boolean {
    const entry = this.take(id);
    if (!entry) return false;
    entry.handlers.onAnswer(ok === false ? { error } : payload);
    return true;
  }

  /** Ends every wait: no answer to a request sent on a closed connection can arrive. */
  endAll(why: Unanswered): void {
    for (const id of [...this.pending.keys()]) this.end(id, why);
  }

  /**
   * Stops every wait without reporting anything — the user is leaving, a failure line would land on a closing
   * screen, and the process ends with the waits.
   */
  dispose(): void {
    for (const entry of this.pending.values()) entry.cancel();
    this.pending.clear();
  }

  /** Ends a wait whose answer will not arrive. */
  private end(id: string, why: Unanswered): void {
    const entry = this.take(id);
    if (!entry) return;
    if (entry.handlers.onUnanswered) entry.handlers.onUnanswered(why);
    else this.options.report(entry.method, why, entry.userWaiting);
  }

  /** Removes a waiting entry and its timer first, so a late answer or a second end finds nothing. */
  private take(id: string): PendingRequest | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    entry.cancel();
    this.pending.delete(id);
    return entry;
  }
}
