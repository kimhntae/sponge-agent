/**
 * core/setup/run-mode.ts
 *
 * Decisions setup makes when choosing and applying the Gateway run mode: the default,
 * whether to ask about a restart, and what to do. The run mode is derived from whether
 * a service is registered, not from a config key. This module has no IO.
 * Reading the state and executing the plan is done by
 * `entrypoints/sponge/commands/setup-gateway.ts`.
 */

/**
 * `service` = always-on mode, started by the OS service. `session` = session mode, started by `sponge chat`.
 */
export type RunMode = "service" | "session";

export type ServiceUnavailableReason = "unsupported-platform" | "systemd-unreachable";

/** Whether an OS service can be registered in this environment. */
export type ServiceAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: ServiceUnavailableReason };

/** Facts the wizard reads before asking for the run mode. */
export interface SetupEnvironment {
  /** Whether the service definition file exists — this is the current run mode. */
  readonly installed: boolean;
  /** Whether the Gateway is running, based on the pid file. */
  readonly gatewayRunning: boolean;
  readonly service: ServiceAvailability;
}

/** The environment assumed when nothing is known — not registered, off, registrable. */
export const DEFAULT_SETUP_ENVIRONMENT: SetupEnvironment = {
  installed: false,
  gatewayRunning: false,
  service: { available: true },
};

export type RestartAnswer = "restart" | "keep";

export type RunModeApplyStep = "stop" | "install" | "uninstall" | "spawn-session" | "verify";

/** Steps to run in order. An empty array changes nothing. */
export type RunModeApplyPlan = readonly RunModeApplyStep[];

/** State the plan is decided from; it must be re-read right before applying. */
export type RunModeApplyState = Pick<SetupEnvironment, "installed" | "gatewayRunning" | "service">;

export type SetupGatewayState =
  /** Newly started, and its response was confirmed. */
  | { readonly state: "verified"; readonly pid: number }
  /** The already-running Gateway was left untouched. */
  | { readonly state: "kept"; readonly pid: number }
  | { readonly state: "off" }
  | { readonly state: "failed" };

export type SetupGatewayFailureKind = "stop" | "install" | "uninstall" | "no-response" | "internal";

export interface SetupGatewayFailure {
  readonly kind: SetupGatewayFailureKind;
  /** One-line cause. */
  readonly detail: string;
  /** The process that did not exit (`kind: "stop"`). */
  readonly pid?: number;
}

/** Facts **re-read** after applying, not the values that were chosen. */
export interface SetupGatewayOutcome {
  readonly mode: RunMode;
  readonly gateway: SetupGatewayState;
  readonly failure?: SetupGatewayFailure;
  readonly gatewayLogPath: string;
  /** Only when a service is registered — boot failures are recorded here. */
  readonly daemonLogPath?: string;
  /**
   * Startup notices for the command to write after the wizard has closed — they arise while the wizard is
   * drawing the screen. Present only when a startup called for one.
   */
  readonly notices?: readonly string[];
}

/** Whether always-on mode can be chosen: it can be registered, or is already registered and kept. */
export function canChooseService(env: Pick<SetupEnvironment, "installed" | "service">): boolean {
  return env.service.available || env.installed;
}

/**
 * The initial value of the run mode question. If already registered, keep it
 * (pressing Enter alone does not change the run mode). Otherwise, recommend
 * always-on only to users who enabled a remote channel: the bot must not go down with the CLI.
 */
export function defaultRunMode(env: Pick<SetupEnvironment, "installed" | "service">, channelEnabled: boolean): RunMode {
  if (env.installed) return "service";
  if (!env.service.available) return "session";
  return channelEnabled ? "service" : "session";
}

/**
 * Whether to ask "restart / keep as is" — only when the run mode is unchanged and the
 * Gateway is running. Changing the run mode already includes stopping in that choice, so it is not asked.
 */
export function needsRestartQuestion(choice: RunMode, env: RunModeApplyState): boolean {
  if (!env.gatewayRunning) return false;
  if (choice === "service") return env.installed && env.service.available;
  return !env.installed;
}

/**
 * Decides what to do from the chosen run mode and the current state. If `restart` is
 * `undefined`, the question was not asked, which is the same as `keep`: it does not
 * ask and does not stop a running Gateway.
 */
export function planRunModeApply(
  choice: RunMode,
  restart: RestartAnswer | undefined,
  state: RunModeApplyState,
): RunModeApplyPlan {
  if (choice === "service") {
    // Environment where registration is impossible — an existing registration is not rewritten either.
    if (!state.service.available) return [];
    if (!state.installed) return state.gatewayRunning ? ["stop", "install", "verify"] : ["install", "verify"];
    if (!state.gatewayRunning) return ["install", "verify"];
    return restart === "restart" ? ["stop", "install", "verify"] : [];
  }
  // Uninstalling also stops the service Gateway.
  if (state.installed) return ["uninstall"];
  // If it is off, do not start it — a session-mode Gateway is started by `sponge chat`.
  if (!state.gatewayRunning) return [];
  return restart === "restart" ? ["stop", "spawn-session", "verify"] : [];
}

/**
 * The choice the wizard passes when applying the run mode.
 * `restart` is set only when the restart question was asked.
 */
export interface RunModeChoice {
  readonly mode: RunMode;
  readonly restart?: RestartAnswer;
}

/**
 * What taking the Gateway down for the owner claim did. Telegram lets one process poll a token, and a running
 * Gateway's polling supervisor takes the token back from the claim within seconds (T-1847), so the claim polls only
 * with the Gateway down.
 */
export type OwnerClaimPause =
  /** Nothing was running: there is nothing to bring back. */
  | { readonly status: "not-running" }
  | { readonly status: "stopped"; readonly pid: number }
  /**
   * The Gateway did not exit, or stopping it failed (then there is no `pid`). The claim must not poll; `detail` is
   * the one-line reason for the screen.
   */
  | { readonly status: "stuck"; readonly pid?: number; readonly detail: string };

/** The wizard's channel to the Gateway and service — the entrypoint injects the real implementation. */
export interface SetupGatewayPort {
  /** Reads the current state. Changes nothing and never throws. */
  probe(): Promise<SetupEnvironment>;
  /** Applies the chosen run mode and returns the re-read facts. Failures are returned as values. */
  apply(choice: RunModeChoice): Promise<SetupGatewayOutcome>;
  /** Stops a running Gateway before the owner claim polls its token. Reads the state now; never throws. */
  pauseForOwnerClaim(): Promise<OwnerClaimPause>;
  /**
   * Brings back the Gateway the last pause stopped, the way it was run (service or session); does nothing when the
   * pause stopped nothing. Never rejects: a failed start leaves its notices for `takeNotices`.
   */
  resumeAfterOwnerClaim(): Promise<void>;
  /**
   * The startup notices of `resumeAfterOwnerClaim`, for the command to write once the wizard has closed — the
   * wizard is drawing the screen when they arise. Taking them empties the list.
   */
  takeNotices(): readonly string[];
}
