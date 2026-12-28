/**
 * adapters/providers/claudecode/session-ends.ts
 *
 * Carries "this sponge session ended" and "the Gateway is stopping" to the claudecode executors, so each can remove
 * the CLI sessions it started for that session (T-1878).
 *
 * **Why a hub.** The executors are built inside the provider factories (`registrations.ts`), and only their
 * `execute` function leaves there, so the assembly holds no executor object to call. The assembly makes one hub per
 * Gateway (`entrypoints/gateway/assembly/mcp-router.ts`) and hands it to the factories; each claudecode executor
 * registers itself when built. The assembly then calls only the methods below: the session-end list
 * (`app/agent/session-end.ts`, step `provider-sessions`) and the shutdown resource `claudecode-sessions`
 * (`endAll`, and `endAllNow` when that resource passes its bound).
 *
 * **Why the Gateway stopping counts as an end** (2026-12-04 user decision). Which CLI sessions belong to which sponge
 * session is kept in memory only, and so is what lets a later turn continue one. Once the Gateway is gone neither
 * can be used again, and the Gateway also stops by itself when idle, so a record left at a stop would stay for good.
 * A crash or a kill still leaves the records: that is a known limit, not handled here.
 *
 * Never rejects: a session end and a shutdown have already happened, and one executor's failure must not stop the
 * others. Each executor logs its own outcome; a rejection that still reaches here is logged once.
 */
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorMessage } from "../../../contracts/errors.js";

/** What a claudecode executor answers. */
export interface CliSessionOwner {
  /** Removes the CLI sessions this executor started for the key, and forgets them. */
  endSession(sessionKey: StoreSessionKey): Promise<void>;
  /**
   * Removes every CLI session this executor still tracks or is still removing (the Gateway is stopping). A CLI that does
   * not exit by itself is killed first: running on, it could write its record again (T-2278).
   */
  endAll(): Promise<void>;
  /**
   * Removes, before it returns, what a running `endAll` has not removed yet, killing the CLIs still running first: the
   * shutdown's bound has passed and the process exits right after (T-2276, T-2278). Nothing is left to do once `endAll` is through.
   */
  endAllNow(): void;
}

export class ClaudeCodeSessionEnds {
  private readonly owners: CliSessionOwner[] = [];
  private readonly logger: StructuredLogger | undefined;

  constructor(options: { logger?: StructuredLogger } = {}) {
    this.logger = options.logger;
  }

  register(owner: CliSessionOwner): void {
    this.owners.push(owner);
  }

  async endSession(sessionKey: StoreSessionKey): Promise<void> {
    await this.each("session-end", (owner) => owner.endSession(sessionKey));
  }

  async endAll(): Promise<void> {
    await this.each("shutdown", (owner) => owner.endAll());
  }

  endAllNow(): void {
    for (const owner of this.owners) {
      try {
        owner.endAllNow();
      } catch (error) {
        this.logEndFailed("shutdown", error);
      }
    }
  }

  private async each(reason: string, call: (owner: CliSessionOwner) => Promise<void>): Promise<void> {
    await Promise.all(
      this.owners.map(async (owner) => {
        try {
          await call(owner);
        } catch (error) {
          this.logEndFailed(reason, error);
        }
      }),
    );
  }

  private logEndFailed(reason: string, error: unknown): void {
    this.logger?.warn("claudecode.session.end_failed", { reason, error: errorMessage(error).slice(0, 300) });
  }
}
