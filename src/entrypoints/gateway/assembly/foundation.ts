/**
 * entrypoints/gateway/assembly/foundation.ts
 *
 * Assembly 1: the foundation everything else relies on: environment, logger, config, working folder,
 * and security bundle. It is called first.
 * Waiting cells: none · Filling cells: none.
 *
 * It also makes one forward reference of its own, `skeletonNamesCell`: the tool policy is built here, before
 * the project records exist, yet its managed-names check asks each project's held skeleton names (T-1718).
 * `start.ts` fills the cell with the state's `SkeletonNames` right after `assembleState`. Until then the lookup
 * throws, and a throw is a refusal — an unfilled cell closes managed-file writes rather than opening them.
 *
 * The config file is read **once** here (`readConfigSnapshot`); the language, the environment and `spongeConfig`
 * all come from that one read. A corrupt config refuses startup (`ConfigCorruptStartupError`): read as `{}`, it
 * would miss the providers and Telegram the user turned off, and a key in the environment would switch them on.
 * Ending the process is the entrypoint's decision (`start.ts`); this piece only reports and throws.
 *
 * `gatewayWorkingDir` is computed here **only once**. The bash shell start and the workspace-root
 * fallback must see the same value. Other pieces receive this value and do not recompute it. Direct reads of
 * `process.env["SPONGE_WORKING_DIR"]` and `process.cwd()` were moved as-is from their pre-split location.
 */
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import { loadEnv } from "../../../platform/config/env.js";
import { SecretSources } from "../../../platform/config/secret-sources.js";
import { openStoredSecrets } from "../../../platform/secrets/open-stored-secrets.js";
import { KEYCHAIN_TIMEOUT_MS, securityCommand, type RunSecurity } from "../../../platform/secrets/keychain-store.js";
import type { StoredSecrets } from "../../../platform/secrets/stored-secrets.js";
import { searchSecretName } from "../../../contracts/secrets/secret-name.js";
import { KEYED_SEARCH_BACKENDS } from "../../../contracts/tools/web-config.js";
import { configSecretNames } from "../../../contracts/config/config-secrets.js";
import { parseSecretStoreSetting } from "../../../contracts/config/secrets-config.js";
import { SinkStructuredLogger, type LogSink, type StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { FileLogSink } from "../../../platform/observability/file-log-sink.js";
import { UsageAggregator } from "../../../platform/observability/usage.js";
import { createWakeSignal } from "../../../platform/clock/wake-signal.js";
import { createNetworkSignal } from "../../../platform/network/network-signal.js";
import { getDefaultDataLayout } from "../../../platform/config/default-paths.js";
import { narrowToOwner } from "../../../platform/fs/owner-only-dir.js";
import { isNotFound } from "../../../platform/fs/errors.js";
import { errorMessage, hasErrorCode } from "../../../contracts/errors.js";
import {
  describeCorruptConfigStart,
  describeCorruptReason,
  readConfigSnapshot,
  type ConfigCorruptReason,
} from "../../../platform/config/config-file.js";
import { readDeveloperTools } from "../../../platform/process/developer-tools.js";
import { agentTempDir } from "../../../platform/sandbox/agent-temp-dir.js";
import { localeFromConfig, type OsLocaleDeps } from "../../../platform/locale/os-locale.js";
import { parseInjectionScanConfig } from "../../../contracts/config/wizard-config.js";
import { configIssuePath } from "../../../contracts/config/provider-channel-config.js";
import { realpathOrSelf } from "../../../platform/sandbox/normalize.js";
import { createSecurityBundle } from "../../../app/bootstrap/security.js";
import { exitOnInvalidToolPolicy } from "../exit-on-invalid-tool-policy.js";
import type { SkeletonNames } from "../../../app/projects/skeleton-names.js";
import { createLateBound } from "./late-bound.js";
import { WriteFailureCount } from "../../../platform/observability/write-failure-count.js";

/**
 * Startup refused because the config file is corrupt. The reason is already on stderr and in gateway.log
 * when this is thrown; `start.ts` ends the process with exit code 1.
 */
export class ConfigCorruptStartupError extends Error {
  constructor(
    readonly configPath: string,
    readonly reason: ConfigCorruptReason,
  ) {
    super(`Gateway startup refused: the config file is corrupt (${configPath}: ${describeCorruptReason(reason, "en")})`);
    this.name = "ConfigCorruptStartupError";
  }
}

export async function assembleFoundation(
  host: {
    /** Ends the process: `GatewayHost.exit`. Called here only for an invalid tool policy (`exitOnInvalidToolPolicy`). */
    readonly exit: (code: number) => void;
    readonly stderr: (text: string) => void;
    /** Sources for the OS locale. Unset in production, where the real environment is read. */
    readonly osLocale?: OsLocaleDeps;
    /**
     * Where the assembled logger sends its records. Unset in production, where they go to gateway.log.
     * Tests pass a recording sink to read what the assembly logged (the logger itself keeps nothing).
     */
    readonly logSink?: LogSink;
    /** Runs the macOS `security` command. Unset in production; tests pass a stand-in, never the real keychain. */
    readonly runSecurity?: RunSecurity;
  },
) {
  // The data folder is located once per process, here; every path under it (the config file, the log, the pid file,
  // and the paths the later pieces receive) is read from this one layout, never recomputed (T-1757).
  // File names are not concatenated in this file.
  const dataLayoutPaths = getDefaultDataLayout();
  const configPath = dataLayoutPaths.configFile;
  const configSnapshot = await readConfigSnapshot(configPath);
  // Counted here, where the sink is made: the status board reads the same count and tells the owner at the first
  // failure (T-1824). A test's recorder has no count.
  const logWriteFailures = host.logSink === undefined ? new WriteFailureCount() : undefined;
  const logSink: LogSink =
    host.logSink ?? new FileLogSink({ path: dataLayoutPaths.gatewayLogFile, ...(logWriteFailures ? { writeFailures: logWriteFailures } : {}) });
  const logger: StructuredLogger = new SinkStructuredLogger({ sink: logSink });
  // The file sink's write failure count reaches `health` and `status`. Another sink (a test's recorder)
  // has no such count, and the RPCs then omit the field instead of reporting 0.
  const getLogWriteErrors = logSink instanceof FileLogSink ? (): number => logSink.getWriteErrorCount() : undefined;

  // Settled once per Gateway process. Pieces that produce user-facing copy receive this value;
  // nothing re-reads the config or the OS for it. A corrupt config has no language, so the OS decides,
  // which is also the language of the refusal below.
  const { locale, source: localeSource } = await localeFromConfig(configSnapshot.raw, { ...host.osLocale, logger });
  logger.info("locale.resolved", { locale, source: localeSource });

  if (configSnapshot.status === "corrupt") {
    // The log is for the operator and is in English; the stderr line lands in the boot log `gateway start` shows.
    logger.error("config.corrupt_refused", {
      path: configPath,
      reason: describeCorruptReason(configSnapshot.reason, "en"),
      message: "The config file is corrupt; the Gateway does not start.",
    });
    host.stderr(`[error] ${describeCorruptConfigStart(configPath, configSnapshot.reason, locale)}\n`);
    throw new ConfigCorruptStartupError(configPath, configSnapshot.reason);
  }

  // The fixed, empty working folders of the Claude Code CLI calls that have no project (T-1884): made here, once per
  // start, and handed to the claudecode executor and the claude-native search, which never make a folder of their own.
  // Owner-only, like the state folder this may be the first to create (the permission audit warns on a wider one).
  // A failure stops the start: a data folder that cannot be written is not one the Gateway can run on.
  for (const dir of [dataLayoutPaths.oneshotCliWorkDir, dataLayoutPaths.webSearchCliWorkDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  // The one place that narrows sponge's own folders. sponge makes them owner-only; older builds made them with the
  // process umask (755), so the ones already there are narrowed here, before any later piece reads them. A missing one
  // is not made. A failure does not stop the start: the folder still works, and the security audit keeps warning about
  // it. The exception is something other than a folder where every project's conversations go: no project could be
  // stored, so the start is refused. That folder comes last, so a refusal leaves the others narrowed.
  for (const dir of [
    dataLayoutPaths.root,
    dataLayoutPaths.configDir,
    dataLayoutPaths.stateDir,
    dataLayoutPaths.projectsDir,
    dataLayoutPaths.sharedDir,
    dataLayoutPaths.projectStatesDir,
  ]) {
    try {
      await narrowToOwner(dir);
    } catch (err) {
      if (isNotFound(err)) continue;
      if (dir === dataLayoutPaths.projectStatesDir && hasErrorCode(err, "ENOTDIR")) throw err;
      logger.warn("data.dir_not_narrowed", {
        path: dir,
        error: errorMessage(err),
        message: "Other users' access to this sponge folder could not be removed; the Gateway starts anyway.",
      });
    }
  }

  // Built only from a config that read cleanly (or no file): never from a corrupt one read as `{}`.
  // The stored secrets are asked together: a locked keychain holds each lookup until its time limit, and the start should
  // wait that long once. What cannot be read turns off only what needs it.
  const storedSecrets = openStoredSecrets({
    layout: dataLayoutPaths,
    runSecurity: host.runSecurity ?? securityCommand(KEYCHAIN_TIMEOUT_MS),
    logger: logger.child({ component: "secrets" }),
  });
  const secretSources = new SecretSources(configSnapshot.raw, storedSecrets);
  const [env] = await Promise.all([
    loadEnv(configSnapshot.raw, storedSecrets),
    ...KEYED_SEARCH_BACKENDS.map((backend) => storedSecrets.read(searchSecretName(backend.id))),
  ]);
  logSecretPlaces({ config: configSnapshot.raw, storedSecrets, logger });

  if (env.disabledByConfig?.length) {
    logger.info("env.provider_disabled_by_config", { providers: env.disabledByConfig });
  }
  // Ids only — their entries (keys included) stay in the file untouched and are never logged.
  if (env.unknownProviders.length > 0) {
    logger.warn("env.provider_unknown_ignored", {
      providers: env.unknownProviders,
      message: "These provider ids in sponge.config.json are unknown to this build and are ignored.",
    });
  }

  // Once per start and per skipped entry. Only the place is logged, never the value (it may be a key).
  for (const issue of env.invalidConfigEntries) {
    logger.warn("env.config_entry_invalid", {
      ...issue,
      path: configIssuePath(issue),
      skipped: issue.section === "providers" ? (issue.id ?? "all providers") : "telegram",
      message:
        "This sponge.config.json entry has a field of the wrong type; the entry is skipped (off, even with an env var key).",
    });
  }
  // Once per start and per entry: the model lists are rebuilt later, but the config was read once here.
  for (const ignored of env.ignoredProviderModels) {
    logger.warn("env.provider_model_ignored", {
      ...ignored,
      message: "This providers.<id>.models entry names no model once the provider prefix is dropped; it is ignored.",
    });
  }
  // `PORT` is not a secret, so the raw value is logged with the port used instead.
  if (env.invalidPort !== undefined) {
    logger.warn("env.port_invalid", {
      value: env.invalidPort,
      port: env.port,
      message: "PORT is not a port number from 1 to 65535; the default port is used.",
    });
  }
  // Same: once per start and per dropped value. The value itself is not logged (a URL may carry credentials).
  for (const ignored of env.ignoredProviderSettings) {
    logger.warn("env.provider_setting_ignored", {
      ...ignored,
      message:
        "This providers.<id> setting is not usable (baseUrl must be an http(s) URL, contextWindow a positive integer); the default is used.",
    });
  }

  // The same single read as the language and the environment above.
  const spongeConfig = configSnapshot.raw;
  const injectionScan = parseInjectionScanConfig(spongeConfig);

  // Option A: a new start reflects cwd via the SPONGE_WORKING_DIR env var (injected by sponge/index.ts).
  // The bash shell start (`shellManager`) and the `resolveWorkspaceRoot` fallback both derive from this
  // value. It must be computed in one place so the two consumers do not diverge. Hooks do not derive from
  // it: they load only from the user hooks directory (`app/hooks/hook-loader.ts`).
  const gatewayWorkingDir = process.env["SPONGE_WORKING_DIR"] ?? process.cwd();
  // The target `DeleteGuardPolicy` (critical-path decision, PM-14 decision E) and `sandbox.resolver` compare
  // is already a realpath (declare-paths-realpath), so it must be normalized here too. Otherwise symlink
  // differences like macOS `/var` vs `/private/var` make the home folder or its direct children misjudged.
  const userHome = realpathOrSelf(homedir());
  // macOS only: the developer tool cache no session may write, and the folder of the real `git` for the agent's shells.
  // Read once here; the session executor takes the first value and the shell manager the second.
  const developerTools = await readDeveloperTools({ logger });
  // The agents' own `$TMPDIR` (T-2345). The session executor judges with it and the shell manager starts shells with it.
  const agentTemp = agentTempDir({ dataDir: dataLayoutPaths.root, logger });
  // Shutdown `release` and the pid-file write after the port is claimed see the same path; this is path
  // math, no IO.
  const gatewayPidPath = dataLayoutPaths.gatewayPidFile;

  // Built before the runtime: `toolPolicy` is the single decider for runtime, MCP servers, and tools.
  // Building it later would leave a window where tools register without a policy.
  const skeletonNamesCell = createLateBound<Pick<SkeletonNames, "held">>();
  const { toolPolicy, globalToolRules, credentialMonitor, hookRegistry } =
    await createSecurityBundle(logger, {
      injectionScan,
      userHome,
      heldNames: (projectId) => skeletonNamesCell.require("skeletonNames").held(projectId),
    }).catch((err: unknown) => exitOnInvalidToolPolicy(err, { write: host.stderr, exit: host.exit }));

  const usageAggregator = new UsageAggregator();

  // The one wake signal of the process (T-1236): the run timeout, the web tool timeouts and the cron scheduler
  // all read sleep from it. Stopped by the shutdown resource list.
  const wakeSignal = createWakeSignal({ logger: logger.child({ component: "clock" }) });
  // Whether the network came back (T-1974): the Telegram poll reports to it, the cron scheduler asks it.
  const networkSignal = createNetworkSignal({ wake: wakeSignal, logger: logger.child({ component: "network" }) });

  return {
    env,
    configPath,
    dataLayoutPaths,
    logger,
    getLogWriteErrors,
    logWriteFailures,
    storedSecrets,
    secretSources,
    spongeConfig,
    locale,
    injectionScan,
    gatewayWorkingDir,
    developerTools,
    agentTemp,
    gatewayPidPath,
    toolPolicy,
    skeletonNamesCell,
    globalToolRules,
    credentialMonitor,
    hookRegistry,
    usageAggregator,
    wakeSignal,
    networkSignal,
  };
}

/** Once per start: values in a plain-text file, config keys that are not used, and a wrong `secrets.store`. Names only. */
function logSecretPlaces(deps: {
  readonly config: Readonly<Record<string, unknown>>;
  readonly storedSecrets: StoredSecrets;
  readonly logger: StructuredLogger;
}): void {
  const { config, storedSecrets, logger } = deps;
  if (parseSecretStoreSetting(config, process.platform).invalid) {
    logger.warn("secrets.store_setting_invalid", {
      message: "secrets.store in sponge.config.json is not usable here; new secrets go to the default place.",
    });
  }
  const list = storedSecrets.entries();
  if (list.kind !== "ok") return;
  const inFile = list.entries.filter((entry) => entry.place === "file").map((entry) => entry.name);
  if (inFile.length > 0) {
    logger.warn("secrets.kept_in_file", { names: inFile, message: "These secrets are kept in a file without encryption." });
  }
  const listed = new Set(list.entries.map((entry) => entry.name));
  const plain = configSecretNames(config).filter((name) => !listed.has(name));
  if (plain.length > 0) {
    logger.warn("secrets.config_value_plain", {
      names: plain,
      message: "sponge.config.json holds these keys in plain text. Run `sponge setup` to move them to the secret store.",
    });
  }
  const unused = configSecretNames(config).filter((name) => storedSecrets.peek(name) === "found");
  if (unused.length > 0) {
    logger.warn("secrets.config_value_unused", {
      names: unused,
      message: "sponge.config.json still holds these keys in plain text; the stored ones are used.",
    });
  }
}

export type Foundation = Awaited<ReturnType<typeof assembleFoundation>>;
