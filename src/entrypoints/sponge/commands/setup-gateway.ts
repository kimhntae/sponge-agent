/**
 * Applies the run mode chosen by `sponge setup` to the Gateway and the OS service — state probing
 * (`probe`) and applying (`apply`).
 *
 * `planRunModeApply` in `core/setup/run-mode.ts` decides what to do. This file runs those steps through
 * the behaviors in `commands/gateway.ts` (the same functions as `sponge gateway install|restart`), and a
 * plan that brings a Gateway up goes through `startGatewayWithNotices` like every other command that does.
 * The result is the fact **re-read** after applying, not the value that was chosen. Failures are returned as
 * values too.
 */
import { dataLayout } from "../../../core/config/data-layout.js";
import {
  planRunModeApply,
  type RunModeChoice,
  type ServiceAvailability,
  type SetupEnvironment,
  type OwnerClaimPause,
  type SetupGatewayFailure,
  type SetupGatewayOutcome,
  type SetupGatewayPort,
  type SetupGatewayState,
} from "../../../core/setup/run-mode.js";
import {
  GATEWAY_STOP_TIMEOUT_MS,
  bootLogLines,
  bootLogReport,
  bootLogUnavailableOf,
  dataDirOf,
  ensureGatewayRunning,
  foreignServiceDefinition,
  installService,
  protectedFolderHint,
  resolveRunMode,
  startGatewayWithNotices,
  stopGatewayForRestart,
  stopRunningGateway,
  uninstallService,
  verifyGatewayResponding,
  type EnsureGatewayResult,
  type ForeignServiceDefinition,
  type GatewayCommandDeps,
} from "./gateway.js";
import type { SpawnedGateway } from "./gateway-process.js";
import { errorMessage } from "../../../contracts/errors.js";

interface ObservedState {
  readonly installed: boolean;
  readonly pid: number | undefined;
  readonly service: ServiceAvailability;
}

async function readAvailability(deps: GatewayCommandDeps): Promise<ServiceAvailability> {
  try {
    return await deps.manager.availability();
  } catch {
    // If the lookup itself fails, there is no basis for saying registration is possible — read it
    // as unreachable.
    return { available: false, reason: "systemd-unreachable" };
  }
}

async function observe(deps: GatewayCommandDeps): Promise<ObservedState> {
  const { mode } = await resolveRunMode(deps);
  const proc = deps.readProcess();
  return {
    installed: mode === "service",
    pid: proc.running ? proc.pid : undefined,
    service: await readAvailability(deps),
  };
}

/**
 * Reads the environment once before the wizard is drawn. Read-only — it neither stops nor registers anything.
 */
export async function probeSetupEnvironment(deps: GatewayCommandDeps): Promise<SetupEnvironment> {
  const state = await observe(deps);
  return {
    installed: state.installed,
    gatewayRunning: state.pid !== undefined,
    service: state.service,
  };
}

function stuckFailure(deps: GatewayCommandDeps, pid: number): SetupGatewayFailure {
  return { kind: "stop", pid, detail: deps.text.setup.stuck(pid) };
}

function foreignInstallFailure(deps: GatewayCommandDeps, foreign: ForeignServiceDefinition): SetupGatewayFailure {
  return { kind: "install", detail: deps.text.gateway.install.foreign(foreign.dataDir, foreign.port, foreign.definitionPath).trimEnd() };
}

interface Execution {
  readonly verifiedPid?: number;
  readonly failure?: SetupGatewayFailure;
  /** How the startup ended, in the terms every startup uses. Absent when the plan attempted none. */
  readonly startup?: EnsureGatewayResult;
}

/** Runs the plan in order. Stops at the first failure. */
async function execute(deps: GatewayCommandDeps, choice: RunModeChoice, before: ObservedState): Promise<Execution> {
  const plan = planRunModeApply(choice.mode, choice.restart, {
    installed: before.installed,
    gatewayRunning: before.pid !== undefined,
    service: before.service,
  });
  // A definition that serves another data folder is not replaced from the wizard (T-1892). Checked before any
  // step: a plan may begin by stopping this folder's Gateway, which must not happen for a registration that is
  // then refused. The detail names the explicit command that does replace it.
  if (plan.includes("install")) {
    const foreign = foreignServiceDefinition(deps);
    if (foreign !== undefined) return { failure: foreignInstallFailure(deps, foreign) };
  }
  let stoppedPid: number | undefined;
  let spawned: SpawnedGateway | undefined;
  for (const step of plan) {
    if (step === "stop") {
      const stopped = await stopRunningGateway(deps);
      if (stopped.status === "stuck") return { failure: stuckFailure(deps, stopped.pid) };
      if (stopped.status === "stopped") stoppedPid = stopped.pid;
    } else if (step === "install") {
      const installed = await installService(deps);
      if (installed.status === "stuck") return { failure: stuckFailure(deps, installed.pid) };
      if (installed.status === "unsupported") {
        return { failure: { kind: "install", detail: deps.text.setup.unsupported } };
      }
      // Registered by another folder after the check above: still not replaced.
      if (installed.status === "foreign") return { failure: foreignInstallFailure(deps, installed) };
      if (installed.status === "failed") {
        return {
          failure: { kind: "install", detail: installed.error },
          startup: { status: "failed", failure: { kind: "service-start", error: installed.error } },
        };
      }
      stoppedPid ??= installed.stoppedPid;
    } else if (step === "uninstall") {
      const removed = await uninstallService(deps);
      if (removed.status === "failed") return { failure: { kind: "uninstall", detail: removed.error } };
      if (removed.status === "unsupported") {
        return { failure: { kind: "uninstall", detail: deps.text.setup.unsupported } };
      }
      if (removed.status === "foreign") {
        return { failure: { kind: "uninstall", detail: deps.text.gateway.uninstall.foreign(removed.dataDir, removed.port, removed.definitionPath).trimEnd() } };
      }
      // Uninstalling stops the service Gateway — wait until it is gone so a dying process is not read
      // as running.
      if (before.pid !== undefined) await deps.waitUntilStopped(before.pid, GATEWAY_STOP_TIMEOUT_MS);
    } else if (step === "spawn-session") {
      try {
        // The handle lets the check wait longer while this Gateway is alive (T-204).
        spawned = deps.spawnDetached() ?? undefined;
      } catch (error) {
        const detail = errorMessage(error);
        return {
          failure: { kind: "internal", detail },
          startup: { status: "failed", failure: { kind: "spawn-error", error: detail } },
        };
      }
    } else {
      const mode = plan.includes("spawn-session") ? "session" : "service";
      const verified = await verifyGatewayResponding(deps, {
        ...(stoppedPid !== undefined ? { excludePid: stoppedPid } : {}),
        ...(spawned !== undefined ? { child: spawned } : {}),
      });
      const bootLogUnavailable = bootLogUnavailableOf(spawned);
      if (!verified.ok) {
        // The session Gateway just spawned directly does not answer — the process can survive without holding
        // the port, so it is not left behind. (A service-launched one belongs to the OS service manager; it
        // is untouched.)
        if (mode === "session") {
          spawned?.kill();
          deps.stopProcess();
        }
        const detail = [deps.text.setup.noResponse(verified.waitedMs / 1000)];
        // The boot log holds the cause of a session start that never answered: its last lines and path (or why
        // it could not be written), in the same lines the other commands' failure notices use. Read after the
        // cleanup above, as the startup guarantee does. A service start logs to daemon.log, which the result
        // screen already shows.
        if (mode === "session") detail.push(...bootLogLines(deps.text.gateway.failure, bootLogReport(deps, spawned)));
        // A service that was registered but stays silent may be stuck on a macOS permission prompt.
        const hint = choice.mode === "service" ? protectedFolderHint(deps) : undefined;
        if (hint !== undefined) detail.push(hint);
        return {
          failure: { kind: "no-response", detail: detail.join("\n") },
          startup: { status: "failed", failure: { kind: "timeout", mode } },
        };
      }
      return {
        verifiedPid: verified.pid,
        startup: {
          status: "started",
          mode,
          pid: verified.pid,
          ...(bootLogUnavailable !== undefined ? { bootLogUnavailable } : {}),
        },
      };
    }
  }
  return {};
}

function gatewayStateOf(result: Execution, after: ObservedState): SetupGatewayState {
  // An uninstall failure means the Gateway was not touched — record it as re-read.
  if (result.failure !== undefined && result.failure.kind !== "uninstall") return { state: "failed" };
  if (result.verifiedPid !== undefined) return { state: "verified", pid: result.verifiedPid };
  return after.pid !== undefined ? { state: "kept", pid: after.pid } : { state: "off" };
}

export async function applyRunMode(deps: GatewayCommandDeps, choice: RunModeChoice): Promise<SetupGatewayOutcome> {
  // State can change while the wizard is open — the plan is built from the state read right now.
  const before = await observe(deps);
  // The wizard is drawing the screen now: the notices are collected for the command to write afterwards, and
  // the failure travels in the outcome.
  const notices: string[] = [];
  let result: Execution = {};
  await startGatewayWithNotices(
    deps,
    { stderr: (text) => void notices.push(text), reportFailure: () => undefined },
    async () => {
      result = await execute(deps, choice, before);
      return result.startup;
    },
  );
  const after = await observe(deps);
  const gateway = gatewayStateOf(result, after);
  return {
    mode: after.installed ? "service" : "session",
    gateway,
    ...(result.failure !== undefined ? { failure: result.failure } : {}),
    gatewayLogPath: deps.gatewayLogPath,
    ...(after.installed ? { daemonLogPath: dataLayout(dataDirOf(deps.env, deps.homeDir)).daemonLogFile } : {}),
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/**
 * Takes the Gateway down for the owner claim and brings it back afterwards (T-1847), with the same functions
 * `gateway restart` uses. What was stopped is remembered by this one port — one `sponge setup` run — so a resume
 * starts only what this setup's pause stopped.
 */
function createOwnerClaimPause(deps: GatewayCommandDeps, notices: string[]) {
  let stopped: { readonly lastStartMs: number | undefined } | undefined;
  return {
    pause: async (): Promise<OwnerClaimPause> => {
      try {
        // Read before stopping: the stopped Gateway removes its pid file, the sign of when it started (launchd
        // holds back a service start that follows it too closely).
        const lastStartMs = deps.lastGatewayStartMs?.();
        const result = await stopGatewayForRestart(deps);
        if (result.status === "stuck") return { status: "stuck", pid: result.pid, detail: deps.text.setup.stuck(result.pid) };
        if (result.status === "not-running") return { status: "not-running" };
        stopped = { lastStartMs };
        return { status: "stopped", pid: result.pid };
      } catch (error) {
        // Nothing is known to have stopped: report it as a Gateway that did not exit, so the claim does not poll.
        return { status: "stuck", detail: errorMessage(error) };
      }
    },
    resume: async (): Promise<void> => {
      if (stopped === undefined) return;
      const { lastStartMs } = stopped;
      stopped = undefined;
      try {
        // Written in full, failure included: nothing else tells the user the Gateway stayed down.
        await startGatewayWithNotices(deps, { stderr: (text) => void notices.push(text) }, () =>
          ensureGatewayRunning(deps, lastStartMs !== undefined ? { lastStartMs } : {}),
        );
      } catch (error) {
        notices.push(deps.text.setup.resumeFailed(errorMessage(error)));
      }
    },
  };
}

/**
 * The channel passed to the wizard. `apply` does not throw — unexpected errors also become a failure result.
 */
export function createSetupGatewayPort(deps: GatewayCommandDeps): SetupGatewayPort {
  const notices: string[] = [];
  const claimPause = createOwnerClaimPause(deps, notices);
  return {
    pauseForOwnerClaim: claimPause.pause,
    resumeAfterOwnerClaim: claimPause.resume,
    takeNotices: () => notices.splice(0),
    probe: () => probeSetupEnvironment(deps),
    apply: async (choice) => {
      try {
        return await applyRunMode(deps, choice);
      } catch (error) {
        return {
          mode: choice.mode,
          gateway: { state: "failed" },
          failure: { kind: "internal", detail: errorMessage(error) },
          gatewayLogPath: deps.gatewayLogPath,
        };
      }
    },
  };
}
