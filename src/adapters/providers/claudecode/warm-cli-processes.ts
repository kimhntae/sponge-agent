/**
 * adapters/providers/claudecode/warm-cli-processes.ts
 *
 * The `claude` processes kept alive between the turns of a conversation (T-1918), one per store key at most, and the
 * rules for letting them go.
 *
 * **Why keep a process.** Measured 2026-12-07 (T-1917, claude 2.1.337): spawning the CLI and reaching `init` took
 * 1–2 s a turn (5–7 s under load) on top of connecting the sponge tools; a kept process fed one user line per turn
 * (`--input-format stream-json`) took about half the time over eight turns, with the same cache reads as resuming.
 *
 * **When a process is let go.** After an hour without a turn (the prompt cache's lifetime), or when its owner says so:
 * a turn that did not end cleanly, a turn whose plan or launch arguments no longer match, a session end, the Gateway
 * stopping, or the process writing or ending while no turn listens. sponge's transcript is the record; the CLI's copy
 * is only kept while nothing can have made it differ. The next turn then resumes the CLI session in a new process.
 *
 * **Taken, not borrowed.** A run takes the entry out of the list while it uses the process and puts it back when the
 * turn succeeded, so two runs on one key can never write to one process. Letting a process go always kills it and
 * runs its `release` (the per-process tool token and temp files) exactly once.
 */
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { CliProcess } from "./cli-process.js";

/** The prompt cache's lifetime: a conversation quiet for this long has nothing cached left to keep warm. */
export const CLAUDECODE_WARM_IDLE_MS = 60 * 60 * 1000;

/** Why a kept process was let go. */
export type WarmDiscardReason =
  | "idle"
  | "idle-line"
  | "exited"
  | "plan-fresh"
  | "session-mismatch"
  | "config-changed"
  | "turn-cut"
  | "picture"
  | "replaced"
  | "session-end"
  | "shutdown";

/** One kept process and what was fixed when it was spawned. */
export type WarmCliEntry = {
  readonly process: CliProcess;
  /** The CLI session the process runs (`--session-id` or `--resume` at spawn). */
  readonly cliSessionId: string;
  /** Fingerprint of the launch arguments a turn must share to reuse the process. */
  readonly configKey: string;
  /** Revokes the process's tool token and removes its temp files. Called once, when the process is let go. */
  readonly release: () => Promise<void>;
};

type Kept = { readonly entry: WarmCliEntry; readonly timer: ReturnType<typeof setTimeout> };

export class WarmCliProcesses {
  private readonly kept = new Map<string, Kept>();
  private readonly letGoEntries = new WeakSet<WarmCliEntry>();
  private readonly idleMs: number;
  private readonly logger: StructuredLogger | undefined;

  constructor(options: { idleMs: number; logger?: StructuredLogger }) {
    this.idleMs = options.idleMs;
    this.logger = options.logger;
  }

  /** Takes the key's kept process out of the list, or undefined. */
  take(sessionKey: string): WarmCliEntry | undefined {
    const kept = this.kept.get(sessionKey);
    if (!kept) return undefined;
    clearTimeout(kept.timer);
    this.kept.delete(sessionKey);
    kept.entry.process.onIdle = undefined;
    return kept.entry;
  }

  /**
   * Puts a process whose turn succeeded back, with the idle clock started. A process already kept for the key (a run
   * that overlapped this one) is let go first. A process that has already closed is let go instead of kept.
   */
  keep(sessionKey: string, entry: WarmCliEntry): Promise<void> {
    const previous = this.take(sessionKey);
    const pending: Promise<void>[] = [];
    if (previous) pending.push(this.letGo(sessionKey, previous, "replaced"));
    if (entry.process.hasClosed) {
      pending.push(this.letGo(sessionKey, entry, "exited"));
      return Promise.all(pending).then(() => undefined);
    }
    const timer = setTimeout(() => {
      void this.discard(sessionKey, "idle");
    }, this.idleMs);
    // A quiet conversation must not keep the Gateway's event loop alive on its own.
    timer.unref?.();
    this.kept.set(sessionKey, { entry, timer });
    entry.process.onIdle = (event) => {
      void this.discard(sessionKey, event === "line" ? "idle-line" : "exited");
    };
    return Promise.all(pending).then(() => undefined);
  }

  /** Lets the key's kept process go, if there is one. */
  async discard(sessionKey: string, reason: WarmDiscardReason): Promise<void> {
    const entry = this.take(sessionKey);
    if (entry) await this.letGo(sessionKey, entry, reason);
  }

  /** Lets every kept process go (the Gateway is stopping). */
  async discardAll(reason: WarmDiscardReason): Promise<void> {
    const keys = [...this.kept.keys()];
    await Promise.all(keys.map((key) => this.discard(key, reason)));
  }

  /** Lets a process go that is not (or no longer) in the list: kills it and releases what it held. */
  async letGo(sessionKey: string, entry: WarmCliEntry, reason: WarmDiscardReason): Promise<void> {
    // Two paths can reach one process (an idle event racing a session end); only the first lets it go.
    if (this.letGoEntries.has(entry)) return;
    this.letGoEntries.add(entry);
    entry.process.onIdle = undefined;
    entry.process.listen(undefined);
    if (!entry.process.hasClosed) entry.process.kill();
    this.logger?.info("claudecode.warm.discarded", { sessionKey, reason });
    await entry.release();
  }

  /** How many processes are kept now (for tests and diagnostics). */
  get size(): number {
    return this.kept.size;
  }
}
