/**
 * adapters/mcp/server/session-tokens.ts
 *
 * MCP request ↔ sponge session mapping.
 *
 * `claude -p` spawns per run, so the executor writes an mcp-config each run. The token goes in it, so
 * **the token is the session credential**: the server resolves the session from it, so no extra plumbing
 * is needed.
 *
 * A token lives for one run and is revoked at its end, so a leak has a narrow window.
 * Resolution failures are **fail-closed**: no tool is executed.
 */
import { randomUUID } from "node:crypto";

export interface SessionTokenRegistry {
  /** Issued at run start. The returned token is carried in the mcp-config that is passed along. */
  issue(sessionKey: string): string;
  /** Token → sessionKey. Unissued or revoked tokens return undefined (the caller rejects them). */
  resolve(token: string): string | undefined;
  /** Revoked at run end. */
  revoke(token: string): void;
  /**
   * Counts one tool call against this token and returns the count so far. A token lives for one run, so this
   * is the run's tool-call count — the claudecode path's turn limit, kept by sponge rather than a CLI flag.
   * An unissued or revoked token counts nothing and returns 0.
   */
  recordToolCall(token: string): number;
}

export class InMemorySessionTokenRegistry implements SessionTokenRegistry {
  private readonly tokens = new Map<string, { sessionKey: string; toolCalls: number }>();

  issue(sessionKey: string): string {
    const token = randomUUID();
    this.tokens.set(token, { sessionKey, toolCalls: 0 });
    return token;
  }

  resolve(token: string): string | undefined {
    return this.tokens.get(token)?.sessionKey;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  recordToolCall(token: string): number {
    const entry = this.tokens.get(token);
    if (!entry) return 0;
    entry.toolCalls += 1;
    return entry.toolCalls;
  }
}
