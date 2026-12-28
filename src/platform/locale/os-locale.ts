/**
 * platform/locale/os-locale.ts — Reads the OS locale and settles the display language for a process.
 *
 * Environment variables come first (`LC_ALL`, `LC_MESSAGES`, `LANG`). A Gateway started by launchd has
 * none of them, and Node then reports `en-US` even on a Korean macOS, so on macOS the system setting
 * (`defaults read -g AppleLocale`) is the second source. Linux has no such second source.
 *
 * A failed or slow system read never blocks startup: it is logged and treated as "no tag", which
 * resolves to English.
 */
import { execFile } from "node:child_process";
import { parseLanguageConfig, type Locale } from "../../contracts/config/locale.js";
import { resolveLocale } from "../../core/locale/resolve-locale.js";
import { readConfigFile } from "../config/config-file.js";
import { osCommandEnv } from "../config/os-command-env.js";
import { processSearchPath } from "../config/search-path.js";
import { resolveTrustedCommand } from "../process/resolve-command.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

const LOCALE_ENV_KEYS = ["LC_ALL", "LC_MESSAGES", "LANG"] as const;
/** POSIX placeholders that say nothing about the user's language. */
const NEUTRAL_TAGS = new Set(["C", "POSIX"]);
export const APPLE_LOCALE_TIMEOUT_MS = 1000;

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number },
) => Promise<string>;

export interface OsLocaleDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly run?: CommandRunner;
  readonly logger?: StructuredLogger;
}

const runCommand: CommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      resolveTrustedCommand(command, processSearchPath()),
      [...args],
      { cwd: "/", env: osCommandEnv([]), encoding: "utf-8", timeout: options.timeoutMs },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });

/** The OS locale tag as the OS spells it (`ko_KR.UTF-8`, `ko_KR`), or undefined when none is known. */
export async function readOsLocaleTag(deps: OsLocaleDeps = {}): Promise<string | undefined> {
  const env = deps.env ?? process.env;
  for (const key of LOCALE_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value && !NEUTRAL_TAGS.has(value)) return value;
  }
  if ((deps.platform ?? process.platform) !== "darwin") return undefined;
  try {
    const output = await (deps.run ?? runCommand)("defaults", ["read", "-g", "AppleLocale"], {
      timeoutMs: APPLE_LOCALE_TIMEOUT_MS,
    });
    const tag = output.trim();
    return tag === "" ? undefined : tag;
  } catch (err) {
    deps.logger?.warn("locale.os_read_failed", { error: errorMessage(err) });
    return undefined;
  }
}

export interface LoadedLocale {
  readonly locale: Locale;
  /** `config` when the config file named the language, `os` when it fell back to the OS locale. */
  readonly source: "config" | "os";
}

/**
 * Settles the display language once for the calling process: the config's `language`, or the OS locale
 * when the config is missing, corrupt, or has no valid value. The OS is not queried when the config decides.
 */
export async function loadLocale(configPath: string, deps: OsLocaleDeps = {}): Promise<LoadedLocale> {
  const read = await readConfigFile(configPath);
  return localeFromConfig(read.kind === "ok" ? read.config : {}, deps);
}

/**
 * The same rule as `loadLocale`, from a config already read (the Gateway's startup snapshot, whose `raw`
 * is `{}` when the file is missing or corrupt).
 */
export async function localeFromConfig(
  config: Readonly<Record<string, unknown>>,
  deps: OsLocaleDeps = {},
): Promise<LoadedLocale> {
  const configured = parseLanguageConfig(config);
  if (configured !== undefined) return { locale: configured, source: "config" };
  return { locale: resolveLocale(undefined, await readOsLocaleTag(deps)), source: "os" };
}
