/**
 * `sponge gateway status|start|stop|restart|install|uninstall` — manages the Gateway process
 * and its OS service registration.
 *
 * There are two run modes: if a service definition file exists, the **always-on mode** applies
 * (launchd or systemd user starts the Gateway); otherwise the **session mode** applies
 * (`sponge chat` or `gateway start` starts it). The mode is derived from registration, not a config key.
 *
 * Pure logic (argument parsing, decisions, output) is tested with injected dependencies.
 * `runGatewayCommand` assembles the real ones.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LAUNCHD_LABEL, launchdRespawnDelayMs, pickDaemonEnv, type DaemonSpec } from "../../../core/daemon/service-definition.js";
import { macProtectedFolderOf } from "../../../core/daemon/protected-folder.js";
import {
  classifyGatewayPresence,
  type GatewayPresence,
  type ResponseObservation,
} from "../../../core/gateway/presence.js";
import {
  GATEWAY_POLL_INTERVAL_MS,
  GATEWAY_UP_TIMEOUT_MS,
  nextEnsureStep,
  upLimitMs,
  type EnsureStep,
} from "../../../core/gateway/ensure-policy.js";
import { decideIncompatible, type IncompatibleVerdict } from "../../../core/gateway/incompatible-policy.js";
import { SHUTDOWN_DEADLINE_MS } from "../../../core/gateway/shutdown-deadline.js";
import type { GatewayActivity } from "../../../contracts/gateway/protocol-mismatch.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../../contracts/gateway/frames.js";
import { SPONGE_VERSION } from "../../../contracts/gateway/client-hello.js";
import { isSameBuild } from "../../../core/gateway/build-identity.js";
import { packageRootOf, readBuildIdentity } from "../../../platform/identity/build-identity.js";
import type { RunMode, ServiceAvailability } from "../../../core/setup/run-mode.js";
import {
  parseGatewayStatus,
  type GatewayStatusPayload,
  type KeepAliveReason,
  type SystemJobStatus,
} from "../../../contracts/gateway/payloads.js";
import { SYSTEM_JOB_FAILURE_ALERT_THRESHOLD } from "../../../core/system-jobs/status.js";
import { GatewayProtocolMismatchError, gatewayOneShotRequest } from "../../../adapters/channels/cli/gateway-rpc.js";
import {
  CHARACTER_MIN_COLUMNS,
  SMALL_SCREENS,
  ansiName,
  ansiRowsBeside,
  canShowCharacter,
  fitsBesideCharacter,
  smallCharacter,
} from "../../../adapters/channels/cli/character-art.js";
import {
  getDefaultCliLogPath,
  getDefaultConfigPath,
  getDefaultGatewayBootLogPath,
  getDefaultGatewayLogPath,
  getDefaultGatewayPidPath,
  resolveDataDir,
} from "../../../platform/config/default-paths.js";
import { dataLayout } from "../../../core/config/data-layout.js";
import { corruptConfigNotice } from "../../../platform/config/config-file.js";
import { readGatewayProcess, stopGateway, type GatewayProcess, type StopGatewayResult } from "../../../platform/gateway/control.js";
import { GatewayPidFileUnreadableError } from "../../../platform/gateway/pid-file.js";
import { isReadRefused } from "../../../platform/fs/errors.js";
import {
  daemonDefinitionFreshness,
  readDaemonDefinition,
  daemonStatus,
  defaultRunCommand,
  installDaemon,
  serviceAvailability,
  startDaemon,
  stopPendingDaemon,
  uninstallDaemon,
  type DaemonResult,
  type DefinitionFreshness,
  type DefinitionRead,
  type InstallOutcome,
  type ServiceManagerDeps,
  type StartOutcome,
  type StatusOutcome,
  type StopPendingOutcome,
  type UninstallOutcome,
} from "../../../platform/daemon/service-manager.js";
import {
  gatewayPort,
  isPortOpen,
  readBootLogTail,
  spawnDetachedGateway,
  waitForPort,
  waitForProcessExit,
  type SpawnedGateway,
} from "./gateway-process.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { spongeText, type SpongeText } from "../sponge-text.js";
import { errorMessage } from "../../../contracts/errors.js";
import { SinkStructuredLogger, type StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { FileLogSink } from "../../../platform/observability/file-log-sink.js";
import { StderrLogSink } from "../../../platform/observability/stderr-log-sink.js";

type GatewayText = SpongeText["gateway"];

// The startup waiting limits are startup policy and live with it (`core/gateway/ensure-policy.ts`).
/** Time the CLI allows past the Gateway's own shutdown deadline for the process to exit. */
export const GATEWAY_STOP_MARGIN_MS = 2_000;
/** Upper bound for confirming shutdown — the Gateway shutdown deadline plus the margin. */
export const GATEWAY_STOP_TIMEOUT_MS = SHUTDOWN_DEADLINE_MS + GATEWAY_STOP_MARGIN_MS;
/** Upper bound for a `status` RPC response. */
export const STATUS_RPC_TIMEOUT_MS = 3_000;

/**
 * Result of sending the `status` RPC. `incompatible` is a Gateway of another build: it refused this CLI's
 * protocol (`gatewayProtocol`, and `activity` from builds that report it), it answered with a `status`
 * this CLI cannot parse (nothing known), or its `status` names another build identity (its `pid` and `activity`).
 */
export type GatewayStatusQuery =
  | { readonly kind: "ok"; readonly status: GatewayStatusPayload }
  | {
      readonly kind: "incompatible";
      readonly gatewayProtocol?: number;
      readonly activity?: GatewayActivity;
      readonly pid?: number;
    }
  | { readonly kind: "unreachable" };

export interface GatewayCommandManager {
  install(spec: DaemonSpec): Promise<DaemonResult<InstallOutcome>>;
  uninstall(): Promise<DaemonResult<UninstallOutcome>>;
  status(): Promise<DaemonResult<StatusOutcome>>;
  start(): Promise<DaemonResult<StartOutcome>>;
  /**
   * Takes down a loaded service that has no running Gateway, so a start it still holds back does not come up
   * after `stop`. Missing means nothing to take down.
   */
  stopPending?(): Promise<DaemonResult<StopPendingOutcome>>;
  /** Whether a service can be registered in this environment. Does not change any state. */
  availability(): Promise<ServiceAvailability>;
  /** Whether the installed definition file is what `install` would write today. Read only by `status`. */
  definitionFreshness(): DefinitionFreshness;
  /**
   * The installed definition's contents, to tell which data folder and port it serves. Missing reads as
   * `unreadable`: the folder is unknown, so the run mode stays what the file's presence says.
   */
  definition?(): DefinitionRead;
}

/** Load average over 1, 5 and 15 minutes, with the CPU count to read it against. */
export interface LoadSample {
  readonly one: number;
  readonly five: number;
  readonly fifteen: number;
  readonly cpus: number;
}

/** The two things of a terminal stream the character needs: its width and its color depth. */
export interface StatusScreen {
  readonly columns?: number;
  readonly getColorDepth?: () => number;
}

export interface GatewayCommandDeps {
  readonly manager: GatewayCommandManager;
  readonly platform: NodeJS.Platform;
  /** Shell environment. Only allowlisted keys are copied into the spec. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly nodePath: string;
  /** The installed `bin/sponge.js`, which the service definition runs. */
  readonly spongeBinPath: string;
  readonly gatewayLogPath: string;
  /** Whether the Gateway is running, based on the pid file. */
  readonly readProcess: () => GatewayProcess;
  /** Sends SIGTERM to the process the pid file points to. */
  readonly stopProcess: () => StopGatewayResult;
  readonly queryStatus: () => Promise<GatewayStatusQuery>;
  /** Whether the port is open. Does not tell who opened it. */
  readonly isPortOpen: () => Promise<boolean>;
  /**
   * Starts the Gateway in session mode, detached from the terminal. If a handle is returned,
   * early exit is detected and cleaned up on failure.
   */
  readonly spawnDetached: () => SpawnedGateway | void;
  /** File that keeps the output of a session-mode start. */
  readonly bootLogPath: string;
  /** Last lines of the boot log. Empty array if it is missing or unreadable. */
  readonly readBootLogTail: () => string[];
  /**
   * Latest sign of the previous Gateway start in ms since the epoch — the later mtime of the pid file and the
   * service boot log, undefined if neither exists. Sizes launchd's respawn delay; missing means unknown.
   */
  readonly lastGatewayStartMs?: () => number | undefined;
  /** Size of `gatewayLogPath` in bytes, 0 if missing — compared before and after a start (T-204). */
  readonly gatewayLogSize: () => number;
  /** The machine's load right now. Undefined where the OS does not report it (Windows). */
  readonly loadAverage: () => LoadSample | undefined;
  readonly waitUntilUp: (timeoutMs: number) => Promise<boolean>;
  readonly waitUntilStopped: (pid: number, timeoutMs: number) => Promise<boolean>;
  /** One line saying the config file is corrupt and the Gateway starts ignoring it. Undefined if healthy. */
  readonly corruptConfigNotice: () => Promise<string | undefined>;
  /** Clock for response checks. Tests inject it. Defaults to the real clock. */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly stdout: (text: string) => void;
  /** What the terminal behind `stdout` can show; a pipe answers neither. Decides the character of `status`. */
  readonly screen: StatusScreen;
  readonly stderr: (text: string) => void;
  /** Copy of the `sponge` command in the display language settled at process start. */
  readonly text: SpongeText;
}

export function dataDirOf(env: Readonly<Record<string, string | undefined>>, homeDir: string): string {
  return resolveDataDir(env, homeDir);
}

/**
 * Copies only the allowlisted env vars into the spec (`pickDaemonEnv`). API keys and tokens are never included.
 * The service manager does not know which folder the command was typed in, so a relative `SPONGE_DATA_DIR` is
 * written as an absolute path, in the env value and in every path derived from it. An empty value is not a path
 * and is left alone.
 */
export function buildDaemonSpec(deps: Pick<GatewayCommandDeps, "env" | "homeDir" | "nodePath" | "spongeBinPath">): DaemonSpec {
  const given = dataDirOf(deps.env, deps.homeDir);
  const dataDir = given === "" || path.isAbsolute(given) ? given : path.resolve(given);
  const env = pickDaemonEnv(deps.env);
  if (env["SPONGE_DATA_DIR"] !== undefined) env["SPONGE_DATA_DIR"] = dataDir;
  return {
    label: LAUNCHD_LABEL,
    nodePath: deps.nodePath,
    entryPath: deps.spongeBinPath,
    workingDir: dataDir,
    env,
    logPath: dataLayout(dataDir).daemonLogFile,
  };
}

/**
 * A possible cause for a registered service that does not respond: on macOS, a service running from
 * a privacy-protected folder waits on a permission prompt nobody sees. Undefined on other platforms
 * and outside those folders. Asked only **after** the response check failed — the same install works
 * for a user who granted access, so the path alone is not a reason to warn. `gateway install` and
 * `sponge setup` share this line.
 */
export function protectedFolderHint(
  deps: Pick<GatewayCommandDeps, "platform" | "env" | "homeDir" | "nodePath" | "spongeBinPath" | "text">,
): string | undefined {
  if (deps.platform !== "darwin") return undefined;
  const spec = buildDaemonSpec(deps);
  const folder = macProtectedFolderOf([spec.nodePath, spec.entryPath, spec.workingDir], deps.homeDir);
  return folder === undefined ? undefined : deps.text.gateway.protectedFolderHint(folder);
}

// ── Run mode and wording (shared with sponge chat) ───────────────

/**
 * If a service definition file for **this** data folder and port exists, the mode is service. It is judged by the
 * file, not by whether the service is loaded: a leftover file starts the Gateway again at the next login. Lookup
 * failures and unsupported platforms read as session mode.
 *
 * The definition path is one per account (fixed label), so the file may serve another data folder or port — a
 * test setup with `SPONGE_DATA_DIR`, or a second checkout. Starting that service brings up the other folder's
 * Gateway while this command waits on its own port and reports a start failure (T-1890), so such a definition
 * reads as session mode here. Which folder and port it serves is worked out from its own environment by the same
 * rules the Gateway uses. A definition that cannot be read keeps service mode: the folder is unknown, and a
 * session Gateway started next to this folder's real service would hold the port and make the service fail.
 *
 * `servicePid` is the main process of this folder's service while it runs: the wrapper around the Gateway, or the
 * Gateway itself for a definition written before the wrapper.
 */
export async function resolveRunMode(
  deps: Pick<GatewayCommandDeps, "manager" | "env" | "homeDir">,
): Promise<{ mode: RunMode; definitionPath?: string; servicePid?: number }> {
  const result = await deps.manager.status();
  if (!(result.ok && result.value.status === "ok" && result.value.installed)) return { mode: "session" };
  const owner = serviceDefinitionOwner(deps);
  if (owner.kind === "read" && !(owner.sameDataDir && owner.port === gatewayPort(deps.env))) return { mode: "session" };
  const { definitionPath, pid } = result.value;
  return { mode: "service", definitionPath, ...(pid !== undefined ? { servicePid: pid } : {}) };
}

/**
 * Which data folder and port the installed service definition serves, worked out from the definition's own
 * environment by the rules the Gateway uses (`resolveDataDir`, `gatewayPort`). `unknown`: no definition, or one
 * that could not be read — which folder it serves is not known, and that is no evidence it is another folder's.
 *
 * Two readers ask different questions of the same answer. The run mode needs both folder and port to match (a
 * service on another port does not answer this command, T-1890). Registration guards only the folder (T-1892):
 * the folder holds the service's data, and re-running `install` after changing `PORT` is the documented way to
 * move this folder's service to a new port.
 */
export type ServiceDefinitionOwner =
  | { readonly kind: "unknown" }
  | {
      readonly kind: "read";
      readonly sameDataDir: boolean;
      readonly dataDir: string;
      readonly port: number;
      readonly definitionPath: string;
    };

export function serviceDefinitionOwner(deps: Pick<GatewayCommandDeps, "manager" | "env" | "homeDir">): ServiceDefinitionOwner {
  const read = deps.manager.definition?.() ?? { state: "unreadable" };
  if (read.state !== "read") return { kind: "unknown" };
  const dataDir = path.resolve(dataDirOf(read.spec.env, deps.homeDir));
  return {
    kind: "read",
    sameDataDir: dataDir === path.resolve(dataDirOf(deps.env, deps.homeDir)),
    dataDir,
    port: gatewayPort(read.spec.env),
    definitionPath: read.definitionPath,
  };
}

/** A registered service that serves another data folder: `install`/`uninstall` leave it alone unless forced. */
export interface ForeignServiceDefinition {
  readonly dataDir: string;
  readonly port: number;
  readonly definitionPath: string;
}

/**
 * The service definition path is one per account, so registering or removing here would take down and rewrite
 * the service another data folder relies on (T-1892). Undefined when the definition is this folder's, absent, or
 * unreadable.
 */
export function foreignServiceDefinition(
  deps: Pick<GatewayCommandDeps, "manager" | "env" | "homeDir">,
): ForeignServiceDefinition | undefined {
  const owner = serviceDefinitionOwner(deps);
  if (owner.kind !== "read" || owner.sameDataDir) return undefined;
  return { dataDir: owner.dataDir, port: owner.port, definitionPath: owner.definitionPath };
}

export function runModeLabel(text: GatewayText, mode: RunMode): string {
  return text.runMode[mode];
}

function describeReason(text: GatewayText, reason: KeepAliveReason): string {
  switch (reason.kind) {
    case "service":
      return text.reason.service;
    case "telegram":
      return text.reason.telegram;
    case "cron":
      return text.reason.cron(reason.jobs);
    case "run":
      return text.reason.run(reason.runs);
    case "maintenance":
      return text.reason.maintenance(reason.jobs);
  }
}

export function formatKeepAliveReasons(text: GatewayText, reasons: readonly KeepAliveReason[]): string {
  return reasons.map((reason) => describeReason(text, reason)).join(" · ");
}

/** `MM-DD HH:mm` in the machine's local time — the same zone system job schedules run in. */
function shortLocalTime(isoTime: string): string {
  const date = new Date(isoTime);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * One line per system job, folding its scopes: how many projects, the latest success, the earliest next
 * run ("now" when already due), whether any scope is running, and the projects on a failure streak. The
 * full per-project data stays in the `status` RPC; a line per project would grow with every project.
 */
export function formatSystemJobLines(text: GatewayText, jobs: readonly SystemJobStatus[], nowMs: number): string[] {
  const t = text.status;
  const byJob = new Map<string, SystemJobStatus[]>();
  for (const line of jobs) byJob.set(line.job, [...(byJob.get(line.job) ?? []), line]);
  const lines: string[] = [];
  for (const [job, scopes] of byJob) {
    const projects = scopes.filter((scope) => scope.projectId !== undefined);
    const last = scopes.map((scope) => scope.lastRunAt).filter((at): at is string => at !== undefined).sort().at(-1);
    const nexts = scopes.map((scope) => scope.nextRunAt).filter((at): at is string => at !== undefined).sort();
    const next = nexts[0];
    const failing = scopes.filter((scope) => scope.consecutiveFailures >= SYSTEM_JOB_FAILURE_ALERT_THRESHOLD);
    lines.push(
      t.systemJob(
        job,
        projects.length > 0 ? t.systemJobProjects(projects.length) : t.systemJobGlobal,
        last === undefined ? t.systemJobNever : shortLocalTime(last),
        next === undefined ? t.systemJobNever : Date.parse(next) <= nowMs ? t.systemJobNow : shortLocalTime(next),
        scopes.some((scope) => scope.running) ? t.systemJobRunning : "",
        failing.length > 0
          ? t.systemJobFailing(
              failing.map((scope) => t.systemJobFailingEntry(scope.projectId ?? t.systemJobGlobal, scope.consecutiveFailures)).join(", "),
            )
          : "",
      ),
    );
  }
  return lines;
}

/** One line `sponge chat` prints before it shows the CLI screen. */
export function formatChatStartLine(
  text: GatewayText,
  event: "connected" | "service-started" | "session-started",
  mode: RunMode,
): string {
  const label = runModeLabel(text, mode);
  if (event === "connected") return text.chatStart.connected(label);
  if (event === "service-started") return text.chatStart.serviceStarted(label);
  return text.chatStart.sessionStarted(label);
}

/**
 * One warning line per channel whose polling is `failed` or `restarting`, from the `channels` value the Gateway's
 * `status` carries (the same value `health` reports). Shared by `gateway status` and `sponge chat`, so both
 * judge and word it identically. Other states (starting, running, stopped) and an absent value give no line.
 */
export function formatChannelPollingWarnings(
  text: GatewayText,
  channels: GatewayStatusPayload["channels"],
  logPath: string,
): string[] {
  const lines: string[] = [];
  for (const [name, health] of Object.entries(channels ?? {})) {
    if (health.polling === "failed") lines.push(text.status.pollingFailed(name, logPath));
    else if (health.polling === "restarting") lines.push(text.status.pollingRestarting(name, logPath));
  }
  return lines;
}

/**
 * The warning line for an unreadable project list (T-1520), from the `status` value; none when the field is absent.
 * Shared by `gateway status` and `sponge chat` — the owner notice only reaches channels that take one (Telegram),
 * so a CLI-only owner learns it here. The path is this CLI's data folder, the one whose Gateway answered.
 */
export function formatProjectRegistryWarning(
  text: GatewayText,
  status: Pick<GatewayStatusPayload, "projectRegistryUnreadable">,
  deps: Pick<GatewayCommandDeps, "env" | "homeDir">,
): string[] {
  if (status.projectRegistryUnreadable !== true) return [];
  return [text.status.projectRegistryUnreadable(dataLayout(dataDirOf(deps.env, deps.homeDir)).projectRegistryFile)];
}

/**
 * The warning for files kept read-only because of their format (T-1760), from the `status` value; none when the
 * field is absent. Shared by `gateway status` and `sponge chat`, and worded like the Gateway's start notice, which
 * only reaches channels that take one (Telegram). One entry, of several lines: the groups and their paths.
 */
export function formatNewerFormatWarning(
  text: GatewayText,
  status: Pick<GatewayStatusPayload, "newerFormatFiles">,
): string[] {
  if (status.newerFormatFiles === undefined) return [];
  return [
    text.status.newerFormatFiles(
      status.newerFormatFiles.map(({ path, kind, consequence }) => ({
        path,
        newer: { kind },
        ...(consequence !== undefined ? { consequence } : {}),
      })),
    ),
  ];
}

/**
 * The warning lines for lost conversation-record and session-store writes (T-1544) and auth profile state writes
 * (T-1582), one per field present in the `status` value; none when all are absent (nothing lost, or an older Gateway). Shared by `gateway status` and
 * `sponge chat`, like the project-list line. The log path is where the warn lines name each failed file.
 */
export function formatStoreWriteErrorWarnings(
  text: GatewayText,
  status: Pick<GatewayStatusPayload, "transcriptWriteErrors" | "sessionStoreWriteErrors" | "profileStoreWriteErrors">,
  logPath: string,
): string[] {
  const lines: string[] = [];
  if (status.transcriptWriteErrors !== undefined && status.transcriptWriteErrors > 0) {
    lines.push(text.status.transcriptWriteErrors(status.transcriptWriteErrors, logPath));
  }
  if (status.sessionStoreWriteErrors !== undefined && status.sessionStoreWriteErrors > 0) {
    lines.push(text.status.sessionStoreWriteErrors(status.sessionStoreWriteErrors, logPath));
  }
  if (status.profileStoreWriteErrors !== undefined && status.profileStoreWriteErrors > 0) {
    lines.push(text.status.profileStoreWriteErrors(status.profileStoreWriteErrors, logPath));
  }
  return lines;
}

/**
 * The health lines of a Gateway that sends `notices` (T-1824): its status board's lines, as worded by the Gateway,
 * in its order — `undefined` for a Gateway older than the field, whose health fields the formatters above read one by
 * one. Shared by `gateway status` and `sponge chat`. With `notices` those fields are not read again: they carry the
 * same notices for older CLIs, so reading both would print each twice.
 */
export function formatStatusNotices(status: Pick<GatewayStatusPayload, "notices">): string[] | undefined {
  return status.notices?.map((notice) => notice.text);
}

/**
 * One line `sponge chat` prints after it exits: whether the Gateway shut down, and if it stayed, why.
 * No response is read as shut down. A response with an empty reason does **not** mean shut down:
 * a CLI attached from another window keeps the Gateway running (the status response does not
 * include the attached CLI count). If no CLI is attached, the Gateway exits soon by itself.
 */
export function formatChatExitLine(text: GatewayText, query: GatewayStatusQuery): string {
  if (query.kind === "incompatible") return text.incompatible.chatExit;
  if (query.kind === "unreachable") return text.chatExit.stopped;
  if (query.status.keepAlive.length === 0) return text.chatExit.noReason;
  const { pid, keepAlive } = query.status;
  return text.chatExit.staying(pid, formatKeepAliveReasons(text, keepAlive));
}

/**
 * Sends a `status` RPC to the running Gateway. Does not throw.
 * `localBuild` is this CLI's build identity: a readable `status` whose `build` differs is another build (T-1734).
 * When either identity is unknown (undefined, or no `build`), nothing is compared and only the protocol number decides
 * (`isSameBuild`).
 */
export async function queryGatewayStatus(
  url: string,
  request: typeof gatewayOneShotRequest = gatewayOneShotRequest,
  localBuild?: string,
): Promise<GatewayStatusQuery> {
  let payload: Record<string, unknown>;
  try {
    // Probe connection: its disconnect does not trigger the Gateway's idle decision.
    payload = await request(url, "status", {}, { timeoutMs: STATUS_RPC_TIMEOUT_MS, probe: true });
  } catch (error) {
    // A protocol refusal is a Gateway of another build. Refusal of the socket, timeout and any other
    // handshake failure all mean "cannot ask right now"; that cause is not split.
    if (error instanceof GatewayProtocolMismatchError) {
      return {
        kind: "incompatible",
        gatewayProtocol: error.gatewayProtocol,
        ...(error.activity !== undefined ? { activity: error.activity } : {}),
      };
    }
    return { kind: "unreachable" };
  }
  const status = parseGatewayStatus(payload);
  // Same protocol but an unreadable `status`: a build from before the wire fingerprint guarded the number.
  if (!status) return { kind: "incompatible" };
  if (!isSameBuild(localBuild, status.build)) {
    return { kind: "incompatible", pid: status.pid, ...(status.activity !== undefined ? { activity: status.activity } : {}) };
  }
  return { kind: "ok", status };
}

// ── Subcommands ──────────────────────────────────────────────────────

/** The one flag `install`/`uninstall` read; other arguments are ignored as before. */
const FORCE_FLAG = "--force";

/**
 * The answer when the pid file may not be read: this process cannot observe the Gateway — in a session's sealed
 * shell the port is blocked too (T-1949). Say so instead of guessing: "not running" would be false mid-conversation.
 * Shared by every command that reads or stops the Gateway through the pid file (`gateway …`, `sponge setup`,
 * `sponge chat`, `sponge project new`).
 */
export function formatUnobservable(text: GatewayText, error: GatewayPidFileUnreadableError): string {
  return `${text.status.unobservable(error.pidPath, error.code)}\n${text.status.unobservableHint}\n`;
}

/** @returns Process exit code */
export async function handleGatewayCommand(args: readonly string[], deps: GatewayCommandDeps): Promise<number> {
  try {
    return await runSubcommand(args, deps);
  } catch (error) {
    if (!(error instanceof GatewayPidFileUnreadableError)) throw error;
    deps.stdout(formatUnobservable(deps.text.gateway, error));
    return 1;
  }
}

async function runSubcommand(args: readonly string[], deps: GatewayCommandDeps): Promise<number> {
  const [sub] = args;
  if (sub === "status") return handleStatus(deps);
  if (sub === "start") return handleStart(deps);
  if (sub === "stop") return handleStop(deps);
  if (sub === "restart") return handleRestart(deps);
  const options: ServiceChangeOptions = { force: args.slice(1).includes(FORCE_FLAG) };
  if (sub === "install") return handleInstall(deps, options);
  if (sub === "uninstall") return handleUninstall(deps, options);

  if (sub !== undefined) deps.stderr(deps.text.gateway.unknownSubcommand(sub));
  deps.stderr(deps.text.gateway.usage);
  return 1;
}

async function handleStatus(deps: GatewayCommandDeps): Promise<number> {
  const { mode, definitionPath } = await resolveRunMode(deps);
  const gatewayText = deps.text.gateway;
  const text = gatewayText.status;
  const { presence, query, proc } = await observeGatewayDetailed(deps);
  const port = String(gatewayPort(deps.env));
  const lines: string[] = [];
  // The lines that may stand beside the face, each with how it reads there (without the indent or the headline prefix).
  const beside = new Map<string, string>();
  const main = (line: string, form: string = line.trimStart()): void => {
    lines.push(line);
    beside.set(line, form);
  };
  if (!proc.running) {
    const label = runModeLabel(gatewayText, mode);
    main(text.notRunning(label), text.notRunningState(label));
    if (presence.state === "foreign") {
      lines.push(text.foreignOnPort(port, presence.pid));
    } else if (presence.state === "incompatible") {
      lines.push(...incompatibleLines(deps, presence.gatewayProtocol, decideIncompatible(presence), "status"));
    } else if (presence.state === "port-taken") {
      lines.push(text.portTaken(port));
    }
  } else {
    const label = runModeLabel(gatewayText, mode);
    main(text.running(proc.pid, label), text.runningState(proc.pid, label));
    if (presence.state === "foreign") {
      // The responder is not this process. Another Gateway's keep-alive reasons are not shown as this one's.
      lines.push(text.reasonsUnavailable);
      lines.push(text.responderIsForeign(port, presence.pid));
    } else if (presence.state === "incompatible") {
      lines.push(...incompatibleLines(deps, presence.gatewayProtocol, decideIncompatible(presence), "status"));
    } else if (query.kind !== "ok") {
      main(text.reasonsUnavailable);
    } else if (query.status.keepAlive.length === 0) {
      main(text.reasonsNone);
    } else {
      main(text.reasons(formatKeepAliveReasons(gatewayText, query.status.keepAlive)));
    }
    if (presence.state === "running" && query.kind === "ok" && query.status.systemJobs) {
      lines.push(...formatSystemJobLines(gatewayText, query.status.systemJobs, Date.now()));
    }
    // Definition file exists but no service marker here: started directly, or an older definition.
    if (mode === "service" && presence.state === "running" && query.kind === "ok" && !query.status.keepAlive.some((r) => r.kind === "service")) {
      lines.push(text.notServiceStarted);
    }
  }
  // A Gateway that sends `notices` words every health line itself (T-1824), the log's count included.
  const notices = proc.running && presence.state === "running" && query.kind === "ok" ? formatStatusNotices(query.status) : undefined;
  // Logging is fail-soft, so a growing count is the only sign gateway.log stopped. Nothing at 0.
  const logWriteErrors =
    proc.running && presence.state === "running" && query.kind === "ok" && notices === undefined ? query.status.logWriteErrors : undefined;
  if (logWriteErrors !== undefined && logWriteErrors > 0) lines.push(text.logWriteErrors(logWriteErrors, deps.gatewayLogPath));
  if (proc.running && presence.state === "running" && query.kind === "ok") {
    lines.push(...formatChannelPollingWarnings(gatewayText, query.status.channels, deps.gatewayLogPath));
    if (notices !== undefined) {
      lines.push(...notices);
    } else {
      lines.push(...formatProjectRegistryWarning(gatewayText, query.status, deps));
      lines.push(...formatNewerFormatWarning(gatewayText, query.status));
      lines.push(...formatStoreWriteErrorWarnings(gatewayText, query.status, deps.gatewayLogPath));
    }
  }
  const corruptConfig = await deps.corruptConfigNotice();
  if (corruptConfig !== undefined) lines.push(`  ⚠ ${corruptConfig}`);
  // The one place that tells why this folder is not in always-on mode: the account's single service serves another
  // data folder (T-1911). `sponge chat` stays silent on purpose.
  const foreign = foreignServiceDefinition(deps);
  if (foreign !== undefined) lines.push(text.foreignService(foreign.dataDir, foreign.definitionPath));
  if (mode === "service" && definitionPath !== undefined) {
    // Shown whether or not the Gateway answers: an old definition hurts most when a config error keeps
    // the Gateway from starting and the OS respawns it without the current restart policy.
    if (deps.manager.definitionFreshness() === "stale") lines.push(text.definitionStale(definitionPath));
    lines.push(text.definition(definitionPath));
    lines.push(text.bootLog(daemonLogPathOf(deps)));
  }
  lines.push(text.log(deps.gatewayLogPath));
  main(proc.running ? text.howToStop : text.howToStart);
  const face = statusFace(proc.running, presence, mode);
  deps.stdout(`${withCharacter(face, deps.screen, lines, beside).join("\n")}\n`);
  return 0;
}

/**
 * The face for what `status` found, from distinctions it already has. None where the Gateway is neither clearly
 * up nor clearly down (another build, no answer, another process on the port) — a face there would claim one.
 */
function statusFace(processRunning: boolean, presence: GatewayPresence, mode: RunMode): keyof typeof SMALL_SCREENS | undefined {
  if (processRunning) return presence.state === "running" ? "idle" : undefined;
  if (presence.state !== "off") return undefined;
  return mode === "service" ? "off" : "sleeping";
}

/** The name on the first row beside the face. A command name, so the same in every language. */
const STATUS_NAME = "🧽 sponge gateway";

/**
 * `lines` with the character drawn: the name and the main lines that fit move beside it (each only there), and the
 * rest follow below a blank line in their order. Unchanged where the character cannot be shown.
 */
function withCharacter(
  face: keyof typeof SMALL_SCREENS | undefined,
  screen: StatusScreen,
  lines: readonly string[],
  beside: ReadonlyMap<string, string>,
): readonly string[] {
  const columns = screen.columns ?? 0;
  if (face === undefined || !canShowCharacter(screen) || columns < CHARACTER_MIN_COLUMNS) return lines;
  const grid = smallCharacter(SMALL_SCREENS[face]);
  const texts = [ansiName(STATUS_NAME)];
  const below: string[] = [];
  for (const line of lines) {
    const form = beside.get(line);
    if (form !== undefined && fitsBesideCharacter(grid, form, columns)) texts.push(form);
    else below.push(line);
  }
  return [...ansiRowsBeside(grid, screen.getColorDepth?.() ?? 1, texts), "", ...below];
}

// ── Actions — return values, no output (shared with setup) ─

export type StopGatewayStep =
  | { readonly status: "not-running" }
  | { readonly status: "stopped"; readonly pid: number }
  /** SIGTERM was sent, but the process did not exit within the limit. */
  | { readonly status: "stuck"; readonly pid: number };

/** If running, stops it and confirms it has exited. */
export async function stopRunningGateway(
  deps: Pick<GatewayCommandDeps, "stopProcess" | "waitUntilStopped">,
): Promise<StopGatewayStep> {
  const result = deps.stopProcess();
  if (!result.ok) return { status: "not-running" };
  if (!(await deps.waitUntilStopped(result.pid, GATEWAY_STOP_TIMEOUT_MS))) return { status: "stuck", pid: result.pid };
  return { status: "stopped", pid: result.pid };
}

/**
 * `stopRunningGateway` for a stop that a start may follow. In always-on mode the service's wrapper ends just after the
 * Gateway, and a service start asked for while it is still there does nothing and reports success (`launchctl
 * kickstart`, `systemctl start`), so the wrapper is waited for too. Registering again needs no such wait: it takes the
 * whole service down itself.
 *
 * The wrapper's pid is read before the signal: afterwards the service manager may already name another process. A
 * wrapper that outlives the limit is not reported as `stuck`: the Gateway did exit, and whatever starts next answers for
 * itself.
 */
export async function stopGatewayForRestart(
  deps: Pick<GatewayCommandDeps, "stopProcess" | "waitUntilStopped" | "manager" | "env" | "homeDir">,
): Promise<StopGatewayStep> {
  const { servicePid } = await resolveRunMode(deps);
  const stopped = await stopRunningGateway(deps);
  if (stopped.status === "stopped" && servicePid !== undefined && servicePid !== stopped.pid) {
    await deps.waitUntilStopped(servicePid, GATEWAY_STOP_TIMEOUT_MS);
  }
  return stopped;
}

// ── Decision — the Gateway up check is made in this one place ──────

function daemonLogPathOf(deps: Pick<GatewayCommandDeps, "env" | "homeDir">): string {
  return dataLayout(dataDirOf(deps.env, deps.homeDir)).daemonLogFile;
}

type ObserveDeps = Pick<GatewayCommandDeps, "readProcess" | "isPortOpen" | "queryStatus">;

/**
 * Combines three observations (the process from the pid file, the port, and the `status` response)
 * into a decision. Changes nothing (cleaning up a pid file that points to a dead process is done by
 * `readProcess`). If the port is closed, no RPC is sent.
 */
export async function observeGatewayDetailed(
  deps: ObserveDeps,
): Promise<{ presence: GatewayPresence; query: GatewayStatusQuery; proc: GatewayProcess }> {
  const portOpen = await deps.isPortOpen();
  const query: GatewayStatusQuery = portOpen ? await deps.queryStatus() : { kind: "unreachable" };
  // Read the pid file **after the response**: the Gateway writes it before answering, so it exists by then.
  // Reading it first would misread a Gateway that just started as a foreign one.
  const proc = deps.readProcess();
  const response: ResponseObservation =
    query.kind === "ok" ? { kind: "ok", pid: query.status.pid } : query.kind === "incompatible" ? query : { kind: "none" };
  const presence = classifyGatewayPresence({
    pidFile: proc.running ? { state: "alive", pid: proc.pid } : { state: "absent" },
    response,
    portOpen,
  });
  return { presence, query, proc };
}

export async function observeGateway(deps: ObserveDeps): Promise<GatewayPresence> {
  return (await observeGatewayDetailed(deps)).presence;
}

type ClockDeps = Pick<GatewayCommandDeps, "now" | "sleep">;

function clockOf(deps: ClockDeps): { now: () => number; sleep: (ms: number) => Promise<void> } {
  return {
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  };
}

/**
 * A Gateway that answers without a pid file is confirmed as foreign only after a second look.
 * A Gateway being shut down removes its pid file before closing the connection, so the first look
 * may have landed in that short gap.
 */
async function confirmForeign(deps: ObserveDeps & ClockDeps, presence: GatewayPresence): Promise<GatewayPresence> {
  if (presence.state !== "foreign" || deps.readProcess().running) return presence;
  await clockOf(deps).sleep(GATEWAY_POLL_INTERVAL_MS);
  return observeGateway(deps);
}

async function observeConfirmed(deps: ObserveDeps & ClockDeps): Promise<GatewayPresence> {
  return confirmForeign(deps, await observeGateway(deps));
}

/**
 * Decision after waiting for an unresponsive Gateway (it may still be starting) to either respond or
 * disappear. The limit is `GATEWAY_UP_TIMEOUT_MS`. If it is still unresponsive after the limit,
 * returns `unresponsive`. Does not start a Gateway.
 */
export async function observeSettledGateway(deps: ObserveDeps & ClockDeps): Promise<GatewayPresence> {
  const { now, sleep } = clockOf(deps);
  const deadline = now() + GATEWAY_UP_TIMEOUT_MS;
  let presence = await observeConfirmed(deps);
  while (presence.state === "unresponsive" && now() < deadline) {
    await sleep(GATEWAY_POLL_INTERVAL_MS);
    presence = await observeGateway(deps);
  }
  return presence;
}

// ── Startup guarantee — shared by `sponge chat` and `gateway start|restart`

/** Boot log to show when a session start fails. `unavailable` is why the log could not be written. */
export interface BootLogReport {
  readonly path?: string;
  readonly unavailable?: string;
  /** The log could not be written because of the kernel seal (a conversation's sealed shell). */
  readonly sealed?: true;
  readonly tail: readonly string[];
}

export type EnsureGatewayFailure =
  /** The Gateway that was already running did not respond within the limit. It was left untouched. */
  | { readonly kind: "unresponsive"; readonly pid: number }
  /** The Gateway that was started exited before it responded. */
  | { readonly kind: "exited"; readonly bootLog: BootLogReport }
  /**
   * Started, but no response within the limit. In session mode, the started process was stopped.
   * `quietStart`: the start left nothing in either log — the message then says the machine is busy instead
   * of pointing at empty logs, with the limit that ran out (`waitedMs`) and the load at that moment.
   */
  | {
      readonly kind: "timeout";
      readonly mode: RunMode;
      readonly bootLog?: BootLogReport;
      readonly quietStart?: { readonly waitedMs: number; readonly load?: LoadSample };
    }
  | { readonly kind: "spawn-error"; readonly error: string }
  | { readonly kind: "service-start"; readonly error: string }
  | { readonly kind: "not-installed" }
  | { readonly kind: "unsupported" }
  /** An idle Gateway of another build was to be replaced, but it did not exit. */
  | { readonly kind: "restart-stuck"; readonly pid: number };

export type EnsureGatewayResult =
  /** Already running and responding. */
  | { readonly status: "already"; readonly pid: number }
  /**
   * A Gateway of another build answers; nothing was attached or started. `verdict` says whether replacing
   * it is safe (`ensureCompatibleGateway` acts on it) or why it is left alone.
   */
  | { readonly status: "incompatible"; readonly verdict: IncompatibleVerdict; readonly gatewayProtocol?: number }
  /** Waited for a Gateway started by another party to respond, then attached to it. */
  | { readonly status: "joined"; readonly pid: number }
  /**
   * `bootLogUnavailable` is why the boot log could not be written. The start succeeded, but the cause
   * of a future failure will not be recorded.
   */
  | { readonly status: "started"; readonly mode: RunMode; readonly pid: number; readonly bootLogUnavailable?: string }
  /** Neither attached nor started. The port is in use by someone else. */
  | { readonly status: "blocked"; readonly reason: "foreign"; readonly pid: number }
  | { readonly status: "blocked"; readonly reason: "port-taken" }
  | { readonly status: "failed"; readonly failure: EnsureGatewayFailure };

interface Launch {
  readonly mode: RunMode;
  /** Process started directly in session mode. Undefined if no handle was returned. */
  readonly child?: SpawnedGateway;
  /** Size of the Gateway log just before a session start — whether the start wrote anything. */
  readonly logSizeBefore?: number;
}

/** Why a session start's boot log could not be opened. Undefined if it was, or if there is no handle to ask. */
export function bootLogUnavailableOf(child: SpawnedGateway | undefined): string | undefined {
  const state = child?.bootLog;
  return state !== undefined && "unavailable" in state ? state.unavailable : undefined;
}

export function bootLogReport(deps: Pick<GatewayCommandDeps, "bootLogPath" | "readBootLogTail">, child: SpawnedGateway | undefined): BootLogReport {
  const state = child?.bootLog ?? { path: deps.bootLogPath };
  if ("unavailable" in state) {
    const report: BootLogReport = { unavailable: state.unavailable, tail: [] };
    return state.sealed === true ? { ...report, sealed: true } : report;
  }
  return { path: state.path, tail: deps.readBootLogTail() };
}

async function launch(deps: GatewayCommandDeps, mode: RunMode): Promise<Launch | EnsureGatewayFailure> {
  if (mode === "service") {
    // In always-on mode, a directly started process would hold the port and make the service fail repeatedly.
    const started = await deps.manager.start();
    if (!started.ok) return { kind: "service-start", error: started.error };
    if (started.value.status === "unsupported") return { kind: "unsupported" };
    if (started.value.status !== "started") return { kind: "not-installed" };
    return { mode };
  }
  try {
    const logSizeBefore = deps.gatewayLogSize();
    const child = deps.spawnDetached();
    return child ? { mode, child, logSizeBefore } : { mode, logSizeBefore };
  } catch (error) {
    return { kind: "spawn-error", error: errorMessage(error) };
  }
}

/**
 * Makes the Gateway run and **respond**: if it already responds, nothing is done; if it is starting,
 * waits; if it is off, starts it according to the run mode. A response counts only when the pid matches
 * the pid in the pid file. If someone else holds the port, it neither attaches nor starts.
 * A Gateway that is running but not responding is not stopped (another terminal may have just started it).
 * The limit is the policy's `upLimitMs`, counted from when waiting begins. Produces no output.
 *
 * A service start launchd holds back (ThrottleInterval) waits that delay too (`onServiceDelay` says so once).
 */
export interface EnsureOptions {
  /** Called once just before starting. This is where the caller prints its "starting" message. */
  readonly onLaunch?: (mode: RunMode) => void;
  /** Called once when the OS service manager holds back the service start; the caller prints it. */
  readonly onServiceDelay?: (delayMs: number) => void;
  /**
   * Previous start time read before this command stopped that Gateway (its pid file is gone by now).
   * Combined with what `lastGatewayStartMs` still finds.
   */
  readonly lastStartMs?: number;
}

/** launchd only (systemd's `RestartSec=5` fits the normal wait): how long the service start is held back. */
function serviceRespawnDelayMs(deps: GatewayCommandDeps, options: EnsureOptions, nowMs: number): number {
  if (deps.platform !== "darwin") return 0;
  const signs = [options.lastStartMs, deps.lastGatewayStartMs?.()].filter((ms): ms is number => ms !== undefined);
  return launchdRespawnDelayMs(signs.length > 0 ? Math.max(...signs) : undefined, nowMs);
}

export async function ensureGatewayRunning(
  deps: GatewayCommandDeps,
  options: EnsureOptions = {},
): Promise<EnsureGatewayResult> {
  const { now, sleep } = clockOf(deps);
  // The limit counts from the first check; against an unresponsive peer, one check takes the lookup limit.
  // Which limit applies is the policy's call (`upLimitMs`) — it grows while my launched Gateway lives.
  const startedAt = now();
  let presence = await observeConfirmed(deps);
  let launched: Launch | undefined;
  let respawnDelayMs = 0;
  let launchTimes: { readonly startedAtMs: number; readonly returnedAtMs: number } | undefined;
  let waited = false;
  for (;;) {
    // Read once per iteration: the steps asked again below (after launch, after recheck) see the same value.
    const childExited = launched?.child?.hasExited() ?? false;
    // The deadline is read at every ask, so a recheck that slept is counted before the deadline check.
    const ask = (rechecked: boolean): EnsureStep =>
      nextEnsureStep({
        presence,
        ...(launched !== undefined
          ? { launched: { mode: launched.mode, hasHandle: launched.child !== undefined, respawnDelayMs, ...launchTimes } }
          : {}),
        childExited,
        waited,
        elapsedMs: now() - startedAt,
        rechecked,
      });
    let step = ask(false);
    if (step.kind === "launch") {
      const { mode } = await resolveRunMode(deps);
      options.onLaunch?.(mode);
      // The delay is read and announced before the start call: `launchctl kickstart` does not return while launchd
      // holds the job back (T-1889), so read afterwards it is nearly over and the notice comes after the wait.
      const launchStartedAtMs = now() - startedAt;
      if (mode === "service") {
        respawnDelayMs = serviceRespawnDelayMs(deps, options, now());
        if (respawnDelayMs > 0) options.onServiceDelay?.(respawnDelayMs);
      }
      const result = await launch(deps, mode);
      if ("kind" in result) return { status: "failed", failure: result };
      launched = result;
      launchTimes = { startedAtMs: launchStartedAtMs, returnedAtMs: now() - startedAt };
      step = ask(false);
    } else if (step.kind === "recheck") {
      // A response without a pid file is decided as foreign only after a second look (`confirmForeign`).
      presence = step.confirmForeign ? await confirmForeign(deps, presence) : await observeGateway(deps);
      step = ask(true);
    }
    if (step.kind === "launch" || step.kind === "recheck") {
      // The policy never repeats these within one iteration (launched is set; rechecked is true).
      throw new Error(`ensure policy asked for ${step.kind} twice in one iteration`);
    }
    if (step.kind !== "wait") return toEnsureResult(deps, step, launched);
    await sleep(GATEWAY_POLL_INTERVAL_MS);
    waited = true;
    presence = await observeGateway(deps);
  }
}

/** Turns a final step into the result, attaching what only IO knows (boot log) and running the cleanup. */
function toEnsureResult(
  deps: GatewayCommandDeps,
  step: Exclude<EnsureStep, { kind: "launch" | "recheck" | "wait" }>,
  launched: Launch | undefined,
): EnsureGatewayResult {
  switch (step.kind) {
    case "started": {
      const bootLogUnavailable = bootLogUnavailableOf(launched?.child);
      return {
        status: "started",
        mode: step.mode,
        pid: step.pid,
        ...(bootLogUnavailable !== undefined ? { bootLogUnavailable } : {}),
      };
    }
    case "joined":
      return { status: "joined", pid: step.pid };
    case "already":
      return { status: "already", pid: step.pid };
    case "incompatible":
      return {
        status: "incompatible",
        verdict: step.verdict,
        ...(step.gatewayProtocol !== undefined ? { gatewayProtocol: step.gatewayProtocol } : {}),
      };
    case "blocked":
      return step.reason === "foreign" ? { status: "blocked", reason: "foreign", pid: step.pid } : { status: "blocked", reason: "port-taken" };
    case "failed": {
      const failure = step.failure;
      if (failure.kind === "unresponsive") return { status: "failed", failure };
      if (failure.kind === "exited") return { status: "failed", failure: { kind: "exited", bootLog: bootLogReport(deps, launched?.child) } };
      // A service-started Gateway belongs to the OS service manager; `stopLaunched` is false for it.
      if (!failure.stopLaunched) return { status: "failed", failure: { kind: "timeout", mode: failure.mode } };
      // Do not leave a directly started process behind: signal the wrapper and any pid-file process.
      launched?.child?.kill();
      if (deps.readProcess().running) deps.stopProcess();
      const bootLog = bootLogReport(deps, launched?.child);
      // Both logs empty for this start: they hold no cause, so the load at this moment is shown instead.
      const quiet =
        bootLog.tail.length === 0 && launched?.logSizeBefore !== undefined && deps.gatewayLogSize() === launched.logSizeBefore;
      const load = quiet ? deps.loadAverage() : undefined;
      return {
        status: "failed",
        failure: {
          kind: "timeout",
          mode: failure.mode,
          bootLog,
          ...(quiet ? { quietStart: { waitedMs: failure.limitMs, ...(load !== undefined ? { load } : {}) } } : {}),
        },
      };
    }
  }
}

export type RestartGatewayResult =
  | { readonly status: "stuck"; readonly pid: number }
  | { readonly status: "ensured"; readonly stoppedPid?: number; readonly result: EnsureGatewayResult };

export async function restartGateway(
  deps: GatewayCommandDeps,
  options: Pick<EnsureOptions, "onServiceDelay"> = {},
): Promise<RestartGatewayResult> {
  // Read before stopping: the stopped Gateway removes its pid file, the sign of when it started.
  const lastStartMs = deps.lastGatewayStartMs?.();
  // Starting before shutdown is confirmed: the old process still holds the port and the new one cannot bind.
  const stopped = await stopGatewayForRestart(deps);
  if (stopped.status === "stuck") return stopped;
  const result = await ensureGatewayRunning(deps, {
    ...options,
    ...(lastStartMs !== undefined ? { lastStartMs } : {}),
  });
  return { status: "ensured", ...(stopped.status === "stopped" ? { stoppedPid: stopped.pid } : {}), result };
}

/** Startup results that neither attached nor started: the caller prints `formatEnsureFailure` and exits 1. */
export type EnsureGatewayFailureResult = Extract<EnsureGatewayResult, { status: "blocked" | "failed" | "incompatible" }>;

/** An idle Gateway of another build was stopped and this build's Gateway now answers. */
export interface ReplacedGateway {
  readonly status: "replaced";
  readonly stoppedPid: number;
  readonly result: Exclude<EnsureGatewayResult, EnsureGatewayFailureResult>;
}

/** Result of `ensureCompatibleGateway`: the startup guarantee, plus "an idle Gateway of another build was replaced". */
export type CompatibleGatewayResult = EnsureGatewayResult | ReplacedGateway;

/**
 * Replaces an idle Gateway of another build with this build's (`restartGateway` — it already handles the
 * service and session run modes). Tried once: if the new Gateway still speaks another protocol (a service
 * definition pointing at a different install), it is reported as `incompatible` with a restart verdict
 * instead of restarting again.
 */
export async function replaceIncompatibleGateway(
  deps: GatewayCommandDeps,
  pid: number,
  options: { readonly onRestart?: (pid: number) => void } & Pick<EnsureOptions, "onServiceDelay"> = {},
): Promise<ReplacedGateway | EnsureGatewayFailureResult> {
  options.onRestart?.(pid);
  const restarted = await restartGateway(deps, options.onServiceDelay ? { onServiceDelay: options.onServiceDelay } : {});
  if (restarted.status === "stuck") return { status: "failed", failure: { kind: "restart-stuck", pid: restarted.pid } };
  const result = restarted.result;
  if (result.status === "already" || result.status === "joined" || result.status === "started") {
    return { status: "replaced", stoppedPid: restarted.stoppedPid ?? pid, result };
  }
  return result;
}

/**
 * `ensureGatewayRunning`, and when a Gateway of another build answers and the verdict allows it, replace it
 * once. Otherwise the `incompatible` result comes back for the caller to report (exit 1, never attach).
 */
export async function ensureCompatibleGateway(
  deps: GatewayCommandDeps,
  options: Pick<EnsureOptions, "onLaunch" | "onServiceDelay"> & { readonly onRestart?: (pid: number) => void } = {},
): Promise<CompatibleGatewayResult> {
  const { onRestart, ...ensureOptions } = options;
  const result = await ensureGatewayRunning(deps, ensureOptions);
  if (result.status !== "incompatible" || result.verdict.action !== "restart") return result;
  return replaceIncompatibleGateway(deps, result.verdict.pid, {
    ...(onRestart ? { onRestart } : {}),
    ...(options.onServiceDelay ? { onServiceDelay: options.onServiceDelay } : {}),
  });
}

/** Options for the commands that change the account's one service definition. */
export interface ServiceChangeOptions {
  /** Change it even when it serves another data folder (`--force`). */
  readonly force?: boolean;
}

export type InstallServiceResult =
  | { readonly status: "unsupported" }
  | ({ readonly status: "foreign" } & ForeignServiceDefinition)
  | { readonly status: "stuck"; readonly pid: number }
  | { readonly status: "failed"; readonly error: string; readonly stoppedPid?: number }
  | { readonly status: "installed"; readonly definitionPath: string; readonly spec: DaemonSpec; readonly stoppedPid?: number };

/**
 * (Re)writes the service definition and starts it as a service. A running Gateway is stopped first. A definition
 * that serves another data folder is left as it is unless forced — checked before anything is stopped.
 */
export async function installService(deps: GatewayCommandDeps, options: ServiceChangeOptions = {}): Promise<InstallServiceResult> {
  if (deps.platform !== "darwin" && deps.platform !== "linux") return { status: "unsupported" };
  if (options.force !== true) {
    const foreign = foreignServiceDefinition(deps);
    if (foreign !== undefined) return { status: "foreign", ...foreign };
  }
  // If a running Gateway holds the port, the service process keeps crashing on conflict, so stop it first.
  const stopped = await stopRunningGateway(deps);
  if (stopped.status === "stuck") return stopped;
  const stoppedPid = stopped.status === "stopped" ? { stoppedPid: stopped.pid } : {};
  const spec = buildDaemonSpec(deps);
  const result = await deps.manager.install(spec);
  if (!result.ok) return { status: "failed", error: result.error, ...stoppedPid };
  if (result.value.status === "unsupported") return { status: "unsupported" };
  return { status: "installed", definitionPath: result.value.definitionPath, spec, ...stoppedPid };
}

export type UninstallServiceResult =
  | { readonly status: "removed"; readonly definitionPath: string }
  | ({ readonly status: "foreign" } & ForeignServiceDefinition)
  | { readonly status: "not-installed" }
  | { readonly status: "unsupported" }
  | { readonly status: "failed"; readonly error: string };

/** Removes the service. A definition that serves another data folder is left as it is unless forced. */
export async function uninstallService(
  deps: Pick<GatewayCommandDeps, "manager" | "env" | "homeDir">,
  options: ServiceChangeOptions = {},
): Promise<UninstallServiceResult> {
  if (options.force !== true) {
    const foreign = foreignServiceDefinition(deps);
    if (foreign !== undefined) return { status: "foreign", ...foreign };
  }
  const result = await deps.manager.uninstall();
  if (!result.ok) return { status: "failed", error: result.error };
  if (result.value.status === "removed") return { status: "removed", definitionPath: result.value.definitionPath };
  return { status: result.value.status };
}

/** `waitedMs` on failure: the limit that ran out, for the message. */
export type VerifyGatewayResult = { readonly ok: true; readonly pid: number } | { readonly ok: false; readonly waitedMs: number };

/**
 * Response check for `sponge setup`: the port must be open and the `status` RPC must return an
 * interpretable answer. An open port alone is not confirmation. A response from `excludePid`
 * (the process just stopped) is not accepted. The limit covers the port wait and RPC retries combined;
 * it is the startup policy's `upLimitMs` — longer only while `child` (a session Gateway this process just
 * launched) is alive, so the port is then waited for in short slices to notice the child ending.
 */
export async function verifyGatewayResponding(
  deps: Pick<GatewayCommandDeps, "waitUntilUp" | "queryStatus" | "now" | "sleep">,
  options: { readonly excludePid?: number; readonly child?: SpawnedGateway } = {},
): Promise<VerifyGatewayResult> {
  const { now, sleep } = clockOf(deps);
  const { child } = options;
  const startedAt = now();
  for (;;) {
    const limitMs = upLimitMs({
      ...(child !== undefined ? { launched: { mode: "session", hasHandle: true } } : {}),
      childExited: child?.hasExited() ?? false,
    });
    const remaining = startedAt + limitMs - now();
    if (remaining <= 0) return { ok: false, waitedMs: limitMs };
    const up = await deps.waitUntilUp(child !== undefined ? Math.min(remaining, GATEWAY_POLL_INTERVAL_MS) : remaining);
    if (!up) {
      if (child === undefined) return { ok: false, waitedMs: limitMs };
      await sleep(GATEWAY_POLL_INTERVAL_MS);
      continue;
    }
    const query = await deps.queryStatus();
    if (query.kind === "ok" && query.status.pid !== options.excludePid) return { ok: true, pid: query.status.pid };
    await sleep(GATEWAY_POLL_INTERVAL_MS);
  }
}

// ── Subcommand messages ────────────────────────────────────────────

export function bootLogLines(text: GatewayText["failure"], report: BootLogReport | undefined): string[] {
  if (report === undefined) return [];
  const lines = report.tail.map((line) => `  │ ${line}`);
  if (report.path !== undefined) lines.push(text.bootLog(report.path));
  if (report.unavailable !== undefined) lines.push(text.bootLogUnavailable(report.unavailable));
  return lines;
}

/**
 * Lines about a Gateway of another build: what answered, then why it is left alone (or, in `status`, that
 * the next start replaces it). A restart verdict outside `status` means a replacement already failed to
 * help — the new Gateway still speaks another protocol.
 */
function incompatibleLines(
  deps: Pick<GatewayCommandDeps, "env" | "text">,
  gatewayProtocol: number | undefined,
  verdict: IncompatibleVerdict,
  context: "status" | "ensure",
): string[] {
  const port = String(gatewayPort(deps.env));
  const gatewayText = deps.text.gateway;
  const text = gatewayText.incompatible;
  const protocol = gatewayProtocol === undefined ? "" : text.protocol(gatewayProtocol, DEFAULT_PROTOCOL_VERSION);
  if (verdict.action === "restart" && context === "ensure") return [text.stillIncompatible(protocol)];
  const found = context === "status" ? text.statusFound(port, protocol) : text.found(port, protocol);
  if (verdict.action === "restart") return [found, text.idle];
  if (verdict.why === "busy") {
    const { activeRuns, clients } = verdict.activity;
    const parts = [
      ...(activeRuns > 0 ? [gatewayText.reason.run(activeRuns)] : []),
      ...(clients > 0 ? [text.clients(clients)] : []),
    ];
    return [found, text.busy(parts.join(" · "))];
  }
  if (verdict.why === "unknown-activity") return [found, text.unknownActivity];
  return [found, text.notOurs(port)];
}

/** One line before an idle Gateway of another build is replaced. */
export function formatIncompatibleRestart(text: GatewayText, pid: number): string {
  return text.incompatible.restarting(pid);
}

/**
 * Messages for results that could not attach to the Gateway (`blocked`, `failed`, `incompatible`).
 * `startGatewayWithNotices` writes them, so every command that goes through it prints the same ones — except
 * one that words its failure itself (`GatewayStartOutput.reportFailure`).
 */
export function formatEnsureFailure(
  deps: Pick<GatewayCommandDeps, "env" | "homeDir" | "gatewayLogPath" | "text">,
  result: EnsureGatewayFailureResult,
): string {
  const port = String(gatewayPort(deps.env));
  const text = deps.text.gateway.failure;
  if (result.status === "incompatible") {
    return `${incompatibleLines(deps, result.gatewayProtocol, result.verdict, "ensure").join("\n")}\n`;
  }
  if (result.status === "blocked") {
    if (result.reason === "foreign") return `${text.foreign(port, result.pid)}\n${text.foreignHint(result.pid)}\n`;
    return text.portTaken(port);
  }
  const failure = result.failure;
  switch (failure.kind) {
    case "service-start":
      return text.serviceStart(failure.error);
    case "unsupported":
      return deps.text.gateway.unsupportedPlatform;
    case "not-installed":
      return text.notInstalled;
    case "spawn-error":
      return text.spawnError(failure.error);
    case "unresponsive":
      return text.unresponsive(failure.pid, deps.gatewayLogPath);
    case "restart-stuck":
      return deps.text.gateway.restart.stuck(failure.pid);
    case "exited":
      if (failure.bootLog.sealed) return `${text.sealedStart(failure.bootLog.unavailable ?? "")}\n`;
      return [text.startFailed(deps.gatewayLogPath), ...bootLogLines(text, failure.bootLog), ""].join("\n");
    case "timeout":
      // A boot log refused by the kernel seal is the sealed shell, not a slow or crashed start: say that nothing can start here.
      if (failure.mode === "session" && failure.bootLog?.sealed) return `${text.sealedStart(failure.bootLog.unavailable ?? "")}\n`;
      if (failure.mode === "session" && failure.quietStart !== undefined) {
        const { waitedMs, load } = failure.quietStart;
        return [text.slowStart(waitedMs / 1000), ...(load !== undefined ? [text.loadLine(load.one.toFixed(2), load.five.toFixed(2), load.fifteen.toFixed(2), load.cpus)] : []), ""].join("\n");
      }
      return [
        text.startFailed(deps.gatewayLogPath),
        ...(failure.mode === "service" ? [text.bootLog(daemonLogPathOf(deps))] : bootLogLines(text, failure.bootLog)),
        "",
      ].join("\n");
  }
}

/** What a command does for each way a startup can end — `matchEnsureResult` calls exactly one. */
export interface EnsureReport<T> {
  /** Neither attached nor started. `notice` is the `formatEnsureFailure` message, still to be written. */
  readonly failed: (notice: string) => T;
  /** This command's launch brought the Gateway up. */
  readonly started: (result: Extract<EnsureGatewayResult, { status: "started" }>) => T;
  /** A Gateway that was already up, or one started by another party, answers. */
  readonly attached: (result: Extract<EnsureGatewayResult, { status: "already" | "joined" }>) => T;
}

/**
 * The one place that says which startup results are failures. A replaced Gateway counts as the result that
 * followed the replacement. The `never` check keeps a new status from passing as a running Gateway: it does
 * not compile until it is given a branch here.
 */
export function matchEnsureResult<T>(
  deps: Pick<GatewayCommandDeps, "env" | "homeDir" | "gatewayLogPath" | "text">,
  compatible: CompatibleGatewayResult,
  report: EnsureReport<T>,
): T {
  const result = compatible.status === "replaced" ? compatible.result : compatible;
  switch (result.status) {
    case "blocked":
    case "failed":
    case "incompatible":
      return report.failed(formatEnsureFailure(deps, result));
    case "started":
      return report.started(result);
    case "already":
    case "joined":
      return report.attached(result);
    default: {
      const unhandled: never = result;
      throw new Error(`unhandled Gateway startup result: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** A startup after which a Gateway answers. */
export type ReachableGateway = Extract<EnsureGatewayResult, { status: "already" | "joined" | "started" }>;

/** Where `startGatewayWithNotices` writes, and what the calling command does differently around its notices. */
export interface GatewayStartOutput {
  /** The calling command's stderr — every notice goes there. */
  readonly stderr: (text: string) => void;
  /**
   * Called when an idle Gateway of another build was replaced, with the pid that was stopped. Only
   * `gateway start|restart` reports that stop.
   */
  readonly onReplaced?: (stoppedPid: number) => void;
  /**
   * For a command that words its failure itself (`gateway install`, `sponge setup`): called when nothing
   * answers, instead of writing the `formatEnsureFailure` notice. The other notices are written either way.
   */
  readonly reportFailure?: () => void;
}

/**
 * The one way `sponge chat`, `sponge setup`, `gateway start|restart|install` and `project new` bring the
 * Gateway up: runs `start`, then writes the notices a startup calls for — a corrupt config, why nothing
 * answers, a boot log that could not be opened (only a session start, whose log the CLI opens, can report
 * that one). Progress and success lines differ per command and stay with the caller.
 *
 * `start` resolves with `undefined` when it did not attempt a startup — the caller says why, if there is
 * anything to say (a Gateway that did not exit, nothing to start); nothing is written then.
 *
 * @returns The result that answers, or `undefined` when nothing does.
 */
export async function startGatewayWithNotices(
  deps: GatewayCommandDeps,
  output: GatewayStartOutput,
  start: () => Promise<CompatibleGatewayResult | undefined>,
): Promise<ReachableGateway | undefined> {
  const compatible = await start();
  if (compatible === undefined) return undefined;
  // Written even when the startup fails, and first: the Gateway refuses to start on a corrupt config, and one
  // still running from before would not come back after a restart.
  const corruptConfig = await deps.corruptConfigNotice();
  if (corruptConfig !== undefined) output.stderr(`[sponge] ⚠ ${corruptConfig}\n`);
  if (compatible.status === "replaced") output.onReplaced?.(compatible.stoppedPid);
  return matchEnsureResult<ReachableGateway | undefined>(deps, compatible, {
    failed: (notice) => {
      if (output.reportFailure !== undefined) output.reportFailure();
      else output.stderr(notice);
      return undefined;
    },
    started: (result) => {
      if (result.bootLogUnavailable !== undefined) output.stderr(deps.text.gateway.bootLogUnavailable(result.bootLogUnavailable));
      return result;
    },
    attached: (result) => result,
  });
}

/** `gateway start|restart`: starts through `startGatewayWithNotices` and prints how it went. */
async function startAndReport(
  deps: GatewayCommandDeps,
  start: () => Promise<CompatibleGatewayResult | undefined>,
): Promise<number> {
  const text = deps.text.gateway;
  const reachable = await startGatewayWithNotices(
    deps,
    { stderr: deps.stderr, onReplaced: (pid) => deps.stdout(`${text.stop.stopped(pid)}\n`) },
    start,
  );
  if (reachable === undefined) return 1;
  const pid = ` (pid ${String(reachable.pid)})`;
  if (reachable.status !== "started") {
    deps.stdout(`${text.start.already(pid)}\n`);
    return 0;
  }
  const mode = runModeLabel(text, reachable.mode);
  deps.stdout(reachable.mode === "service" ? text.start.serviceStarted(pid, mode) : text.start.sessionStarted(pid, mode));
  return 0;
}

/** The one progress line for a service start launchd holds back. */
export function formatServiceDelay(text: GatewayText, delayMs: number): string {
  return text.start.serviceDelayed(Math.ceil(delayMs / 1000));
}

async function handleStart(deps: GatewayCommandDeps): Promise<number> {
  return startAndReport(deps, () =>
    ensureCompatibleGateway(deps, {
      onRestart: (pid) => deps.stdout(formatIncompatibleRestart(deps.text.gateway, pid)),
      onServiceDelay: (delayMs) => deps.stdout(formatServiceDelay(deps.text.gateway, delayMs)),
    }),
  );
}

async function handleStop(deps: GatewayCommandDeps): Promise<number> {
  const text = deps.text.gateway.stop;
  const { mode } = await resolveRunMode(deps);
  // Returns after shutdown is confirmed, so an immediate `start` or `chat` never meets a dying Gateway.
  const result = await stopGatewayForRestart(deps);
  if (result.status === "stuck") {
    deps.stderr(text.stuck(result.pid));
    return 1;
  }
  let lines = result.status === "stopped" ? [text.stopped(result.pid)] : [text.notRunning];
  // No Gateway to stop, yet the service may still bring one up (a start launchd holds back): take it down.
  if (result.status === "not-running" && mode === "service" && deps.manager.stopPending !== undefined) {
    const pending = await deps.manager.stopPending();
    if (!pending.ok) {
      deps.stderr(text.servicePendingFailed(pending.error));
      return 1;
    }
    if (pending.value.status === "unloaded") lines = [...text.servicePendingStopped];
  }
  if (result.status === "stopped" && mode === "service") lines.push(...text.serviceNote);
  // Report any Gateway still answering on the port: it is not this data dir's and cannot be stopped here.
  const after = await observeGateway(deps);
  if (after.state === "foreign") {
    lines.push(text.foreignStillUp(String(gatewayPort(deps.env)), after.pid));
  }
  deps.stdout(`${lines.join("\n")}\n`);
  return 0;
}

async function handleRestart(deps: GatewayCommandDeps): Promise<number> {
  return startAndReport(deps, async () => {
    const restarted = await restartGateway(deps, {
      onServiceDelay: (delayMs) => deps.stdout(formatServiceDelay(deps.text.gateway, delayMs)),
    });
    if (restarted.status === "stuck") {
      deps.stderr(deps.text.gateway.restart.stuck(restarted.pid));
      return undefined;
    }
    if (restarted.stoppedPid !== undefined) deps.stdout(`${deps.text.gateway.stop.stopped(restarted.stoppedPid)}\n`);
    return restarted.result;
  });
}

async function handleInstall(deps: GatewayCommandDeps, options: ServiceChangeOptions): Promise<number> {
  const text = deps.text.gateway.install;
  // Set by the startup below, whichever way it ends: the success lines, or how to say it failed.
  let successLines: readonly string[] = [];
  let reportFailure: () => void = () => undefined;
  const reachable = await startGatewayWithNotices(deps, { stderr: deps.stderr, reportFailure: () => reportFailure() }, async () => {
    const result = await installService(deps, options);
    if (result.status === "unsupported") {
      deps.stderr(deps.text.gateway.unsupportedPlatform);
      return undefined;
    }
    if (result.status === "foreign") {
      deps.stderr(text.foreign(result.dataDir, result.port, result.definitionPath));
      return undefined;
    }
    if (result.status === "stuck") {
      deps.stderr(text.stuck(result.pid));
      return undefined;
    }
    if (result.stoppedPid !== undefined) deps.stdout(text.stoppedFirst(result.stoppedPid));
    if (result.status === "failed") {
      reportFailure = () => deps.stderr(text.failed(result.error));
      return { status: "failed", failure: { kind: "service-start", error: result.error } };
    }
    // Registration only writes the definition and asks the OS to start it. Whether the Gateway came up
    // is a separate fact: reporting success here hid a service that never opened its port.
    const verified = await verifyGatewayResponding(
      deps,
      result.stoppedPid !== undefined ? { excludePid: result.stoppedPid } : {},
    );
    if (!verified.ok) {
      reportFailure = () => {
        deps.stdout(`${text.registered(result.definitionPath)}\n`);
        const hint = protectedFolderHint(deps);
        deps.stderr(text.notResponding(verified.waitedMs / 1000, result.spec.logPath) + (hint !== undefined ? `${hint}\n` : ""));
      };
      return { status: "failed", failure: { kind: "timeout", mode: "service" } };
    }
    // The OS service manager writes the service log, not this CLI: its path is told here.
    successLines = [
      text.registered(result.definitionPath),
      text.alwaysOn,
      text.revived,
      deps.platform === "darwin" ? text.macLogin : text.linuxLinger,
      text.apiKeys(dataLayout(dataDirOf(deps.env, deps.homeDir)).configFile),
      text.bootFailureLog(result.spec.logPath),
      text.reinstall,
    ];
    return { status: "started", mode: "service", pid: verified.pid };
  });
  if (reachable === undefined) return 1;
  deps.stdout(`${successLines.join("\n")}\n`);
  return 0;
}

async function handleUninstall(deps: GatewayCommandDeps, options: ServiceChangeOptions): Promise<number> {
  const text = deps.text.gateway.uninstall;
  const result = await uninstallService(deps, options);
  if (result.status === "foreign") {
    deps.stderr(text.foreign(result.dataDir, result.port, result.definitionPath));
    return 1;
  }
  if (result.status === "failed") {
    deps.stderr(text.failed(result.error));
    return 1;
  }
  if (result.status === "unsupported") {
    deps.stderr(deps.text.gateway.unsupportedPlatform);
    return 1;
  }
  deps.stdout(result.status === "removed" ? text.removed(result.definitionPath) : text.notInstalled);
  return 0;
}

// ── Assembly of real dependencies ──────────────────────────────────

/** The real OS service manager. `sponge chat` also uses it for run-mode decisions and service start. */
export function createRealGatewayManager(): GatewayCommandManager {
  // Short-lived command with no log file of its own: a read failure is a structured warning on stderr.
  const warnings = new SinkStructuredLogger({ sink: new StderrLogSink({ write: (line) => process.stderr.write(line) }) });
  return createGatewayManager(
    { platform: process.platform, homeDir: os.homedir(), uid: process.getuid?.() ?? 0, runCommand: defaultRunCommand },
    warnings,
  );
}

/** The service manager over the given platform deps — the real one above, or one a test points at a fake runner. */
export function createGatewayManager(
  managerDeps: ServiceManagerDeps,
  warnings: Pick<StructuredLogger, "warn">,
): GatewayCommandManager {
  return {
    install: (spec) => installDaemon(managerDeps, spec),
    uninstall: () => uninstallDaemon(managerDeps),
    status: () => daemonStatus(managerDeps),
    start: () => startDaemon(managerDeps),
    stopPending: () => stopPendingDaemon(managerDeps),
    availability: () => serviceAvailability(managerDeps),
    definitionFreshness: () => daemonDefinitionFreshness(managerDeps, warnings),
    definition: () => readDaemonDefinition(managerDeps, warnings),
  };
}

/**
 * The latest modification time among the files that can be stated, undefined if there is none. A refused stat
 * counts as unknown: this only sizes a wait, and `restart` reads the pid file right after, which reports the
 * refusal by name (T-1955).
 */
export function latestMtimeMs(paths: readonly string[]): number | undefined {
  const times = paths.flatMap((file) => {
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat !== undefined ? [stat.mtimeMs] : [];
    } catch (error) {
      if (!isReadRefused(error)) throw error;
      return [];
    }
  });
  return times.length > 0 ? Math.max(...times) : undefined;
}

export function gatewayWsUrl(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return `ws://localhost:${String(gatewayPort(env))}`;
}

/**
 * This CLI's build identity, read on the first call and kept for the rest of one assembly: a replaced Gateway is
 * judged against the same value it was replaced for, and commands that never ask for `status` never run git.
 */
export function createLocalBuildReader(read: () => Promise<string | undefined>): () => Promise<string | undefined> {
  let pending: Promise<string | undefined> | undefined;
  return () => (pending ??= read());
}

/**
 * The logger of this command process for `cli.log`, the file the chat windows append to; its lines carry no
 * window key. Nothing reaches the screen. The file is opened on the first record, so a command that records
 * nothing creates no file or folder, and a log that cannot be opened does not fail the command.
 */
function createCommandFileLogger(): StructuredLogger {
  let file: FileLogSink | undefined;
  return new SinkStructuredLogger({
    sink: {
      write: (entry) => {
        try {
          file ??= new FileLogSink({ path: getDefaultCliLogPath() });
        } catch (error: unknown) {
          // Dropped: the log itself is what failed, and this process keeps the screen clear of it.
          void error;
          return;
        }
        file.write(entry);
      },
    },
  });
}

/**
 * Dependencies assembled from the real process environment.
 * `sponge gateway …` and `sponge setup` use the same ones.
 */
export function createRealGatewayDeps(locale: Locale): GatewayCommandDeps {
  const pidPath = getDefaultGatewayPidPath();
  const port = gatewayPort();
  const bootLogPath = getDefaultGatewayBootLogPath();
  // A failed read leaves only the protocol number to judge by, so it is recorded as the Gateway records its own.
  const logger = createCommandFileLogger();
  const readLocalBuild = createLocalBuildReader(() =>
    readBuildIdentity({ packageRoot: packageRootOf(), version: SPONGE_VERSION, logger }),
  );
  return {
    manager: createRealGatewayManager(),
    platform: process.platform,
    env: process.env,
    homeDir: os.homedir(),
    nodePath: process.execPath,
    spongeBinPath: path.join(packageRootOf(), "bin/sponge.js"),
    gatewayLogPath: getDefaultGatewayLogPath(),
    readProcess: () => readGatewayProcess(pidPath),
    stopProcess: () => stopGateway(pidPath),
    queryStatus: async () => queryGatewayStatus(gatewayWsUrl(), gatewayOneShotRequest, await readLocalBuild()),
    isPortOpen: () => isPortOpen(port),
    spawnDetached: () => spawnDetachedGateway(bootLogPath),
    bootLogPath,
    readBootLogTail: () => readBootLogTail(bootLogPath),
    lastGatewayStartMs: () => latestMtimeMs([pidPath, daemonLogPathOf({ env: process.env, homeDir: os.homedir() })]),
    gatewayLogSize: () => fs.statSync(getDefaultGatewayLogPath(), { throwIfNoEntry: false })?.size ?? 0,
    // Windows reports [0, 0, 0] — that means unknown, not idle.
    loadAverage: () => {
      if (process.platform === "win32") return undefined;
      const [one = 0, five = 0, fifteen = 0] = os.loadavg();
      return { one, five, fifteen, cpus: os.availableParallelism() };
    },
    waitUntilUp: (timeoutMs) => waitForPort(port, timeoutMs),
    waitUntilStopped: (pid, timeoutMs) => waitForProcessExit(pid, timeoutMs),
    corruptConfigNotice: () => corruptConfigNotice(getDefaultConfigPath(), { locale }),
    stdout: (text) => process.stdout.write(text),
    screen: process.stdout,
    stderr: (text) => process.stderr.write(text),
    text: spongeText(locale),
  };
}

/** Entry point for `sponge gateway …`. */
export async function runGatewayCommand(args: readonly string[], locale: Locale): Promise<void> {
  const exitCode = await handleGatewayCommand(args, createRealGatewayDeps(locale));
  if (exitCode !== 0) process.exitCode = exitCode;
}
