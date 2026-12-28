/**
 * platform/config/config-file.ts — Handling of corrupt config files on read (shared with the write path).
 *
 * The config file holds API keys and tokens. Reading corrupt JSON as `{}` and merging into it on write would
 * permanently erase those keys. So the **write path never treats corruption as `{}`**: it copies the original
 * to `.corrupt-<ts>` and rejects the write with `ConfigCorruptError` (the original stays untouched).
 * **Gateway startup refuses a corrupt config** (`readConfigSnapshot`, checked once in the foundation assembly):
 * read as `{}`, it would miss `providers.<id>.enabled: false` and `channels.telegram.enabled: false`, and a key
 * or token in the environment would switch on what the user turned off. Readers outside startup (the CLI, a
 * running Gateway's RPCs) still warn and continue with `{}`; they never decide what gets registered. The security
 * audit is not one of them: it reports a corrupt config instead of checking an empty one.
 * A missing file (ENOENT) is normal and starts from an empty config.
 *
 * **A read the OS refuses is not corruption** (`isReadRefused` — the kernel seal of a sponge conversation's shell, or
 * file permissions). It is still a config this process cannot use, so it stays under `kind: "corrupt"` and every guard
 * above applies to it unchanged — it is never read as `{}` for a write and the Gateway does not start on it. Only its
 * reason differs (`refused`), and every sentence built from that reason says the file cannot be read from here and was
 * left alone, instead of calling it broken and asking to fix or delete it. A refused file is not backed up either: it
 * is not damaged, and the copy would be refused the same way.
 *
 * **A config a newer build wrote is never written either** (T-1615, `newerConfigFormat`): every write goes through
 * `updateConfig`, which refuses it with `ConfigNewerError` and leaves the file and its folder as they were — saving
 * here would write the file a version down and drop what the newer build added. It is not corrupt: the Gateway
 * starts on its known sections, and the wizard is not opened over it (`setupBlockedByConfig`).
 */
import { copyFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { Locale } from "../../contracts/config/locale.js";
import { isRecord } from "../../contracts/parse.js";
import { newerConfigFormat } from "../../contracts/config/wizard-config.js";
import { describeJsonSyntaxPosition, findJsonSyntaxPosition } from "../../core/text/json-syntax-error.js";
import { isNotFound, isReadRefused } from "../fs/errors.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { configFileText } from "./config-file-text.js";

/**
 * Why a config file could not be used: it is damaged, or this process may not read it (`refused`). A value, not a sentence: the screen and the log each word it
 * themselves. A syntax error keeps only its position — V8's own message quotes a fragment of the
 * source, and that source holds API keys.
 */
export type ConfigCorruptReason =
  | { readonly kind: "not-object" }
  | { readonly kind: "syntax"; readonly line?: number; readonly column?: number }
  /** The file exists but could not be read. `message` is the OS error as given (never file content). */
  | { readonly kind: "unreadable"; readonly message: string }
  /** The OS refused the read (`EPERM`·`EACCES`): the file may be fine. `code` is the error code alone. */
  | { readonly kind: "refused"; readonly code: string };

/** The reason in a display language. An unreadable file shows the OS error unchanged. */
export function describeCorruptReason(reason: ConfigCorruptReason, locale: Locale): string {
  if (reason.kind === "not-object") return configFileText(locale).reason.notObject;
  if (reason.kind === "unreadable") return reason.message;
  if (reason.kind === "refused") return configFileText(locale).reason.refused(reason.code);
  return describeJsonSyntaxPosition(reason, locale);
}

/**
 * A write refused because the existing config is corrupt. The message is fixed English; a caller that
 * shows the failure to the user words it with `describeConfigCorrupt`.
 */
export class ConfigCorruptError extends Error {
  constructor(
    readonly configPath: string,
    readonly reason: ConfigCorruptReason,
    readonly backupPath?: string,
  ) {
    super(writeRejectedSentence(configPath, reason, backupPath, "en"));
    this.name = "ConfigCorruptError";
  }
}

/** The refused write as one sentence in a display language. */
export function describeConfigCorrupt(error: ConfigCorruptError, locale: Locale): string {
  return writeRejectedSentence(error.configPath, error.reason, error.backupPath, locale);
}

function writeRejectedSentence(
  configPath: string,
  reason: ConfigCorruptReason,
  backupPath: string | undefined,
  locale: Locale,
): string {
  const text = configFileText(locale);
  const described = describeCorruptReason(reason, locale);
  if (reason.kind === "refused") return text.writeRejectedSealed(configPath, described);
  return text.writeRejected(configPath, described, backupPath);
}

/**
 * A write refused because a newer build wrote the config (`found` above the `known` version). The message is fixed
 * English; a caller that shows the failure to the user words it with `describeConfigWriteRefusal`.
 */
export class ConfigNewerError extends Error {
  constructor(
    readonly configPath: string,
    readonly found: number,
    readonly known: number,
  ) {
    super(configFileText("en").writeRejectedNewer(configPath, found, known));
    this.name = "ConfigNewerError";
  }
}

/** A refused config write: the file is corrupt, or a newer build wrote it. Either way the file was not touched. */
export type ConfigWriteRefusal = ConfigCorruptError | ConfigNewerError;

export function isConfigWriteRefusal(err: unknown): err is ConfigWriteRefusal {
  return err instanceof ConfigCorruptError || err instanceof ConfigNewerError;
}

/** A refused write as one sentence in a display language, whichever the reason. */
export function describeConfigWriteRefusal(error: ConfigWriteRefusal, locale: Locale): string {
  if (error instanceof ConfigCorruptError) return describeConfigCorrupt(error, locale);
  return configFileText(locale).writeRejectedNewer(error.configPath, error.found, error.known);
}

export type ConfigRead =
  | { kind: "ok"; config: Record<string, unknown> }
  | { kind: "missing" }
  | { kind: "corrupt"; reason: ConfigCorruptReason };

/** What a config file's text amounts to: a usable object, or why it cannot be used. */
export type ConfigTextRead = Exclude<ConfigRead, { kind: "missing" }>;

/**
 * The one judgment of a config file's text: only a JSON object is usable. `readConfigFile` and the synchronous
 * `sponge doctor` scan both use it, so a file one of them calls corrupt is never clean to the other.
 */
export function parseConfigText(raw: string): ConfigTextRead {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      return { kind: "ok", config: parsed };
    }
    return { kind: "corrupt", reason: { kind: "not-object" } };
  } catch {
    // The parser's error is not read: its message quotes the source, which holds API keys.
    return { kind: "corrupt", reason: { kind: "syntax", ...findJsonSyntaxPosition(raw) } };
  }
}

/**
 * The one judgment of a failed open or read of the config file: absent, refused by the OS, or unreadable for another
 * reason. Shared like `parseConfigText`, so the security audit and `sponge doctor` never disagree on "could not read".
 */
export function configReadFailure(err: unknown): Exclude<ConfigRead, { kind: "ok" }> {
  if (isNotFound(err)) return { kind: "missing" };
  const code = errorCode(err);
  if (code !== undefined && isReadRefused(err)) return { kind: "corrupt", reason: { kind: "refused", code } };
  return { kind: "corrupt", reason: { kind: "unreadable", message: errorMessage(err) } };
}

export async function readConfigFile(configPath: string): Promise<ConfigRead> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (err) {
    return configReadFailure(err);
  }
  return parseConfigText(raw);
}

/**
 * The config file read once for Gateway startup. Every startup loader takes `raw` from here instead of
 * reading the file again, so all of them see the same content and one judgment of "corrupt" applies to all.
 * `raw` is `{}` unless the file read cleanly; a corrupt snapshot carries the reason (position only, no content).
 */
export type ConfigSnapshot =
  | { readonly status: "ok"; readonly raw: Readonly<Record<string, unknown>> }
  | { readonly status: "missing"; readonly raw: Readonly<Record<string, unknown>> }
  | { readonly status: "corrupt"; readonly raw: Readonly<Record<string, unknown>>; readonly reason: ConfigCorruptReason };

export async function readConfigSnapshot(configPath: string): Promise<ConfigSnapshot> {
  const read = await readConfigFile(configPath);
  if (read.kind === "ok") return { status: "ok", raw: read.config };
  if (read.kind === "missing") return { status: "missing", raw: {} };
  return { status: "corrupt", raw: {}, reason: read.reason };
}

/** The one sentence for a corrupt config: the Gateway does not start on it. Startup, `gateway status` and `start` share it. */
export function describeCorruptConfigStart(configPath: string, reason: ConfigCorruptReason, locale: Locale): string {
  const text = configFileText(locale);
  const described = describeCorruptReason(reason, locale);
  if (reason.kind === "refused") return text.startRefusedSealed(configPath, described);
  return text.startRefused(configPath, described);
}

/**
 * The one line shown by `sponge gateway status|start` and chat when the config is corrupt: the Gateway
 * does not start on it (`describeCorruptConfigStart`). `undefined` when the config is valid or missing.
 * Without this line, a Gateway that refused to start would leave only its boot log as the reason.
 */
export async function corruptConfigNotice(
  configPath: string,
  options: { locale: Locale; logger?: StructuredLogger },
): Promise<string | undefined> {
  const result = await readConfigFile(configPath);
  if (result.kind !== "corrupt") return undefined;
  // The log is for the operator and is written in English whatever the display language.
  options.logger?.warn("config.corrupt_read", { path: configPath, reason: describeCorruptReason(result.reason, "en") });
  return describeCorruptConfigStart(configPath, result.reason, options.locale);
}

/**
 * Check to call before starting the setup wizard. If the config file is corrupt or a newer build wrote it, returns
 * one line giving the reason not to open the wizard: saving would be refused anyway (`readConfigForWrite`), after the
 * whole wizard was filled in. `undefined` when the config is usable or missing.
 * A corrupt file's reason states only the position (`findJsonSyntaxPosition`), so no file content gets mixed in.
 */
export async function setupBlockedByConfig(configPath: string, locale: Locale): Promise<string | undefined> {
  const result = await readConfigFile(configPath);
  if (result.kind === "corrupt") {
    const text = configFileText(locale);
    const described = describeCorruptReason(result.reason, locale);
    if (result.reason.kind === "refused") return text.setupBlockedSealed(configPath, described);
    return text.setupBlocked(configPath, described);
  }
  if (result.kind !== "ok") return undefined;
  const newer = newerConfigFormat(result.config);
  if (newer?.kind !== "version") return undefined;
  return configFileText(locale).setupBlockedNewer(configPath, newer.found, newer.known);
}

async function readIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

/**
 * Copies the original to `<file>.corrupt-<ts>`. Does not create a new backup
 * if one with the same content already exists.
 */
async function backupCorrupt(configPath: string, logger?: StructuredLogger): Promise<string | undefined> {
  try {
    const dir = path.dirname(configPath);
    const prefix = `${path.basename(configPath)}.corrupt-`;
    const current = await readIfExists(configPath);
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix)) continue;
      const existing = path.join(dir, name);
      if (current !== undefined && (await readIfExists(existing)) === current) {
        return existing;
      }
    }
    const backupPath = `${configPath}.corrupt-${Date.now()}`;
    await copyFile(configPath, backupPath);
    return backupPath;
  } catch (err) {
    logger?.warn("config.corrupt_backup_failed", {
      path: configPath,
      error: errorMessage(err),
    });
    return undefined;
  }
}

/**
 * Reads the current config right before a write. Returns `{}` when missing; when corrupt,
 * backs it up and throws `ConfigCorruptError` (a refused read throws the same, without a backup); when a newer build wrote it, throws `ConfigNewerError`
 * without a backup (the file is fine, only not this build's to write).
 */
export async function readConfigForWrite(
  configPath: string,
  options: { logger?: StructuredLogger } = {},
): Promise<Record<string, unknown>> {
  const result = await readConfigFile(configPath);
  if (result.kind === "ok") {
    const newer = newerConfigFormat(result.config);
    if (newer?.kind !== "version") return result.config;
    options.logger?.warn("config.newer_write_rejected", { path: configPath, found: newer.found, known: newer.known });
    throw new ConfigNewerError(configPath, newer.found, newer.known);
  }
  if (result.kind === "missing") return {};
  // A refused read is not damage: there is nothing to preserve, and the copy would be refused too.
  const backupPath = result.reason.kind === "refused" ? undefined : await backupCorrupt(configPath, options.logger);
  options.logger?.warn("config.corrupt_write_rejected", {
    path: configPath,
    reason: describeCorruptReason(result.reason, "en"),
    ...(backupPath ? { backupPath } : {}),
  });
  throw new ConfigCorruptError(configPath, result.reason, backupPath);
}

// One promise chain per config path. Reads and writes of the same file run in the same slot, so two
// overlapping updates (an RPC patch and a model switch) apply one after the other instead of the later
// one overwriting the earlier one's change. Process-wide on purpose: every writer of the file shares it.
const queues = new Map<string, Promise<unknown>>();

/**
 * Read-modify-write of the config file in a single queue slot per path. `mutate` receives the current
 * config (`{}` when missing) and returns the full config to save; it is synchronous so no other writer
 * can slip in between the read and the write. Returning the very object it received means "no change":
 * nothing is written and that object is returned (the same rule as `ProjectStore.updateManifest`), so a
 * caller that refuses inside `mutate` leaves the file as it was. A corrupt file rejects with
 * `ConfigCorruptError`, a file a newer build wrote with `ConfigNewerError`; both are left untouched and `mutate`
 * is not called. The file is replaced atomically with owner-only
 * permissions (it holds API keys).
 */
export function updateConfig(
  configPath: string,
  mutate: (current: Record<string, unknown>) => Record<string, unknown>,
  options: { logger?: StructuredLogger } = {},
): Promise<Record<string, unknown>> {
  const key = path.resolve(configPath);
  const run = async (): Promise<Record<string, unknown>> => {
    const current = await readConfigForWrite(configPath, options);
    const updated = mutate(current);
    if (updated === current) return current;
    writeFileAtomic(configPath, JSON.stringify(updated, null, 2), { mode: 0o600 });
    return updated;
  };
  const result = (queues.get(key) ?? Promise.resolve()).then(run, run);
  // The slot only orders the next writer; the failure itself reaches this call's caller through `result`.
  const tail = result.then(
    () => undefined,
    (_failure: unknown) => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}
