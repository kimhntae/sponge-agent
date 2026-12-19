/**
 * app/bootstrap/probe-sessions.ts
 *
 * The ledger of pre-check (probe) runs in progress, per session key. A probe run only checks the tool **list**
 * and never executes; the ledger lets the MCP path (`getSessionToolContext`), which never sees the run's own
 * attempt input, follow the same rule.
 */
import type { AttemptInput } from "../../contracts/execution.js";
import type { RequestPathApproval } from "../../contracts/security/approval.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";

type DenialSink = NonNullable<AttemptInput["onToolDenied"]>;

export type ProbeSessions = {
  /** Whether a probe run of this key is in progress. */
  isProbing(key: StoreSessionKey): boolean;
  /** A probe run has no approval function: the check must never open an approval window (decision 3-A). */
  approvalUnlessProbe(key: StoreSessionKey, approval: RequestPathApproval | undefined): RequestPathApproval | undefined;
  /**
   * A callback that forwards one refusal to the callbacks of every probe run in progress on the key. On the
   * claudecode path the refusal is decided inside the MCP server, whose attempt input `getSessionToolContext`
   * builds — the probe run's own `onToolDenied` never reaches it. Overlapping probes of one key over-report,
   * which only adds a warning.
   */
  denialForwarder(key: StoreSessionKey): DenialSink;
  /**
   * Runs `body` as a probe run of `key`. The mark is always cleared in `finally`: if it lingered after an
   * exception or cancel, the **real run** for that key could not execute tools.
   *
   * It is a counter, not a flag: even when probes for the same project overlap, one ending must not drop the
   * other's protection. (Without the mark, claudecode's MCP calls would execute every tool the policy allowed —
   * 2026-09-29 F-7: a skill's command ran a shell.)
   */
  run<T>(key: StoreSessionKey, sink: AttemptInput["onToolDenied"], body: () => Promise<T>): Promise<T>;
};

export function createProbeSessions(): ProbeSessions {
  /** Session key → number of overlapping probe runs in progress. */
  const counts = new Map<StoreSessionKey, number>();
  /** Session key → the refusal callbacks of the probe runs in progress (same lifetime as `counts`). */
  const sinks = new Map<StoreSessionKey, Set<DenialSink>>();
  return {
    isProbing: (key) => counts.has(key),
    approvalUnlessProbe: (key, approval) => (counts.has(key) ? undefined : approval),
    denialForwarder: (key) => (call, denial) => {
      for (const forward of sinks.get(key) ?? []) forward(call, denial);
    },
    async run(key, sink, body) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (sink) sinks.set(key, (sinks.get(key) ?? new Set()).add(sink));
      try {
        return await body();
      } finally {
        const remaining = (counts.get(key) ?? 1) - 1;
        if (remaining > 0) counts.set(key, remaining);
        else counts.delete(key);
        const held = sinks.get(key);
        if (sink && held) {
          held.delete(sink);
          if (held.size === 0) sinks.delete(key);
        }
      }
    },
  };
}
