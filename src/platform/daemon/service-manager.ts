/**
 * platform/daemon/service-manager.ts
 *
 * Registers, unregisters, starts, and reports status for the Gateway OS service.
 * Writes the service definition file and calls the service manager (launchctl or systemctl).
 * The definition content is produced by core/daemon. The command runner, home directory,
 * platform, and uid are injected, so tests never touch the real launchctl.
 *
 * Error contract: service-manager command failures and I/O failures do not throw; they
 * return `{ ok:false, error }`. An unsupported platform is not an error; it returns a
 * `status: "unsupported"` result.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isNotFound } from "../fs/errors.js";
import { errorMessage } from "../../contracts/errors.js";
import {
  LAUNCHD_LABEL,
  SYSTEMD_UNIT_NAME,
  renderLaunchdPlist,
  renderSystemdUnit,
  type DaemonSpec,
} from "../../core/daemon/service-definition.js";
import { definitionIsCurrent, readDefinitionSpec } from "../../core/daemon/definition-freshness.js";
import { osCommandEnv } from "../config/os-command-env.js";
import { processSearchPath } from "../config/search-path.js";
import { resolveTrustedCommand } from "../process/resolve-command.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { ServiceAvailability } from "../../core/setup/run-mode.js";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Command runner. A non-zero exit resolves with the code; if the command cannot run
 * at all (ENOENT, etc.), it rejects.
 */
export type RunCommand = (cmd: string, args: readonly string[]) => Promise<CommandResult>;

export interface ServiceManagerDeps {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  /** launchd `gui/<uid>` domain. */
  readonly uid: number;
  readonly runCommand: RunCommand;
}

export type DaemonResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export type InstallOutcome =
  | { readonly status: "installed"; readonly definitionPath: string }
  | { readonly status: "unsupported"; readonly platform: string };

export type UninstallOutcome =
  | { readonly status: "removed"; readonly definitionPath: string }
  | { readonly status: "not-installed" }
  | { readonly status: "unsupported"; readonly platform: string };

export type StartOutcome =
  | { readonly status: "started"; readonly definitionPath: string }
  | { readonly status: "not-installed" }
  | { readonly status: "unsupported"; readonly platform: string };

/**
 * `unloaded`: a loaded launchd job with no running process (a respawn held back by ThrottleInterval, or idle)
 * was booted out, so it does not come up later. `none`: nothing to do.
 */
export type StopPendingOutcome = { readonly status: "unloaded"; readonly definitionPath: string } | { readonly status: "none" };

export type StatusOutcome =
  | {
      readonly status: "ok";
      readonly installed: boolean;
      readonly running: boolean;
      readonly pid?: number;
      readonly definitionPath: string;
    }
  | { readonly status: "unsupported"; readonly platform: string };

/**
 * Whether the installed definition file is what install would write today (`core/daemon/definition-freshness`).
 * `unknown` covers no file, an unsupported platform, and a read failure — none of them is "different".
 */
export type DefinitionFreshness = "current" | "stale" | "unknown";

/**
 * The installed definition's contents. `absent`: no file, or a platform without a service. `unreadable`: the file
 * exists but could not be read — which folder it serves is unknown, which is not the same as "another folder's".
 */
export type DefinitionRead =
  | { readonly state: "absent" }
  | { readonly state: "unreadable" }
  | { readonly state: "read"; readonly spec: DaemonSpec; readonly definitionPath: string };

/**
 * How `systemctl --user` finds the user's systemd: the manager's socket below the runtime folder, else the session bus.
 * Without both it cannot connect and no service can be registered. `launchctl` needs no variable.
 */
const SERVICE_MANAGER_ENV_NAMES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

/** The child runs in `/`, so a path among `args` must be absolute. */
export const defaultRunCommand: RunCommand = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(
      resolveTrustedCommand(cmd, processSearchPath()),
      [...args],
      { cwd: "/", env: osCommandEnv(SERVICE_MANAGER_ENV_NAMES), encoding: "utf-8" },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (error as NodeJS.ErrnoException & { code?: string | number }).code;
        if (typeof code === "number") {
          resolve({ code, stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });

function ok<T>(value: T): DaemonResult<T> {
  return { ok: true, value };
}

function fail<T>(error: string): DaemonResult<T> {
  return { ok: false, error };
}

type Backend = "launchd" | "systemd" | "unsupported";

function backendFor(platform: NodeJS.Platform): Backend {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return "unsupported";
}

/** Absolute even for a relative home folder: `launchctl bootstrap` gets it and does not run in this folder. */
export function launchdPlistPath(homeDir: string): string {
  return path.resolve(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitPath(homeDir: string): string {
  return path.join(homeDir, ".config", "systemd", "user", SYSTEMD_UNIT_NAME);
}

/**
 * Runs a command and converts a rejection into a Result error. A non-zero exit is
 * returned as a value (the caller decides).
 */
async function run(deps: ServiceManagerDeps, cmd: string, args: readonly string[]): Promise<DaemonResult<CommandResult>> {
  try {
    return ok(await deps.runCommand(cmd, args));
  } catch (error) {
    return fail(`could not run ${cmd}: ${errorMessage(error)}`);
  }
}

/** A step that must exit with code 0; a non-zero exit becomes an error containing stderr. */
async function runChecked(deps: ServiceManagerDeps, cmd: string, args: readonly string[]): Promise<DaemonResult<CommandResult>> {
  const result = await run(deps, cmd, args);
  if (!result.ok) return result;
  if (result.value.code !== 0) {
    const detail = result.value.stderr.trim() || result.value.stdout.trim() || `exit code ${String(result.value.code)}`;
    return fail(`${cmd} ${args.join(" ")} failed: ${detail}`);
  }
  return result;
}

function guard<T>(action: () => T): DaemonResult<T> {
  try {
    return ok(action());
  } catch (error) {
    return fail(`file operation failed: ${errorMessage(error)}`);
  }
}

function removeIfExists(file: string): boolean {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

// ── launchd ──────────────────────────────────────────────────────────────

/** The `pid = N` line `launchctl print` shows while the job has a process. */
const LAUNCHD_PID_LINE = /^\s*pid = (\d+)\s*$/m;

function launchdTarget(deps: ServiceManagerDeps): string {
  return `gui/${String(deps.uid)}/${LAUNCHD_LABEL}`;
}

async function launchdIsLoaded(deps: ServiceManagerDeps): Promise<DaemonResult<{ loaded: boolean; stdout: string }>> {
  const result = await run(deps, "launchctl", ["print", launchdTarget(deps)]);
  if (!result.ok) return result;
  return ok({ loaded: result.value.code === 0, stdout: result.value.stdout });
}

async function launchdInstall(deps: ServiceManagerDeps, spec: DaemonSpec): Promise<DaemonResult<InstallOutcome>> {
  const plistPath = launchdPlistPath(deps.homeDir);
  const written = guard(() => {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.mkdirSync(path.dirname(spec.logPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(plistPath, renderLaunchdPlist(spec), "utf-8");
  });
  if (!written.ok) return written;

  const loaded = await launchdIsLoaded(deps);
  if (!loaded.ok) return loaded;
  if (loaded.value.loaded) {
    const bootout = await runChecked(deps, "launchctl", ["bootout", launchdTarget(deps)]);
    if (!bootout.ok) return bootout;
  }
  const bootstrap = await runChecked(deps, "launchctl", ["bootstrap", `gui/${String(deps.uid)}`, plistPath]);
  if (!bootstrap.ok) return fail(`${bootstrap.error} (definition file: ${plistPath})`);
  return ok({ status: "installed", definitionPath: plistPath });
}

async function launchdUninstall(deps: ServiceManagerDeps): Promise<DaemonResult<UninstallOutcome>> {
  const plistPath = launchdPlistPath(deps.homeDir);
  const loaded = await launchdIsLoaded(deps);
  if (!loaded.ok) return loaded;
  if (loaded.value.loaded) {
    const bootout = await runChecked(deps, "launchctl", ["bootout", launchdTarget(deps)]);
    if (!bootout.ok) return bootout;
  }
  const removed = guard(() => removeIfExists(plistPath));
  if (!removed.ok) return removed;
  if (!removed.value && !loaded.value.loaded) return ok({ status: "not-installed" });
  return ok({ status: "removed", definitionPath: plistPath });
}

/** Does not rewrite the definition file; "start" must not overwrite the PATH or node path. */
async function launchdStart(deps: ServiceManagerDeps): Promise<DaemonResult<StartOutcome>> {
  const plistPath = launchdPlistPath(deps.homeDir);
  if (!fs.existsSync(plistPath)) return ok({ status: "not-installed" });
  const loaded = await launchdIsLoaded(deps);
  if (!loaded.ok) return loaded;
  const started = loaded.value.loaded
    ? await runChecked(deps, "launchctl", ["kickstart", launchdTarget(deps)])
    : await runChecked(deps, "launchctl", ["bootstrap", `gui/${String(deps.uid)}`, plistPath]);
  if (!started.ok) return started;
  return ok({ status: "started", definitionPath: plistPath });
}

/**
 * Boots out the job only when it is loaded and has no pid. A job with a process is left alone: the label is
 * machine-wide, so a `stop` run against another data folder must not take down the service that is running.
 */
async function launchdStopPending(deps: ServiceManagerDeps): Promise<DaemonResult<StopPendingOutcome>> {
  const loaded = await launchdIsLoaded(deps);
  if (!loaded.ok) return loaded;
  if (!loaded.value.loaded || LAUNCHD_PID_LINE.test(loaded.value.stdout)) return ok({ status: "none" });
  const bootout = await runChecked(deps, "launchctl", ["bootout", launchdTarget(deps)]);
  if (!bootout.ok) return bootout;
  return ok({ status: "unloaded", definitionPath: launchdPlistPath(deps.homeDir) });
}

async function launchdStatus(deps: ServiceManagerDeps): Promise<DaemonResult<StatusOutcome>> {
  const plistPath = launchdPlistPath(deps.homeDir);
  const loaded = await launchdIsLoaded(deps);
  if (!loaded.ok) return loaded;
  const pidMatch = loaded.value.loaded ? LAUNCHD_PID_LINE.exec(loaded.value.stdout) : null;
  const pid = pidMatch?.[1] !== undefined ? Number.parseInt(pidMatch[1], 10) : undefined;
  return ok({
    status: "ok",
    installed: fs.existsSync(plistPath),
    running: pid !== undefined,
    ...(pid !== undefined ? { pid } : {}),
    definitionPath: plistPath,
  });
}

// ── systemd (user) ───────────────────────────────────────────────────────

const SYSTEMCTL_USER = ["--user"] as const;

async function systemctl(deps: ServiceManagerDeps, ...args: string[]): Promise<DaemonResult<CommandResult>> {
  return runChecked(deps, "systemctl", [...SYSTEMCTL_USER, ...args]);
}

async function systemdInstall(deps: ServiceManagerDeps, spec: DaemonSpec): Promise<DaemonResult<InstallOutcome>> {
  const unitPath = systemdUnitPath(deps.homeDir);
  const written = guard(() => {
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.mkdirSync(path.dirname(spec.logPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(unitPath, renderSystemdUnit(spec), "utf-8");
  });
  if (!written.ok) return written;

  for (const args of [["daemon-reload"], ["enable", "--now", SYSTEMD_UNIT_NAME], ["restart", SYSTEMD_UNIT_NAME]]) {
    const step = await systemctl(deps, ...args);
    if (!step.ok) return fail(`${step.error} (definition file: ${unitPath})`);
  }
  return ok({ status: "installed", definitionPath: unitPath });
}

async function systemdUninstall(deps: ServiceManagerDeps): Promise<DaemonResult<UninstallOutcome>> {
  const unitPath = systemdUnitPath(deps.homeDir);
  if (!fs.existsSync(unitPath)) return ok({ status: "not-installed" });
  const disable = await systemctl(deps, "disable", "--now", SYSTEMD_UNIT_NAME);
  if (!disable.ok) return disable;
  const removed = guard(() => removeIfExists(unitPath));
  if (!removed.ok) return removed;
  const reload = await systemctl(deps, "daemon-reload");
  if (!reload.ok) return reload;
  return ok({ status: "removed", definitionPath: unitPath });
}

async function systemdStart(deps: ServiceManagerDeps): Promise<DaemonResult<StartOutcome>> {
  const unitPath = systemdUnitPath(deps.homeDir);
  if (!fs.existsSync(unitPath)) return ok({ status: "not-installed" });
  const started = await systemctl(deps, "start", SYSTEMD_UNIT_NAME);
  if (!started.ok) return started;
  return ok({ status: "started", definitionPath: unitPath });
}

async function systemdStatus(deps: ServiceManagerDeps): Promise<DaemonResult<StatusOutcome>> {
  const unitPath = systemdUnitPath(deps.homeDir);
  const installed = fs.existsSync(unitPath);
  const active = await run(deps, "systemctl", [...SYSTEMCTL_USER, "is-active", SYSTEMD_UNIT_NAME]);
  if (!active.ok) return active;
  const running = active.value.stdout.trim() === "active";
  let pid: number | undefined;
  if (running) {
    const show = await run(deps, "systemctl", [...SYSTEMCTL_USER, "show", "-p", "MainPID", SYSTEMD_UNIT_NAME]);
    if (!show.ok) return show;
    const match = /MainPID=(\d+)/.exec(show.value.stdout);
    const parsed = match?.[1] !== undefined ? Number.parseInt(match[1], 10) : 0;
    if (parsed > 0) pid = parsed;
  }
  return ok({
    status: "ok",
    installed,
    running,
    ...(pid !== undefined ? { pid } : {}),
    definitionPath: unitPath,
  });
}

// ── Public API ─────────────────────────────────────────────────────────

export async function installDaemon(deps: ServiceManagerDeps, spec: DaemonSpec): Promise<DaemonResult<InstallOutcome>> {
  const backend = backendFor(deps.platform);
  if (backend === "launchd") return launchdInstall(deps, spec);
  if (backend === "systemd") return systemdInstall(deps, spec);
  return ok({ status: "unsupported", platform: deps.platform });
}

export async function uninstallDaemon(deps: ServiceManagerDeps): Promise<DaemonResult<UninstallOutcome>> {
  const backend = backendFor(deps.platform);
  if (backend === "launchd") return launchdUninstall(deps);
  if (backend === "systemd") return systemdUninstall(deps);
  return ok({ status: "unsupported", platform: deps.platform });
}

/**
 * Starts a registered service. If the service is not registered, it is not installed
 * and `not-installed` is returned.
 */
export async function startDaemon(deps: ServiceManagerDeps): Promise<DaemonResult<StartOutcome>> {
  const backend = backendFor(deps.platform);
  if (backend === "launchd") return launchdStart(deps);
  if (backend === "systemd") return systemdStart(deps);
  return ok({ status: "unsupported", platform: deps.platform });
}

/**
 * Whether this environment can register a service. Checks without changing any state.
 * macOS always has launchd. On Linux, user systemd must be reachable (`show-environment`
 * exits with 0). The reason it is unreachable is not distinguished.
 */
export async function serviceAvailability(deps: ServiceManagerDeps): Promise<ServiceAvailability> {
  const backend = backendFor(deps.platform);
  if (backend === "launchd") return { available: true };
  if (backend === "unsupported") return { available: false, reason: "unsupported-platform" };
  const probe = await run(deps, "systemctl", [...SYSTEMCTL_USER, "show-environment"]);
  if (probe.ok && probe.value.code === 0) return { available: true };
  return { available: false, reason: "systemd-unreachable" };
}

/**
 * Reads the installed definition and judges it against today's renderer. Never runs a service command.
 * A missing file means session mode and is not reported; any other read failure is logged as a warning
 * (it is not "stale" — the content is unknown).
 */
export function daemonDefinitionFreshness(
  deps: Pick<ServiceManagerDeps, "platform" | "homeDir">,
  logger: Pick<StructuredLogger, "warn">,
): DefinitionFreshness {
  const backend = backendFor(deps.platform);
  if (backend === "unsupported") return "unknown";
  const definitionPath = backend === "launchd" ? launchdPlistPath(deps.homeDir) : systemdUnitPath(deps.homeDir);
  let text: string;
  try {
    text = fs.readFileSync(definitionPath, "utf-8");
  } catch (error) {
    if (!isNotFound(error)) {
      logger.warn("daemon.definition_read_failed", { path: definitionPath, error: errorMessage(error) });
    }
    return "unknown";
  }
  return definitionIsCurrent(backend, text) ? "current" : "stale";
}

/**
 * Reads the installed definition back into spec fields. Never runs a service command. A read failure other than
 * a missing file is logged as a warning, as for the freshness check.
 */
export function readDaemonDefinition(
  deps: Pick<ServiceManagerDeps, "platform" | "homeDir">,
  logger: Pick<StructuredLogger, "warn">,
): DefinitionRead {
  const backend = backendFor(deps.platform);
  if (backend === "unsupported") return { state: "absent" };
  const definitionPath = backend === "launchd" ? launchdPlistPath(deps.homeDir) : systemdUnitPath(deps.homeDir);
  let text: string;
  try {
    text = fs.readFileSync(definitionPath, "utf-8");
  } catch (error) {
    if (isNotFound(error)) return { state: "absent" };
    logger.warn("daemon.definition_read_failed", { path: definitionPath, error: errorMessage(error) });
    return { state: "unreadable" };
  }
  return { state: "read", spec: readDefinitionSpec(backend, text), definitionPath };
}

/**
 * Takes down a service that has no running Gateway but may still bring one up (launchd only — systemd's
 * `RestartSec=5` stays inside the normal startup wait, so it has no such pending start to cancel).
 */
export async function stopPendingDaemon(deps: ServiceManagerDeps): Promise<DaemonResult<StopPendingOutcome>> {
  if (backendFor(deps.platform) === "launchd") return launchdStopPending(deps);
  return ok({ status: "none" });
}

export async function daemonStatus(deps: ServiceManagerDeps): Promise<DaemonResult<StatusOutcome>> {
  const backend = backendFor(deps.platform);
  if (backend === "launchd") return launchdStatus(deps);
  if (backend === "systemd") return systemdStatus(deps);
  return ok({ status: "unsupported", platform: deps.platform });
}
