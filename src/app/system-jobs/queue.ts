/**
 * app/system-jobs/queue.ts
 *
 * The system job queue — runs the work sponge does for itself, apart from the user's schedules
 * (`CronScheduler`). The two queues change for different reasons: user schedules carry delivery,
 * sessions, `watch` and ownership; system jobs carry the rules below. Job contract:
 * `contracts/system-jobs/job.ts`; what is registered: `entrypoints/gateway/assembly/system-jobs.ts`.
 *
 * Rules, in the order a tick applies them:
 * - **Cannot be turned off.** The queue is assembled whatever `cron.enabled` says.
 * - **Missed slot, once.** Every tick (1 min) asks each job "has a slot come since your last success?"
 *   (`core/system-jobs/missed-run.ts`). A Gateway that was off for weeks, or a machine that slept past
 *   the slot, gets one run — starting up and waking up take the same path, there is no boot-only code.
 *   The last success is kept in the state file; a failure does not count as a run and is retried after
 *   the shared backoff (`core/system-jobs/backoff.ts`).
 * - **No record yet.** A job with no record is filled from its own mark (`seed`) so a first start after
 *   install does not rerun work already done for every project at once; a project created while the
 *   Gateway runs is filled with its creation time. Without either, the job runs once.
 * - **Held while that project has a run.** A model job waits until the project's run in progress ends
 *   (a global job: until no run is in progress anywhere) — it would compete for the provider, and a
 *   `memory.md` rewritten mid-conversation breaks the next turn's cached prompt. A run-ended event calls
 *   `wake()`; the next tick is the safety net.
 * - **Asked for now.** `request` (the user asked through the agent's tool) is not held: the tool call
 *   happens inside the user's run, so holding it would wait for itself. `prepare` (sponge getting
 *   something ready) is held like a scheduled run, and during the failure backoff it is answered with a
 *   failure at once instead of queued (it comes every turn). Either one joins a run of the same job and scope
 *   that is already running or waiting instead of starting a second one.
 * - **One model job at a time** across all projects; jobs that do not call the model are not limited.
 * - **`after`.** A job does not start while a job it names, in the same scope, is running or due.
 * - **Scheduled runs wait for a stable wake.** With the gateway's wake signal (`wake`), a slot that came due
 *   does not start until the machine has stayed awake `STABLE_WAKE_MS` since it last woke — the cron scheduler's
 *   rule (T-1515): a model job started inside a short maintenance wake is frozen by the next sleep and fails on a
 *   cut connection. Nothing is recorded; a later tick starts it. A `request` or a waiting `prepare` is not held:
 *   it comes from a conversation, so the machine is awake and someone is using it.
 * - **One run per job and scope; the time limit is enforced.** When `timeoutMs` of awake time passes
 *   (`timer`, T-1515 — a plain timer keeps running through a macOS sleep) the queue aborts the job's signal and
 *   records the failure at once, but keeps the slot taken until the job's promise actually settles — a job that
 *   ignores its signal still cannot overlap its next run.
 * - **Metered.** The executor handed to a job (`ctx.llm`) counts calls and tokens into that run's
 *   history line. A throwing job is recorded as failed and never stops the other jobs.
 * - **Told once when retrying does not help.** The failure whose streak reaches the alert bar
 *   (`core/system-jobs/status.ts`) calls `setOnFailureAlert`'s listener once, after the state is written.
 *   The queue does not know who is told or how — the Gateway's assembly does.
 *
 * Read side: `status()` (the `status` RPC) reads the queue's in-memory state — the one the rules above decide by — and never fill a missing record, so
 * looking never changes what runs. `setOnActivity` tells the CLI status bar when a run starts and ends.
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { SystemJobStatus } from "../../contracts/gateway/payloads.js";
import type { SystemJobActivityPayload } from "../../contracts/gateway/system-job-activity.js";
import type {
  SystemJob,
  SystemJobResult,
  SystemJobRunLine,
  SystemJobState,
  SystemJobTrigger,
} from "../../contracts/system-jobs/job.js";
import { backoffMs } from "../../core/system-jobs/backoff.js";
import { addUsage, EMPTY_USAGE, type RunUsage } from "../../core/system-jobs/metering.js";
import { dueTrigger, isDue } from "../../core/system-jobs/missed-run.js";
import { nextRunAtMs, reachesFailureAlert } from "../../core/system-jobs/status.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { realTimeTimer, STABLE_WAKE_MS, type AwakeTimer, type WakeSignal } from "../../platform/clock/wake-signal.js";
import { errorMessage } from "../../contracts/errors.js";

export const SYSTEM_JOB_TICK_MS = 60_000;

export interface SystemJobStatePort {
  read(projectId: string | undefined): Record<string, SystemJobState>;
  write(projectId: string | undefined, jobs: Record<string, SystemJobState>): void;
}

export interface SystemJobHistoryPort {
  append(projectId: string | undefined, line: SystemJobRunLine): void;
}

export type SystemJobQueueDeps = {
  readonly stateStore: SystemJobStatePort;
  readonly historyStore: SystemJobHistoryPort;
  /** The real model executor; each run gets a metered wrapper of it. */
  readonly executor: AttemptExecutor;
  /** First scheduled slot strictly after `afterMs` for a cron expression (`app/cron/schedule.ts`). */
  readonly nextSlotAfter: (expr: string, afterMs: number) => number | undefined;
  /** Whether this project has a run in progress. */
  readonly isProjectBusy: (projectId: string) => boolean;
  /** Whether any run is in progress (for global jobs). */
  readonly isAnyBusy: () => boolean;
  /** The projects that exist at start. Later ones arrive through `addProject`. */
  readonly listProjects: () => string[];
  readonly now?: () => number;
  readonly tickMs?: number;
  /** What a job's `timeoutMs` counts — the gateway's wake signal. Absent: wall time. */
  readonly timer?: AwakeTimer;
  /** The gateway's wake signal: scheduled runs wait for a stable wake. Absent: never held. */
  readonly wake?: Pick<WakeSignal, "awakeSinceWakeMs">;
  /** Called after a run's slot is released — the Gateway rechecks whether it may exit. */
  readonly onSettled?: () => void;
  readonly logger?: StructuredLogger;
};

/** The run whose failure streak just reached the alert bar. `projectId` is absent for a global job. */
export type SystemJobFailureAlert = {
  readonly job: string;
  readonly projectId?: string;
  readonly failures: number;
  readonly reason?: string;
};

type WaitKind = "request" | "prepare";
type Launched<R> = { readonly result: Promise<SystemJobResult<R>>; readonly done: Promise<void> };
/** Starts a run of any job — the queue's side of a slot start, generic in the job's result. */
type Launcher = { launch<X>(job: SystemJob<X>): Launched<X> };

/** What the queue needs from a slot whatever its job's result type. */
interface Slot {
  readonly job: SystemJob<unknown>;
  isRunning(key: string): boolean;
  waitingKind(key: string): WaitKind | undefined;
  /** Starts a run; resolves when the run's slot is released (not when its result is recorded). */
  start(key: string, launcher: Launcher): Promise<void>;
  dropWaiting(key: string, result: SystemJobResult<never>): void;
}

/**
 * A registered job. Callers keep this typed handle to ask for a run now; the result they get back is
 * that job's own result type.
 */
export class SystemJobHandle<R> implements Slot {
  private readonly running = new Map<string, Promise<SystemJobResult<R>>>();
  private readonly waiting = new Map<string, { kind: WaitKind; resolve: (r: SystemJobResult<R>) => void; promise: Promise<SystemJobResult<R>> }>();

  constructor(readonly job: SystemJob<R>) {}

  isRunning(key: string): boolean {
    return this.running.has(key);
  }

  waitingKind(key: string): WaitKind | undefined {
    return this.waiting.get(key)?.kind;
  }

  /** Joins the running or waiting run of this scope, or queues a new one. A request upgrades a waiting prepare. */
  enqueue(key: string, kind: WaitKind): Promise<SystemJobResult<R>> {
    const running = this.running.get(key);
    if (running) return running;
    const waiting = this.waiting.get(key);
    if (waiting) {
      if (kind === "request") waiting.kind = "request";
      return waiting.promise;
    }
    let resolve: (r: SystemJobResult<R>) => void = () => undefined;
    const promise = new Promise<SystemJobResult<R>>((r) => {
      resolve = r;
    });
    this.waiting.set(key, { kind, resolve, promise });
    return promise;
  }

  start(key: string, launcher: Launcher): Promise<void> {
    const launched = launcher.launch(this.job);
    this.running.set(key, launched.result);
    const waiting = this.waiting.get(key);
    if (waiting) {
      this.waiting.delete(key);
      void launched.result.then(waiting.resolve);
    }
    return launched.done.then(() => {
      this.running.delete(key);
    });
  }

  dropWaiting(key: string, result: SystemJobResult<never>): void {
    const waiting = this.waiting.get(key);
    if (!waiting) return;
    this.waiting.delete(key);
    waiting.resolve(result);
  }
}

type Candidate = {
  readonly slot: Slot;
  readonly projectId: string | undefined;
  readonly trigger: SystemJobTrigger;
  readonly request: boolean;
};

const GLOBAL_KEY = "";

export class SystemJobQueue {
  private readonly slots: Slot[] = [];
  private readonly byId = new Map<string, Slot>();
  private readonly projects = new Set<string>();
  /** Creation time of projects made while the Gateway runs — the record a new project starts from. */
  private readonly createdAt = new Map<string, number>();
  private readonly states = new Map<string, Record<string, SystemJobState>>();
  private readonly controllers = new Set<AbortController>();
  private modelBusy = false;
  private inFlight = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private onActivity: ((event: SystemJobActivityPayload) => void) | undefined;
  private onFailureAlert: ((alert: SystemJobFailureAlert) => void) | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly deps: SystemJobQueueDeps) {}

  /** Registers a job. Call before `start()`. Ids are unique. */
  register<R>(job: SystemJob<R>): SystemJobHandle<R> {
    if (this.byId.has(job.id)) throw new Error(`system job already registered: ${job.id}`);
    const handle = new SystemJobHandle(job);
    this.slots.push(handle);
    this.byId.set(job.id, handle);
    return handle;
  }

  /** Reads the project list and begins ticking. The first check runs at once (missed slots at boot). */
  start(): void {
    if (this.started) return;
    this.started = true;
    try {
      for (const projectId of this.deps.listProjects()) this.projects.add(projectId);
    } catch (error) {
      this.deps.logger?.warn("system_jobs.projects_unreadable", { error: errorMessage(error) });
    }
    this.deps.logger?.info("system_jobs.started", {
      jobs: this.slots.map((slot) => slot.job.id),
      projects: this.projects.size,
    });
    this.timer = setInterval(() => this.pump(), this.tickMs);
    this.timer.unref?.();
    this.pump();
  }

  /** Stops ticking and aborts running jobs. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const controller of this.controllers) controller.abort();
  }

  /** Re-checks now — called when a run ends, so a held job does not wait for the next tick. */
  wake(): void {
    this.pump();
  }

  /** Runs now for the user, joining a run already going — not held by the project's run in progress. */
  request<R>(handle: SystemJobHandle<R>, projectId?: string): Promise<SystemJobResult<R>> {
    return this.runNow(handle, projectId, "request");
  }

  /** Runs soon, joining a run already going — held while the project has a run in progress. */
  prepare<R>(handle: SystemJobHandle<R>, projectId?: string): Promise<SystemJobResult<R>> {
    return this.runNow(handle, projectId, "prepare");
  }

  /** A project created while the Gateway runs: its jobs start from its creation time. */
  addProject(projectId: string): void {
    if (this.projects.has(projectId)) return;
    this.projects.add(projectId);
    this.createdAt.set(projectId, this.now());
    const jobs = this.slots.filter((slot) => slot.job.scope === "project").map((slot) => slot.job.id);
    this.deps.logger?.info("system_jobs.project_added", { projectId, jobs });
  }

  /** Whether a job of this project is running right now. A project is not deleted mid-job. */
  hasRunningProjectJob(projectId: string): boolean {
    return this.slots.some((slot) => slot.job.scope === "project" && slot.isRunning(projectId));
  }

  /**
   * Forgets a deleted project: its jobs stop, waiting callers are answered with a failure. The state
   * file is not touched — it moves to the archive with the project's state folder.
   */
  dropProjectJobs(projectId: string): number {
    if (!this.projects.delete(projectId)) return 0;
    this.createdAt.delete(projectId);
    this.states.delete(projectId);
    const projectSlots = this.slots.filter((slot) => slot.job.scope === "project");
    for (const slot of projectSlots) slot.dropWaiting(projectId, { outcome: "failed", reason: "project removed" });
    this.deps.logger?.info("system_jobs.project_dropped", { projectId, jobs: projectSlots.length });
    return projectSlots.length;
  }

  /**
   * Post-bind: the Gateway that broadcasts run start and end is created after the queue. A throwing
   * listener is logged and never affects the run.
   */
  setOnActivity(cb: (event: SystemJobActivityPayload) => void): void {
    this.onActivity = cb;
  }

  /**
   * Post-bind, like `setOnActivity`: who tells the owner is assembled after the queue. Bind before
   * `start()` — no failure can be recorded before it. A throwing listener is logged and never affects the run.
   */
  setOnFailureAlert(cb: (alert: SystemJobFailureAlert) => void): void {
    this.onFailureAlert = cb;
  }

  /**
   * Every registered job in every scope it runs in, with its last record and when it runs next. Reads the
   * in-memory state only (loaded from the state file on first use); a job with no record is not filled.
   */
  status(): SystemJobStatus[] {
    const now = this.now();
    const lines: SystemJobStatus[] = [];
    for (const slot of this.slots) {
      for (const projectId of this.scopesOf(slot.job)) {
        const state = this.scopeStates(projectId)[slot.job.id];
        const lastMs = parseTime(state?.lastRunAt);
        const next = nextRunAtMs({
          lastRunAtMs: lastMs,
          nextSlotAfterLastRunMs: lastMs === undefined ? undefined : this.deps.nextSlotAfter(slot.job.schedule.expr, lastMs),
          retryAtMs: parseTime(state?.retryAt),
          nowMs: now,
        });
        lines.push({
          job: slot.job.id,
          ...(projectId !== undefined ? { projectId } : {}),
          running: slot.isRunning(keyOf(projectId)),
          ...(state?.lastRunAt !== undefined ? { lastRunAt: state.lastRunAt } : {}),
          ...(state?.lastResult !== undefined ? { lastResult: { ...state.lastResult } } : {}),
          consecutiveFailures: state?.consecutiveFailures ?? 0,
          ...(next !== undefined ? { nextRunAt: iso(next) } : {}),
        });
      }
    }
    return lines;
  }

  /** System job runs in progress (including ones past their time limit that have not settled). */
  get inFlightCount(): number {
    return this.inFlight;
  }

  private get tickMs(): number {
    return this.deps.tickMs ?? SYSTEM_JOB_TICK_MS;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private runNow<R>(handle: SystemJobHandle<R>, projectId: string | undefined, kind: WaitKind): Promise<SystemJobResult<R>> {
    const scopeId = handle.job.scope === "project" ? projectId : undefined;
    if (handle.job.scope === "project") {
      if (scopeId === undefined) return Promise.resolve({ outcome: "failed", reason: "no project" });
      this.projects.add(scopeId);
    }
    const key = keyOf(scopeId);
    // A prepare during the failure backoff is answered at once: it comes from every turn's assembly, so
    // queuing it would retry a failing job after each turn. A run already going or waiting is still joined.
    if (kind === "prepare" && !handle.isRunning(key) && !handle.waitingKind(key)) {
      const retryAt = parseTime(this.stateOf(handle.job, scopeId).retryAt);
      if (retryAt !== undefined && retryAt > this.now()) {
        this.deps.logger?.debug("system_jobs.prepare.backoff", { job: handle.job.id, projectId: scopeId });
        return Promise.resolve({ outcome: "failed", reason: "backoff" });
      }
    }
    const promise = handle.enqueue(key, kind);
    this.pump();
    return promise;
  }

  private scopesOf(job: SystemJob<unknown>): Array<string | undefined> {
    return job.scope === "project" ? [...this.projects] : [undefined];
  }

  /** One pass: collects what wants to run, then starts what may start now. Never throws. */
  private pump(): void {
    if (this.stopped || !this.started) return;
    const now = this.now();
    const candidates: Candidate[] = [];
    const awakeMs = this.deps.wake?.awakeSinceWakeMs() ?? Infinity;
    const stableWake = awakeMs >= STABLE_WAKE_MS;
    let heldForWake = 0;
    for (const slot of this.slots) {
      for (const projectId of this.scopesOf(slot.job)) {
        const key = keyOf(projectId);
        if (slot.isRunning(key)) continue;
        const waiting = slot.waitingKind(key);
        if (waiting) {
          candidates.push({ slot, projectId, trigger: waiting, request: waiting === "request" });
          continue;
        }
        const trigger = this.dueTrigger(slot.job, projectId, now);
        if (!trigger) continue;
        if (!stableWake) {
          heldForWake++;
          continue;
        }
        candidates.push({ slot, projectId, trigger, request: false });
      }
    }
    if (heldForWake > 0) this.deps.logger?.debug("system_jobs.waiting_stable_wake", { due: heldForWake, awakeMs: Math.round(awakeMs) });
    // Requests first: the user is waiting on them inside a run.
    const ordered = [...candidates.filter((c) => c.request), ...candidates.filter((c) => !c.request)];
    for (const candidate of ordered) {
      if (this.mayStart(candidate, now)) this.startRun(candidate);
    }
  }

  private mayStart(candidate: Candidate, now: number): boolean {
    const { slot, projectId } = candidate;
    const key = keyOf(projectId);
    for (const depId of slot.job.after ?? []) {
      const dep = this.byId.get(depId);
      if (!dep) continue;
      if (dep.isRunning(key) || dep.waitingKind(key) || this.dueTrigger(dep.job, projectId, now)) return false;
    }
    if (slot.job.needs !== "model") return true;
    if (this.modelBusy) return false;
    if (candidate.request) return true;
    return !(projectId === undefined ? this.deps.isAnyBusy() : this.deps.isProjectBusy(projectId));
  }

  private startRun(candidate: Candidate): void {
    const { slot, projectId, trigger } = candidate;
    const usesModel = slot.job.needs === "model";
    this.inFlight += 1;
    if (usesModel) this.modelBusy = true;
    const launcher: Launcher = { launch: (job) => this.launch(job, projectId, trigger) };
    this.emitActivity(slot.job.id, projectId, "started");
    void slot.start(keyOf(projectId), launcher).then(() => {
      this.inFlight -= 1;
      if (usesModel) this.modelBusy = false;
      this.emitActivity(slot.job.id, projectId, "finished");
      this.deps.onSettled?.();
      this.pump();
    });
  }

  private emitActivity(job: string, projectId: string | undefined, status: SystemJobActivityPayload["status"]): void {
    if (!this.onActivity) return;
    try {
      this.onActivity({ job, ...(projectId !== undefined ? { projectId } : {}), status });
    } catch (error) {
      this.deps.logger?.warn("system_jobs.activity_listener_failed", { job, projectId, status, error: errorMessage(error) });
    }
  }

  private emitFailureAlert(alert: SystemJobFailureAlert): void {
    if (!this.onFailureAlert) return;
    try {
      this.onFailureAlert(alert);
    } catch (error) {
      this.deps.logger?.warn("system_jobs.failure_alert_listener_failed", {
        job: alert.job,
        projectId: alert.projectId,
        error: errorMessage(error),
      });
    }
  }

  private launch<R>(job: SystemJob<R>, projectId: string | undefined, trigger: SystemJobTrigger): Launched<R> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const startedAt = this.now();
    let usage: RunUsage = EMPTY_USAGE;
    const llm: AttemptExecutor = async (input) => {
      try {
        const output = await this.deps.executor(input);
        usage = addUsage(usage, output.usage);
        return output;
      } catch (error) {
        usage = addUsage(usage, undefined);
        throw error;
      }
    };
    this.deps.logger?.info("system_jobs.run.start", { job: job.id, projectId, trigger });
    const work = Promise.resolve().then(() => job.run({ projectId, llm }, controller.signal));
    let cancelTimeout: (() => void) | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      cancelTimeout = (this.deps.timer ?? realTimeTimer).awakeTimeout(job.timeoutMs, () => resolve("timeout"));
    });
    const settled = work.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const result = Promise.race([settled, timedOut]).then((raced): SystemJobResult<R> => {
      cancelTimeout?.();
      let outcome: SystemJobResult<R>;
      if (raced === "timeout") {
        controller.abort();
        outcome = { outcome: "failed", reason: "timeout" };
      } else if (!raced.ok) {
        outcome = { outcome: "failed", reason: errorMessage(raced.error) };
      } else {
        outcome = raced.value;
      }
      this.record(job.id, projectId, trigger, startedAt, outcome, usage);
      return outcome;
    });
    const done = Promise.all([settled, result]).then(() => {
      this.controllers.delete(controller);
    });
    return { result, done };
  }

  private record(
    jobId: string,
    projectId: string | undefined,
    trigger: SystemJobTrigger,
    startedAt: number,
    result: SystemJobResult<unknown>,
    usage: RunUsage,
  ): void {
    const endedAt = this.now();
    const states = this.scopeStates(projectId);
    const previous = states[jobId] ?? { consecutiveFailures: 0 };
    const lastResult = {
      outcome: result.outcome,
      at: iso(endedAt),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    };
    if (result.outcome === "failed") {
      const failures = previous.consecutiveFailures + 1;
      states[jobId] = {
        ...(previous.lastRunAt !== undefined ? { lastRunAt: previous.lastRunAt } : {}),
        lastResult,
        consecutiveFailures: failures,
        retryAt: iso(endedAt + backoffMs(failures)),
      };
      this.deps.logger?.warn("system_jobs.run.failed", { job: jobId, projectId, trigger, reason: result.reason, failures });
    } else {
      states[jobId] = { lastRunAt: iso(startedAt), lastResult, consecutiveFailures: 0 };
      this.deps.logger?.info("system_jobs.run.completed", { job: jobId, projectId, trigger, outcome: result.outcome });
    }
    // A project deleted after this run started keeps its record out of the (archived) state folder.
    if (projectId !== undefined && !this.projects.has(projectId)) return;
    this.deps.stateStore.write(projectId, states);
    this.deps.historyStore.append(projectId, {
      job: jobId,
      ...(projectId !== undefined ? { projectId } : {}),
      trigger,
      startedAt: iso(startedAt),
      endedAt: iso(endedAt),
      outcome: result.outcome,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      llmCalls: usage.llmCalls,
      tokens: { ...usage.tokens },
      ...(usage.model !== undefined ? { model: usage.model } : {}),
      ...(result.summary !== undefined ? { summary: result.summary } : {}),
    });
    const recorded = states[jobId];
    if (result.outcome === "failed" && recorded && reachesFailureAlert(recorded.consecutiveFailures)) {
      this.emitFailureAlert({
        job: jobId,
        ...(projectId !== undefined ? { projectId } : {}),
        failures: recorded.consecutiveFailures,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
    }
  }

  /** The trigger if this job is due in this scope now, else `undefined`. Fills a missing record first. */
  private dueTrigger(job: SystemJob<unknown>, projectId: string | undefined, now: number): SystemJobTrigger | undefined {
    const state = this.stateOf(job, projectId);
    const lastMs = parseTime(state.lastRunAt);
    const nextSlot = lastMs === undefined ? undefined : this.deps.nextSlotAfter(job.schedule.expr, lastMs);
    const due = isDue({
      nextSlotAfterLastRunMs: nextSlot,
      hasLastRun: lastMs !== undefined,
      nowMs: now,
      retryAtMs: parseTime(state.retryAt),
    });
    return due ? dueTrigger(nextSlot, now, this.tickMs) : undefined;
  }

  private stateOf(job: SystemJob<unknown>, projectId: string | undefined): SystemJobState {
    const states = this.scopeStates(projectId);
    const existing = states[job.id];
    if (existing) return existing;
    const seededMs = (projectId !== undefined ? this.createdAt.get(projectId) : undefined) ?? this.seed(job, projectId);
    const state: SystemJobState =
      seededMs === undefined ? { consecutiveFailures: 0 } : { lastRunAt: iso(seededMs), consecutiveFailures: 0 };
    states[job.id] = state;
    if (seededMs !== undefined) {
      this.deps.logger?.info("system_jobs.seeded", { job: job.id, projectId, lastRunAt: state.lastRunAt });
      this.deps.stateStore.write(projectId, states);
    }
    return state;
  }

  private seed(job: SystemJob<unknown>, projectId: string | undefined): number | undefined {
    if (!job.seed) return undefined;
    try {
      return job.seed(projectId);
    } catch (error) {
      this.deps.logger?.warn("system_jobs.seed_failed", { job: job.id, projectId, error: errorMessage(error) });
      return undefined;
    }
  }

  private scopeStates(projectId: string | undefined): Record<string, SystemJobState> {
    const key = keyOf(projectId);
    let states = this.states.get(key);
    if (!states) {
      states = this.deps.stateStore.read(projectId);
      this.states.set(key, states);
    }
    return states;
  }
}

function keyOf(projectId: string | undefined): string {
  return projectId ?? GLOBAL_KEY;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}
