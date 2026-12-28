import type { AttemptInput } from "../../../contracts/execution.js";
import type { CredentialScanner } from "../../../contracts/security/monitor.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { CREDENTIAL_CARRY_LENGTH, credentialScanCarry } from "../../../core/security/credential-patterns.js";
import { computeTtftMs, type TtftGranularity, type TtftSample } from "../../../core/observability/ttft.js";

/**
 * TTFT sink. Accepts **only the method it writes**, not the whole `UsageAggregator`.
 * This wrapper does no token aggregation, so it has no reason to require that surface,
 * and a narrow port keeps test doubles honest.
 */
export type TtftSink = { recordTtft(sample: TtftSample): void };

/**
 * What an executor decides for its own attempts; everything else in the TTFT context comes from the attempt.
 * The injected collaborators are required keys (values may be `undefined`) for the same reason as
 * `TtftContext.usageAggregator`: a missing one must not compile.
 */
export type AttemptChunkDeps = {
  provider: string;
  granularity: TtftGranularity;
  model: string;
  credentialMonitor: CredentialScanner | undefined;
  logger: StructuredLogger | undefined;
  usageAggregator: TtftSink | undefined;
};

/**
 * The delta callback every executor builds at the start of an attempt. The TTFT context used to be assembled
 * by hand in each of the four executors, and one copy lost a field; it is assembled here once instead.
 * Call it when the attempt starts: the call time is the TTFT baseline.
 */
export function buildAttemptOnChunk(
  input: Pick<AttemptInput, "onChunk" | "sessionKey" | "runId">,
  deps: AttemptChunkDeps,
): ((text: string) => void) | undefined {
  return buildOnChunkWrapper(deps.credentialMonitor, input.onChunk, {
    provider: deps.provider,
    granularity: deps.granularity,
    model: deps.model,
    sessionKey: input.sessionKey,
    runId: input.runId,
    startedAt: Date.now(),
    logger: deps.logger,
    usageAggregator: deps.usageAggregator,
  });
}

/**
 * Everything needed for TTFT instrumentation. When this value is given, the arrival time of
 * the first delta is recorded once.
 *
 * **Why this file is the instrumentation point**: all five provider executors go through
 * `buildOnChunkWrapper`. `_common/run-loop.ts` is used only by anthropic, openai, openai-responses, and gemini
 * (claudecode excluded), so instrumenting there would silently drop claudecode. That is the
 * worst observability failure: metrics exist, but only for some providers.
 */
export type TtftContext = {
  provider: string;
  model: string;
  /**
   * What one delta is in this executor's stream: a token, or a whole message block. Required, so a new
   * executor has to state it — a block-granular figure recorded as `token` would silently mix with true TTFT.
   */
  granularity: TtftGranularity;
  sessionKey?: string | undefined;
  runId?: string | undefined;
  /** Attempt start time (ms). */
  startedAt: number;
  logger?: StructuredLogger | undefined;
  /**
   * TTFT sink. A required key whose value may be `undefined`: an executor without an aggregator says so
   * explicitly, so forgetting to pass one is a compile error instead of TTFT silently missing from `usage.get`
   * (claudecode once dropped it this way).
   */
  usageAggregator: TtftSink | undefined;
  /** Clock injection for tests. Defaults to `Date.now`. */
  now?: (() => number) | undefined;
};

/**
 * Delta callback wrapper: credential scan plus optional TTFT instrumentation.
 *
 * Instrumentation runs **once, on the first delta**; afterwards only one boolean check runs.
 * A response produces hundreds to thousands of deltas, so heavy work here would hurt streaming.
 *
 * The scan and delivery order is unchanged: instrumentation never intervenes before or after
 * them and only reads the clock at entry.
 *
 * The scan sees credentials split across chunks (T-2285): API deltas are a few characters, so a key never arrives in
 * one. Delivery is not held back for it: the chunks before the one that completes the key are already out.
 */
export function buildOnChunkWrapper(
  credentialMonitor: CredentialScanner | undefined,
  onChunk: ((text: string) => void) | undefined,
  ttft?: TtftContext | undefined,
): ((text: string) => void) | undefined {
  const scan = credentialMonitor && scanAcrossChunks(credentialMonitor);

  if (ttft) {
    const now = ttft.now ?? Date.now;
    let recorded = false;
    return (text: string) => {
      if (!recorded) {
        recorded = true;
        recordTtft(ttft, now());
      }
      scan?.(text);
      onChunk?.(text);
    };
  }

  // Without an instrumentation context, behavior is unchanged: no wrapper is built without a consumer.
  if (onChunk) {
    return (text: string) => {
      scan?.(text);
      onChunk(text);
    };
  }
  return scan;
}

/**
 * A scan that remembers the end of the text before each chunk. The memory lives in this closure, so it belongs to one
 * attempt; the scanner itself is shared by every session.
 *
 * The chunk is also scanned on its own: joined with the carry, a key opening a block would be hidden by the letter that
 * ended the block before. That scan covers the whole chunk, so the joined one needs only the chunk's start.
 */
function scanAcrossChunks(credentialMonitor: CredentialScanner): (text: string) => void {
  let carry = "";
  return (text: string) => {
    credentialMonitor.scan(text);
    if (carry !== "") credentialMonitor.scan(carry + text.slice(0, CREDENTIAL_CARRY_LENGTH));
    carry = credentialScanCarry(carry + text);
  };
}

function recordTtft(ttft: TtftContext, firstChunkAt: number): void {
  const ttftMs = computeTtftMs(ttft.startedAt, firstChunkAt);
  // Untrustworthy measurements (clock going backward, abnormal times) are not recorded. Never filled with 0.
  if (ttftMs === undefined) return;

  const { granularity } = ttft;
  ttft.logger?.info("provider.ttft", {
    provider: ttft.provider,
    model: ttft.model,
    ttftMs,
    // ★ Granularity is recorded with the value. A block-granular executor counts message blocks, not tokens,
    //   so without this field the metric would silently mislead when placed beside other providers.
    granularity,
    ...(ttft.sessionKey ? { sessionKey: ttft.sessionKey } : {}),
    ...(ttft.runId ? { runId: ttft.runId } : {}),
  });
  ttft.usageAggregator?.recordTtft({
    provider: ttft.provider,
    model: ttft.model,
    ttftMs,
    granularity,
  });
}
