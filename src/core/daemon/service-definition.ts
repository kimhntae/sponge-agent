/**
 * core/daemon/service-definition.ts
 *
 * Pure renderer for the service definition files (launchd plist · systemd unit) that register
 * the Gateway as an OS service. No IO: file writes and service manager calls belong to platform/daemon.
 *
 * Restart policy: only abnormal exits (exit≠0 or signal) are revived by the OS. The Gateway's
 * intended shutdown (`sponge gateway stop`) exits with 0, so it is not restarted. A Gateway started
 * by a service never exits when idle.
 *
 * A config error (corrupt config, invalid tool policy) does not heal until the user fixes the file, so the
 * Gateway refuses startup with `CONFIG_ERROR_EXIT_CODE` and the definitions treat that exit apart from
 * transient failures: systemd does not restart it at all, and launchd — which cannot stop on an exit code —
 * waits `LAUNCHD_THROTTLE_INTERVAL_SECONDS` between quick respawns. Throttling only delays a job that lived
 * shorter than the interval, so a Gateway that crashes after running for a while is still revived at once.
 * A service registered before this change keeps its old file until `sponge gateway install` rewrites it.
 *
 * The definition runs `bin/sponge.js gateway run`, never the TypeScript loader: how sponge starts its own code (the
 * loader, and the pins that keep it off folders the agent can write, spec PM-35) stays out of the saved file. The
 * service's main process is therefore that wrapper and the Gateway is its child. The wrapper passes signals on and ends
 * the way the Gateway ended, so the exit codes above reach the service manager unchanged. A definition from before this
 * (`--import <loader> <Gateway entry>`) still starts a Gateway, without the pins, and reads as stale.
 */

/**
 * Exit code of a startup refused for a config error (EX_CONFIG from sysexits.h). The Gateway entry points
 * exit with it and the systemd unit names it in `RestartPreventExitStatus`, so the two read one value.
 * Every other failure keeps exit code 1 and is revived as before.
 */
export const CONFIG_ERROR_EXIT_CODE = 78;

/**
 * launchd `ThrottleInterval` in seconds (launchd's default is 10). Sixty cuts a refused-startup loop's boot
 * log six-fold while a fixed config still comes back within a minute; a longer wait reads as "my fix did not work".
 */
export const LAUNCHD_THROTTLE_INTERVAL_SECONDS = 60;

/**
 * How long launchd will still hold back the next spawn: it waits until `ThrottleInterval` has passed since the
 * previous start, and `kickstart` is held back the same way (measured 2026-11-19, T-1418) — the `kickstart` call
 * itself does not return until then (the 2026-11-19 and 2026-12-06 timings show it, T-1889), so callers read
 * this before issuing it. `lastStartMs` is the latest sign of the previous start; undefined means none is known
 * (no delay). A start time in the future (clock skew) is capped at the full interval, never more.
 */
export function launchdRespawnDelayMs(lastStartMs: number | undefined, nowMs: number): number {
  if (lastStartMs === undefined) return 0;
  const intervalMs = LAUNCHD_THROTTLE_INTERVAL_SECONDS * 1000;
  return Math.min(intervalMs, Math.max(0, lastStartMs + intervalMs - nowMs));
}

/** launchd label — the basis for the plist file name and the `launchctl` target. */
export const LAUNCHD_LABEL = "com.sponge.gateway";

/** systemd user unit name. */
export const SYSTEMD_UNIT_NAME = "sponge-gateway.service";

/**
 * Environment variables that may be included in the service definition. The renderer drops
 * any other keys. The plist/unit is a plain-text file, so it must never contain secrets such as
 * API keys or tokens (keys are read from `~/.sponge/config/sponge.config.json`).
 */
export const DAEMON_ENV_ALLOWLIST = ["SPONGE_DATA_DIR", "PORT", "PATH"] as const;

export interface DaemonSpec {
  /** launchd Label. Not used by systemd. */
  readonly label: string;
  /** Absolute path of the node executable (`process.execPath` at install time). */
  readonly nodePath: string;
  /** Absolute path of the installed `bin/sponge.js`. */
  readonly entryPath: string;
  /** Service working directory: the data directory (per the project-home principle, not cwd). */
  readonly workingDir: string;
  readonly env: Readonly<Record<string, string>>;
  /**
   * Log file that receives stdout and stderr; it records boot failures before the structured logger starts.
   */
  readonly logPath: string;
}

/**
 * Marker that the Gateway was started by a service. The renderer **always** sets it to this value
 * (regardless of the shell value). The Gateway runs in always-on mode only when this marker is
 * present, so it does not exit when idle. It is not a secret.
 */
export const GATEWAY_SERVICE_ENV = "SPONGE_GATEWAY_SERVICE";
export const GATEWAY_SERVICE_ENV_VALUE = "1";

/** Whether the service marker is on in the env map; only the exact value `"1"` counts as true. */
export function isServiceManagedEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[GATEWAY_SERVICE_ENV] === GATEWAY_SERVICE_ENV_VALUE;
}

/**
 * The shell env narrowed to the allowlist, for building a `DaemonSpec`. Unset and empty values are dropped,
 * so an empty `PORT=` never reaches the definition. Everything else (API keys, tokens) is left out here,
 * before the spec object exists.
 */
export function pickDaemonEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of DAEMON_ENV_ALLOWLIST) {
    const value = env[key];
    if (value !== undefined && value !== "") picked[key] = value;
  }
  return picked;
}

/**
 * Allowlisted env entries that have a value, in allowlist order, then the service marker.
 * The same input always yields the same output.
 *
 * Second line of defense: `DaemonSpec.env` is normally built by `pickDaemonEnv`, but the renderers filter
 * by the allowlist again here so a spec built any other way still cannot carry a secret into the service
 * file. Empty strings are not dropped on purpose — dropping them is `pickDaemonEnv`'s job (what the shell
 * env means), while this filter only answers "may this key be written"; a spec that holds `PORT=` on
 * purpose is written as it is.
 */
export function allowedEnvEntries(env: Readonly<Record<string, string>>): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const key of DAEMON_ENV_ALLOWLIST) {
    const value = env[key];
    if (value !== undefined) entries.push([key, value]);
  }
  entries.push([GATEWAY_SERVICE_ENV, GATEWAY_SERVICE_ENV_VALUE]);
  return entries;
}

/** The command line both definitions run. `definition-freshness.ts` reads the two paths back by position. */
function serviceCommand(spec: DaemonSpec): string[] {
  return [spec.nodePath, spec.entryPath, "gateway", "run"];
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderLaunchdPlist(spec: DaemonSpec): string {
  const programArguments = serviceCommand(spec)
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  const envEntries = allowedEnvEntries(spec.env)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const envBlock = envEntries.length > 0 ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries}\n  </dict>\n` : "";
  const log = escapeXml(spec.logPath);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(spec.workingDir)}</string>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>${LAUNCHD_THROTTLE_INTERVAL_SECONDS}</integer>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

/** systemd quoting: escapes `\` and `"`, and doubles `%` (specifier) to `%%`. */
function quoteSystemd(arg: string): string {
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

/** For ExecStart only: `$` triggers environment variable substitution, so it is escaped as `$$`. */
function quoteExecArg(arg: string): string {
  return quoteSystemd(arg.replace(/\$/g, "$$$$"));
}

export function renderSystemdUnit(spec: DaemonSpec): string {
  const execStart = serviceCommand(spec).map(quoteExecArg).join(" ");
  const envLines = allowedEnvEntries(spec.env).map(([key, value]) => `Environment=${quoteSystemd(`${key}=${value}`)}`);
  const log = spec.logPath.replace(/%/g, "%%");

  return [
    "[Unit]",
    "Description=Sponge Gateway",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    `WorkingDirectory=${spec.workingDir.replace(/%/g, "%%")}`,
    ...envLines,
    "Restart=on-failure",
    "RestartSec=5",
    `RestartPreventExitStatus=${CONFIG_ERROR_EXIT_CODE}`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}
