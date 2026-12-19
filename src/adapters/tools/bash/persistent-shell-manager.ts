import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import type { AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { PersistentShell, kernelFingerprint, type SandboxSpawner } from "./persistent-shell.js";
import { runOneShot } from "./one-shot.js";
import type { BashOutput } from "./types.js";

export type ShellManagerOptions = {
  workingDir: string;
  /** Idle shells are disposed after this long with no activity. Default 10 min. */
  idleTimeoutMs?: number;
  /** Max concurrent shells; oldest-idle is evicted (LRU) past this. Default 32. */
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
};

const DEFAULT_IDLE_TIMEOUT = 600_000;
const DEFAULT_MAX_SHELLS = 32;
const SWEEP_INTERVAL = 60_000;

/**
 * Owns per-sessionKey PersistentShell instances. Provides isolation (no shared
 * cwd/env between sessions), lifecycle (idle timeout, LRU eviction), and
 * self-heal (a dead shell is recreated on next getOrCreate).
 */
export class PersistentShellManager {
  private readonly shells = new Map<string, PersistentShell>();
  private readonly recreatedForBoundary = new Set<string>();
  private readonly workingDir: string;
  private readonly idleTimeoutMs: number;
  private readonly maxShells: number;
  private readonly logger: StructuredLogger | undefined;
  private readonly nowMs: () => number;
  private readonly spawnSandboxed: SandboxSpawner | undefined;
  private readonly awakeTimer: AwakeTimer | undefined;
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(opts: ShellManagerOptions) {
    this.workingDir = opts.workingDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT;
    this.maxShells = opts.maxShells ?? DEFAULT_MAX_SHELLS;
    this.logger = opts.logger;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.spawnSandboxed = opts.spawnSandboxed;
    this.awakeTimer = opts.awakeTimer;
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
    },
  ): PersistentShell {
    const existing = this.shells.get(sessionKey);
    if (
      existing &&
      existing.alive &&
      existing.kernelFingerprint === kernelFingerprint(opts.kernel) &&
      !existing.stale
    ) {
      return existing;
    }
    if (existing && existing.alive) {
      // The boundary changed (grant added/removed, manifest edited), or the kernel reports the shell stale
      // (`stale`): on bubblewrap a path missing at start now exists and needs its own mount, on Seatbelt a pinned
      // folder was removed or replaced by the host. The kernel boundary applies only at startup, so the shell
      // must respawn to apply it (Phase B D-B7, measured S3·S7). cwd and env vars are reset.
      this.shells.delete(sessionKey);
      void existing.dispose();
      this.logger?.info("bash.shell.recreated", { sessionKey, reason: "boundary_changed" });
      this.recreatedForBoundary.add(sessionKey);
    } else if (existing) {
      // Dead shell. This is an `else` because the `dispose()` in the branch above sets `alive` to false at
      // once; as a separate `if`, the same shell would be cleaned up twice and the recreate log
      // emitted twice.
      this.shells.delete(sessionKey);
      void existing.dispose();
      this.logger?.warn("bash.shell.recreated", { sessionKey });
    }
    if (this.shells.size >= this.maxShells) {
      this.evictLRU();
    }
    const workingDir = opts.workingDir ?? this.workingDir;
    // The env applies only at spawn, like the kernel profile — but unlike it, a changed env does not
    // respawn the shell: a key from a newly added skill shows up in the next shell rather than resetting
    // the cwd and shell variables mid-session.
    const shell = new PersistentShell({
      workingDir,
      logger: this.logger,
      nowMs: this.nowMs,
      kernel: opts.kernel,
      ...(this.spawnSandboxed ? { spawnSandboxed: this.spawnSandboxed } : {}),
      ...(this.awakeTimer ? { awakeTimer: this.awakeTimer } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.clearSecretsAfterStartup ? { clearSecretsAfterStartup: opts.clearSecretsAfterStartup } : {}),
    });
    this.shells.set(sessionKey, shell);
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
   * Whether the last `getOrCreate` respawned the shell for a boundary change. Reading it clears the flag.
   * The executor prefixes the output with one line saying the shell restarted, so the model knows that
   * cwd and env vars were reset.
   */
  consumeBoundaryRestart(sessionKey: string): boolean {
    return this.recreatedForBoundary.delete(sessionKey);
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
    return runOneShot(kernel, command, { ...options, ...(this.awakeTimer ? { awakeTimer: this.awakeTimer } : {}) });
  }

  async release(sessionKey: string): Promise<void> {
    const shell = this.shells.get(sessionKey);
    if (!shell) return;
    this.shells.delete(sessionKey);
    await shell.dispose();
    this.logger?.info("bash.shell.disposed", { sessionKey, reason: "release" });
  }

  async disposeAll(): Promise<void> {
    clearInterval(this.sweepTimer);
    const entries = [...this.shells.entries()];
    this.shells.clear();
    await Promise.all(entries.map(([, shell]) => shell.dispose()));
  }

  /** Test/introspection helper. */
  get size(): number {
    return this.shells.size;
  }

  private evictLRU(): void {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, shell] of this.shells) {
      if (shell.lastActivityAt < oldest) {
        oldest = shell.lastActivityAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      const shell = this.shells.get(oldestKey);
      this.shells.delete(oldestKey);
      void shell?.dispose();
      this.logger?.info("bash.shell.evicted", { sessionKey: oldestKey, reason: "lru" });
    }
  }

  private sweepIdle(): void {
    const now = this.nowMs();
    for (const [key, shell] of [...this.shells]) {
      if (!shell.alive || now - shell.lastActivityAt > this.idleTimeoutMs) {
        this.shells.delete(key);
        void shell.dispose();
        this.logger?.info("bash.shell.disposed", { sessionKey: key, reason: "idle" });
      }
    }
  }
}
