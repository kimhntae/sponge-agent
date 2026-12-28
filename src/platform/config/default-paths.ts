import os from "node:os";
import path from "node:path";
import { DEFAULT_DATA_DIR_NAME, dataLayout, type DataLayout } from "../../core/config/data-layout.js";

/**
 * Returns the sponge data directory (~/.sponge), overridable via
 * SPONGE_DATA_DIR. It is the root of all persistent data: registry, projects, sessions, and so on.
 */
export function getDefaultDataDir(): string {
  return resolveDataDir(process.env, os.homedir());
}

/**
 * Where the data folder is: the `SPONGE_DATA_DIR` value if set, otherwise `<home>/.sponge`.
 * Callers that receive env and home by injection (the deps of the `sponge gateway` command)
 * also use this function, so the rule lives in one place.
 */
export function resolveDataDir(env: Readonly<Record<string, string | undefined>>, homeDir: string): string {
  return env["SPONGE_DATA_DIR"] ?? path.join(homeDir, DEFAULT_DATA_DIR_NAME);
}

/**
 * Where the Claude Code CLI keeps its per-folder session records: `<config folder>/projects`, the config folder being
 * `CLAUDE_CONFIG_DIR` when set and not blank, otherwise `<home>/.claude`. The claudecode provider removes the CLI
 * session a picture was sent to from here (T-1869). The CLI child inherits the same environment
 * (`childProcessEnv`), so both sides resolve the same folder.
 */
export function resolveClaudeCodeProjectsDir(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string {
  const configured = env["CLAUDE_CONFIG_DIR"]?.trim();
  return path.join(configured ? configured : path.join(homeDir, ".claude"), "projects");
}

/** `resolveClaudeCodeProjectsDir` for this process's environment and home folder. */
export function getDefaultClaudeCodeProjectsDir(): string {
  return resolveClaudeCodeProjectsDir(process.env, os.homedir());
}

/**
 * Where the Claude Code CLI keeps its temporary files, one folder per session below one per working folder (T-2232). The
 * rule is the CLI's documented one (`CLAUDE_CODE_TMPDIR`, code.claude.com/docs/en/env-vars): the variable when set and
 * not blank, otherwise `/tmp` on macOS — not `$TMPDIR` — and the system's temp folder elsewhere; below it
 * `claude-<uid>`, or `claude` on Windows. The claudecode provider removes the CLI's copies of the user's pictures from
 * here. The CLI child inherits the same environment, so both sides resolve the same folder.
 */
export function resolveClaudeCodeTempDir(
  env: Readonly<Record<string, string | undefined>>,
  system: { readonly platform: NodeJS.Platform; readonly tmpdir: string; readonly uid: number | undefined },
): string {
  const configured = env["CLAUDE_CODE_TMPDIR"]?.trim();
  const root = configured ? configured : system.platform === "darwin" ? "/tmp" : system.tmpdir;
  return path.join(root, system.platform === "win32" || system.uid === undefined ? "claude" : `claude-${String(system.uid)}`);
}

/** `resolveClaudeCodeTempDir` for this process. */
export function getDefaultClaudeCodeTempDir(): string {
  return resolveClaudeCodeTempDir(process.env, { platform: process.platform, tmpdir: os.tmpdir(), uid: process.getuid?.() });
}

/** Layout of the default data folder. The path rules originate in `core/config/data-layout.ts`. */
export function getDefaultDataLayout(): DataLayout {
  return dataLayout(getDefaultDataDir());
}

/**
 * Returns the default directory for user-installed skills.
 * Defaults to ~/.sponge/shared/skills/ but can be overridden via
 * SPONGE_DATA_DIR environment variable.
 */
export function getDefaultUserSkillsDir(): string {
  return getDefaultDataLayout().userSkillsDir;
}

/**
 * Returns the default path for the profiles.json store file.
 */
export function getDefaultProfileStorePath(): string {
  return getDefaultDataLayout().profilesFile;
}

/**
 * Returns the default path for the model-cache.json file.
 */
export function getDefaultModelCachePath(): string {
  return getDefaultDataLayout().modelCacheFile;
}

/**
 * Returns the default path for the sponge.config.json file.
 */
export function getDefaultConfigPath(): string {
  return getDefaultDataLayout().configFile;
}

/**
 * Returns the default path for the gateway.pid file (tracks the detached
 * gateway process so `sponge gateway stop` can locate and terminate it).
 */
export function getDefaultGatewayPidPath(): string {
  return getDefaultDataLayout().gatewayPidFile;
}

/**
 * Returns the default path for the gateway.log file.
 * FileLogSink manages rotation: the file shifts to .1 and .2 when it reaches its size limit,
 * keeping at most 3 files.
 */
export function getDefaultGatewayLogPath(): string {
  return getDefaultDataLayout().gatewayLogFile;
}

/**
 * Returns the default path for the cli.log file, next to gateway.log.
 * Every `sponge chat` window appends to this one file through its own FileLogSink.
 */
export function getDefaultCliLogPath(): string {
  return getDefaultDataLayout().cliLogFile;
}

/**
 * Boot log of the session-mode gateway. It receives the stdout and stderr of the launch,
 * and is rewritten on every start. Failures before the logger exists and port-conflict causes
 * are recorded here. The always-on mode writes to `daemon.log` from the service definition.
 */
export function getDefaultGatewayBootLogPath(): string {
  return getDefaultDataLayout().gatewayBootLogFile;
}
