import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import type { AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { PersistentShell, kernelFingerprint, type SandboxSpawner } from "./persistent-shell.js";
import { runOneShot } from "./one-shot.js";
import { withDirectGit } from "./direct-git.js";
import { childProcessEnv } from "../../../platform/config/env.js";
import { CODE_CACHES_OFF_ENV } from "../../../core/security/temp-code-caches.js";
import type { AgentTempDir } from "../../../platform/sandbox/agent-temp-dir.js";
import type { BashOutput } from "./types.js";

export type ShellManagerOptions = {
  workingDir: string;
  /** A shell is disposed this long after its last command ended. Default 10 min. */
  idleTimeoutMs?: number;
  /** Max concurrent shells; the longest-idle ones are evicted past this. Exceeded while all are busy. Default 32. */
  maxShells?: number;
  logger?: StructuredLogger;
  /**
   * The clock for the idle check. Defaults to `Date.now`. It is also handed to every shell this
   * manager creates, because the shell records the activity time the check compares against.
   */
  nowMs?: () => number;
  /**
   * How every shell this manager creates is started inside its kernel. Defaults to the real
   * `spawnSandboxed`; tests inject a spawner so the shell runs on a machine without a kernel.
   */
  spawnSandboxed?: SandboxSpawner;
  /**
   * Counts command time limits in awake time (T-1278), for every shell this manager creates and for `runOnce`.
   * Defaults to wall time.
   */
  awakeTimer?: AwakeTimer;
  /**
   * The folder of the real `git` on macOS (`DeveloperTools.gitDir`), put before `/usr/bin` in every shell this manager
   * starts (`direct-git.ts`). Unset: `PATH` is left alone.
   */
  gitDir?: string;
  /**
   * The folder every shell this manager starts gets as `TMPDIR` (`agent-temp-dir.ts`). Removed by `disposeAll`.
   * Unset, or while it cannot be used: the shell keeps the `TMPDIR` it inherits.
   */
  agentTemp?: AgentTempDir;
};

const DEFAULT_IDLE_TIMEOUT = 600_000;
const DEFAULT_MAX_SHELLS = 32;
const SWEEP_INTERVAL = 60_000;

/**
 * Owns per-sessionKey PersistentShell instances. Provides isolation (no shared
 * cwd/env between sessions), lifecycle (idle timeout, LRU eviction), and
 * self-heal (a dead shell is recreated on next getOrCreate).
 *
 * The idle timeout and the shell limit close only shells nobody is using: one with a command running or queued
 * (`PersistentShell.busy`) is left alone however long the command takes (T-2372). When every shell is busy a new one
 * goes over the limit, and the next new shell brings the count back down.
 *
 * Closing a shell takes a moment (`PersistentShell.dispose` ends what it started and sees it gone). A replaced, idle or
 * evicted shell closes on its own while the session goes on, but `disposeAll` waits for those too: a Gateway that exits
 * in between would leave their processes running.
 *
 * Every shell, persistent and one-off, gets the same additions to the env its caller chose (`shellSettings`), after a
 * scheduled run's env was cut to its allowlist.
 */
export class PersistentShellManager {
  private readonly shells = new Map<string, PersistentShell>();
  /** Shells taken out of `shells` whose close has not finished. */
  private readonly closing = new Set<Promise<void>>();
  /**
   * Sessions whose live shell was replaced and whose model has not been told yet, with why the latest one was: the
   * access `boundary` changed, or an env name was `withdrawn`. Both at once count as the boundary.
   */
  private readonly replacedShells = new Map<string, "boundary" | "withdrawn">();
  /**
   * Sessions that lost a shell and whose model has not been told yet, with how the latest one was lost: it `ended`
   * (stopped, timed out, exited) or we `closed` it while it was alive (idle or over the shell limit).
   */
  private readonly lostShells = new Map<string, "ended" | "closed">();
  /** The env names already withdrawn when each live shell started (`getOrCreate`'s `withdrawnEnv`). */
  private readonly withdrawnAtStart = new WeakMap<PersistentShell, ReadonlySet<string>>();
  private readonly workingDir: string;
  private readonly idleTimeoutMs: number;
  private readonly maxShells: number;
  private readonly logger: StructuredLogger | undefined;
  private readonly nowMs: () => number;
  private readonly spawnSandboxed: SandboxSpawner | undefined;
  private readonly awakeTimer: AwakeTimer | undefined;
  private readonly gitDir: string | undefined;
  private readonly agentTemp: AgentTempDir | undefined;
  /** One-off runs still going; `disposeAll` keeps the temp folder until they end. */
  private readonly oneShots = new Set<Promise<unknown>>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(opts: ShellManagerOptions) {
    this.workingDir = opts.workingDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT;
    this.maxShells = opts.maxShells ?? DEFAULT_MAX_SHELLS;
    this.logger = opts.logger;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.spawnSandboxed = opts.spawnSandboxed;
    this.awakeTimer = opts.awakeTimer;
    this.gitDir = opts.gitDir;
    this.agentTemp = opts.agentTemp;
    this.sweepTimer = setInterval(() => this.sweepIdle(), SWEEP_INTERVAL);
    this.sweepTimer.unref();
  }

  /**
   * The kernel boundary is passed as **this argument**, not in the constructor. The manager is shared
   * across sessions, but the boundary differs per session (= per project).
   *
   * It is required and is a `KernelSandbox`: a value being present is itself proof that this platform can
   * actually wrap the shell, so a shell without a kernel cannot be expressed. Passing a path-decision
   * `SandboxSpec` instead is a compile error.
   */
  getOrCreate(
    sessionKey: string,
    opts: {
      workingDir?: string;
      kernel: KernelSandbox;
      env?: NodeJS.ProcessEnv;
      /** Passed to the new shell as is — see `PersistentShellOptions.clearSecretsAfterStartup`. */
      clearSecretsAfterStartup?: readonly string[];
      /**
       * Names taken out of `env` because the owner turned off the skill that asked for them. A shell started before
       * one of them was withdrawn may still hold it, so it is started again.
       */
      withdrawnEnv?: ReadonlySet<string>;
    },
  ): PersistentShell {
    const existing = this.shells.get(sessionKey);
    const withdrawnBefore = existing && this.withdrawnAtStart.get(existing);
    const newlyWithdrawn = [...(opts.withdrawnEnv ?? [])].some((name) => !withdrawnBefore?.has(name));
    if (existing && existing.alive) {
      const boundaryChanged = existing.kernelFingerprint !== kernelFingerprint(opts.kernel) || existing.stale;
      if (!boundaryChanged && !newlyWithdrawn) return existing;
      // The boundary changed (grant added/removed, manifest edited), or the kernel reports the shell stale
      // (`stale`): on bubblewrap a path missing at start now exists and needs its own mount, on Seatbelt a pinned
      // folder was removed or replaced by the host. The kernel boundary applies only at startup, so the shell
      // must respawn to apply it (Phase B D-B7, measured S3·S7). cwd and env vars are reset, and closing the old
      // shell ends the background processes it started (PM-34).
      this.shells.delete(sessionKey);
      void this.close(existing);
      // A withdrawn env name takes the same path: whether the shell really holds it cannot be seen from outside (its
      // login profile may have set it), so any newly withdrawn name counts.
      this.logger?.info("bash.shell.recreated", { sessionKey, reason: boundaryChanged ? "boundary_changed" : "env_withdrawn" });
      this.replacedShells.set(sessionKey, boundaryChanged ? "boundary" : "withdrawn");
    } else if (existing) {
      // Dead shell. This is an `else` because the `dispose()` in the branch above sets `alive` to false at
      // once; as a separate `if`, the same shell would be cleaned up twice and the recreate log
      // emitted twice.
      this.shells.delete(sessionKey);
      this.rememberLost(sessionKey, existing);
      void this.close(existing);
      this.logger?.warn("bash.shell.recreated", { sessionKey });
    }
    while (this.shells.size >= this.maxShells && this.evictLRU()) {
      // One shell per round, until there is room or only busy ones are left.
    }
    const workingDir = opts.workingDir ?? this.workingDir;
    const settings = this.shellSettings();
    // The env applies only at spawn, like the kernel profile — but unlike it, a changed env does not
    // respawn the shell: a key from a newly added skill shows up in the next shell rather than resetting
    // the cwd and shell variables mid-session. A withdrawn name is the exception, handled above.
    const shell = new PersistentShell({
      workingDir,
      logger: this.logger,
      nowMs: this.nowMs,
      kernel: opts.kernel,
      ...(this.spawnSandboxed ? { spawnSandboxed: this.spawnSandboxed } : {}),
      ...(this.awakeTimer ? { awakeTimer: this.awakeTimer } : {}),
      ...(this.gitDir === undefined ? {} : { gitDir: this.gitDir }),
      env: { ...(opts.env ?? childProcessEnv()), ...settings },
      exports: settings,
      ...(opts.clearSecretsAfterStartup ? { clearSecretsAfterStartup: opts.clearSecretsAfterStartup } : {}),
    });
    this.shells.set(sessionKey, shell);
    this.withdrawnAtStart.set(shell, new Set(opts.withdrawnEnv));
    this.logger?.info("bash.shell.created", {
      sessionKey,
      workingDir,
      // Always true now that the kernel is required; kept so the log line operators check stays the same.
      sandboxed: true,
      // Read the backend from the kernel value; hardcoding it would make the log silently wrong as
      // backends grow.
      backend: opts.kernel.backend,
    });
    return shell;
  }

  /**
   * Whether this session's live shell was replaced for a boundary change since the last call. Reading it clears the
   * flag. The executor prefixes the output with one line saying the shell restarted, so the model knows that cwd and
   * env vars were reset and that what it left running in the background is gone.
   */
  consumeBoundaryRestart(sessionKey: string): boolean {
    return this.consumeReplaced(sessionKey, "boundary");
  }

  /** The same for a shell replaced only because a turned-off skill's env names were withdrawn. */
  consumeWithdrawnRestart(sessionKey: string): boolean {
    return this.consumeReplaced(sessionKey, "withdrawn");
  }

  private consumeReplaced(sessionKey: string, why: "boundary" | "withdrawn"): boolean {
    return this.replacedShells.get(sessionKey) === why && this.replacedShells.delete(sessionKey);
  }

  /** What every shell gets on top of its env: the agents' own temp folder and `CODE_CACHES_OFF_ENV` (T-2345). */
  private shellSettings(): Readonly<Record<string, string>> {
    const tempDir = this.agentTemp?.ensure() ?? null;
    return { ...CODE_CACHES_OFF_ENV, ...(tempDir === null ? {} : { TMPDIR: tempDir }) };
  }

  /**
   * Whether this session's previous shell ended since the last call. Reading it clears the flag. Kept apart from the
   * shell itself, because the sweep may drop the dead shell long before the session's next command.
   */
  consumeEndedRestart(sessionKey: string): boolean {
    return this.consumeLost(sessionKey, "ended");
  }

  /** The same for a live shell this manager closed (idle, or over the shell limit). */
  consumeClosedRestart(sessionKey: string): boolean {
    return this.consumeLost(sessionKey, "closed");
  }

  private consumeLost(sessionKey: string, how: "ended" | "closed"): boolean {
    return this.lostShells.get(sessionKey) === how && this.lostShells.delete(sessionKey);
  }

  /**
   * Called where a shell leaves `shells` without being replaced (`replacedShells`), before it is closed (closing makes it
   * look dead). One that never ran a command had no cwd or variables to lose.
   */
  private rememberLost(sessionKey: string, shell: PersistentShell): void {
    if (shell.hasRun) this.lostShells.set(sessionKey, shell.alive ? "closed" : "ended");
  }

  /**
   * Runs one command in a separate process under `kernel`, outside the persistent shell — for a "once"
   * approval (widened writes). It lives here
   * because the manager is the one place that starts shell processes; the session's persistent shell is
   * not touched.
   */
  runOnce(
    kernel: KernelSandbox,
    command: string,
    options: { cwd: string; timeoutMs: number; signal: AbortSignal; env?: NodeJS.ProcessEnv },
  ): Promise<BashOutput> {
    const env = { ...(options.env ?? childProcessEnv()), ...this.shellSettings() };
    const searchPath = env["PATH"];
    const run = runOneShot(kernel, command, {
      ...options,
      env: this.gitDir === undefined || searchPath === undefined ? env : { ...env, PATH: withDirectGit(searchPath, this.gitDir) },
      ...(this.awakeTimer ? { awakeTimer: this.awakeTimer } : {}),
    });
    const ended = run.then(
      () => undefined,
      () => undefined, // The caller gets the failure from `run`.
    );
    this.oneShots.add(ended);
    void ended.then(() => this.oneShots.delete(ended));
    return run;
  }

  async release(sessionKey: string): Promise<void> {
    // The conversation is over: whoever uses the key next never saw the old shell.
    this.replacedShells.delete(sessionKey);
    this.lostShells.delete(sessionKey);
    const shell = this.shells.get(sessionKey);
    if (!shell) return;
    this.shells.delete(sessionKey);
    await this.close(shell);
    this.logger?.info("bash.shell.disposed", { sessionKey, reason: "release" });
  }

  async disposeAll(): Promise<void> {
    clearInterval(this.sweepTimer);
    const shells = [...this.shells.values()];
    this.shells.clear();
    for (const shell of shells) void this.close(shell);
    await Promise.all(this.closing);
    // Last: what the shells had open is in there. A shutdown that runs out of time leaves it to the next Gateway.
    await Promise.all(this.oneShots);
    await this.agentTemp?.remove();
  }

  private close(shell: PersistentShell): Promise<void> {
    const closed = shell.dispose().finally(() => this.closing.delete(closed));
    this.closing.add(closed);
    return closed;
  }

  /** Test/introspection helper. */
  get size(): number {
    return this.shells.size;
  }

  /** Closes the shell unused for the longest. False when every shell is busy. */
  private evictLRU(): boolean {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, shell] of this.shells) {
      if (!shell.busy && shell.lastActivityAt < oldest) {
        oldest = shell.lastActivityAt;
        oldestKey = key;
      }
    }
    if (oldestKey === null) return false;
    const shell = this.shells.get(oldestKey);
    this.shells.delete(oldestKey);
    if (shell) {
      this.rememberLost(oldestKey, shell);
      void this.close(shell);
    }
    this.logger?.info("bash.shell.evicted", { sessionKey: oldestKey, reason: "lru" });
    return true;
  }

  private sweepIdle(): void {
    const now = this.nowMs();
    for (const [key, shell] of [...this.shells]) {
      if (shell.busy) continue;
      if (!shell.alive || now - shell.lastActivityAt > this.idleTimeoutMs) {
        this.shells.delete(key);
        this.rememberLost(key, shell);
        void this.close(shell);
        this.logger?.info("bash.shell.disposed", { sessionKey: key, reason: "idle" });
      }
    }
  }
}
