/**
 * entrypoints/sponge/sponge-text.ts
 *
 * Every piece of copy the `sponge` command prints itself, in both languages: the help text, the
 * `sponge gateway …` reports, the lines `sponge chat` prints around the chat screen, the first-project
 * prompt, `sponge project new`, and the `sponge doctor` report. The words live in `contracts/copy/<locale>/sponge.json`; this file
 * only binds them. Copy that carries values is a function that fills the catalog template.
 *
 * The language is settled once when the `sponge` process starts and travels as `GatewayCommandDeps.text`
 * (a required field) or as an argument. No file under `entrypoints/sponge/` should hold copy of its own — a
 * string added there skips the language setting. `test/tooling/ui-copy-hangul.test.ts` catches only Hangul
 * literals, so English copy is not caught. Known English exception: the `project new` usage line in
 * `commands/project.ts` (TODO T-591). The `security audit` report takes its copy from
 * `core/security/security-audit-text.ts`.
 *
 * What to show (state decisions, line order, which lines appear) stays in the command code; only the
 * wording lives in the catalog. Marks, command names, paths and shell examples are the same in both
 * languages.
 *
 * Plain-string notes: `help` is `sponge --help` (section headings and command names are identifiers and
 * stay as they are); `entry.firstProject` is the first-project prompt, a heading and the two choices;
 * `project.viaGateway` says how the project was created (always through the Gateway) and goes inside the
 * parentheses of `project.created`; `gateway.incompatible.idle`·`busy`·`unknownActivity`·`notOurs` are the
 * indented second line under `found`/`statusFound`; `gateway.stop.serviceNote` is the two lines shown after
 * stopping a service-mode Gateway.
 *
 * The files kept read-only because of their format are worded with the Gateway's start notice, from `gateway.json`
 * (`core/text/newer-format-notice.ts`).
 *
 * Not here: the wizards' screens, the corrupt-config notice (`platform/config/config-file.ts`), and
 * error strings the OS service manager returns.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillPlural } from "../../core/text/plural.js";
import { fillTemplate } from "../../core/text/template.js";
import { PROVIDER_DESCRIPTORS } from "../../contracts/providers/descriptor.js";
import { newerFormatFilesText, type NewerFormatTextFile } from "../../core/text/newer-format-notice.js";

/** Width of the env-var column in the help's Environment section (`  PORT               Gateway …`). */
const HELP_ENV_COLUMN = 17;

/** One help line per keyed provider, from the descriptors: `  ANTHROPIC_API_KEY  Anthropic API key (…)`. */
function providerEnvLines(lineTemplate: string): string {
  return PROVIDER_DESCRIPTORS.flatMap((d) =>
    d.keyEnvName !== null && d.keyLabel !== null
      ? [`  ${d.keyEnvName.padEnd(HELP_ENV_COLUMN)}  ${fillTemplate(lineTemplate, { name: d.keyLabel })}\n`]
      : [],
  ).join("");
}

function build(locale: Locale) {
  const { providerEnvLine, ...c } = CATALOGS[locale].sponge;
  const g = c.gateway;
  const pidStr = (pid: number): string => String(pid);
  const headline = (state: string): string => fillTemplate(g.status.headline, { state });
  const notRunningState = (mode: string): string => fillTemplate(g.status.notRunningState, { mode });
  const runningState = (pid: number, mode: string): string => fillTemplate(g.status.runningState, { pid: pidStr(pid), mode });
  const helpProviderEnvLines = providerEnvLines(providerEnvLine);
  return {
    ...c,
    /** The caller passes the real config file path — it follows `SPONGE_DATA_DIR`, so the copy cannot hold it. */
    help: (configFile: string): string =>
      fillTemplate(c.help, { providerEnvLines: helpProviderEnvLines, configFile }),

    chat: {
      ...c.chat,
      cliStartFailed: (error: string): string => fillTemplate(c.chat.cliStartFailed, { error }),
    },

    entry: {
      ...c.entry,
      unknownCommand: (command: string): string => fillTemplate(c.entry.unknownCommand, { command }),
      projectCreated: (id: string): string => fillTemplate(c.entry.projectCreated, { id }),
      /** The first-project question skipped because the project list at `path` cannot be read (T-1617). */
      firstProjectUnreadable: (path: string): string => fillTemplate(c.entry.firstProjectUnreadable, { path }),
    },

    project: {
      ...c.project,
      badName: (name: string): string => fillTemplate(c.project.badName, { name }),
      created: (id: string, route: string): string => fillTemplate(c.project.created, { id, route }),
      /** Shown in place of the RPC helper's own message when the Gateway did not answer in time. */
      rpcTimeout: (method: string): string => fillTemplate(c.project.rpcTimeout, { method }),
    },

    doctor: {
      ...c.doctor,
      header: (dataDir: string): string => fillTemplate(c.doctor.header, { dataDir }),
      cronLocation: (name: string): string => fillTemplate(c.doctor.cronLocation, { name }),
      /**
       * One line per (place, line, removed tool), ending with what to use instead — the caller passes that
       * sentence from `replacements`, keyed by the tool name.
       */
      hit: (project: string, location: string, line: number, name: string, replacement: string): string =>
        fillTemplate(c.doctor.hit, { project, location, line: String(line), name, replacement }),
      unreadable: (project: string, location: string, reason: string): string =>
        fillTemplate(c.doctor.unreadable, { project, location, reason }),
      /** A config entry skipped for a wrong field type: the file and the dotted place in it, never the value. */
      configInvalid: (file: string, path: string): string => fillTemplate(c.doctor.configInvalid, { file, path }),
      /** What an unreadable project list stops (T-1520), said after the line naming the file. */
      registryUnreadable: (path: string): string => fillTemplate(c.doctor.registryUnreadable, { path }),
      /** The files kept read-only because of their format, in the words of the Gateway's start notice (T-1760). */
      newerFormatFiles: (files: Iterable<NewerFormatTextFile>): string => newerFormatFilesText(locale, files),
      /** The browser tools' line (T-046): where Chrome is, or — from `browserReasons` — why they cannot run here. */
      browserReady: (path: string): string => fillTemplate(c.doctor.browserReady, { path }),
      browserUnavailable: (reason: string): string => fillTemplate(c.doctor.browserUnavailable, { reason }),
    },

    setup: {
      ...c.setup,
      failed: (message: string): string => fillTemplate(c.setup.failed, { message }),
      /** Failure details handed to the wizard's result screen. */
      noResponse: (seconds: number): string => fillTemplate(c.setup.noResponse, { seconds: String(seconds) }),
      stuck: (pid: number): string => fillTemplate(c.setup.stuck, { pid: pidStr(pid) }),
      resumeFailed: (message: string): string => fillTemplate(c.setup.resumeFailed, { message }),
      /** `reason` names the file. */
      secretListUnreadable: (reason: string): string => fillTemplate(c.setup.secretListUnreadable, { reason }),
    },

    gateway: {
      ...g,
      unknownSubcommand: (sub: string): string => fillTemplate(g.unknownSubcommand, { sub }),
      reason: {
        ...g.reason,
        cron: (jobs: number): string => fillPlural(locale, g.reason.cron, jobs, { jobs: String(jobs) }),
        run: (runs: number): string => fillPlural(locale, g.reason.run, runs, { runs: String(runs) }),
        maintenance: (jobs: number): string =>
          fillPlural(locale, g.reason.maintenance, jobs, { jobs: String(jobs) }),
      },

      chatStart: {
        connected: (mode: string): string => fillTemplate(g.chatStart.connected, { mode }),
        serviceStarted: (mode: string): string => fillTemplate(g.chatStart.serviceStarted, { mode }),
        sessionStarted: (mode: string): string => fillTemplate(g.chatStart.sessionStarted, { mode }),
      },
      chatExit: {
        ...g.chatExit,
        staying: (pid: number, reasons: string): string =>
          fillTemplate(g.chatExit.staying, { pid: pidStr(pid), reasons }),
      },

      status: {
        ...g.status,
        /** The two state sentences alone, as they read beside the face; `notRunning`·`running` head them. */
        notRunningState,
        runningState,
        notRunning: (mode: string): string => headline(notRunningState(mode)),
        running: (pid: number, mode: string): string => headline(runningState(pid, mode)),
        /** The pid file could not be read (`code` is the OS code), so the state is unknown (T-1949). */
        unobservable: (path: string, code: string): string => fillTemplate(g.status.unobservable, { path, code }),
        foreignOnPort: (port: string, pid: number): string =>
          fillTemplate(g.status.foreignOnPort, { port, pid: pidStr(pid) }),
        portTaken: (port: string): string => fillTemplate(g.status.portTaken, { port }),
        responderIsForeign: (port: string, pid: number): string =>
          fillTemplate(g.status.responderIsForeign, { port, pid: pidStr(pid) }),
        reasons: (reasons: string): string => fillTemplate(g.status.reasons, { reasons }),
        systemJob: (job: string, scope: string, last: string, next: string, running: string, failing: string): string =>
          fillTemplate(g.status.systemJob, { job, scope, last, next, running, failing }),
        systemJobProjects: (count: number): string =>
          fillPlural(locale, g.status.systemJobProjects, count, { count: String(count) }),
        systemJobFailing: (list: string): string => fillTemplate(g.status.systemJobFailing, { list }),
        systemJobFailingEntry: (project: string, failures: number): string =>
          fillTemplate(g.status.systemJobFailingEntry, { project, failures: String(failures) }),
        definition: (path: string): string => fillTemplate(g.status.definition, { path }),
        definitionStale: (path: string): string => fillTemplate(g.status.definitionStale, { path }),
        /** A service registered for another data folder keeps this folder out of always-on mode (T-1911). */
        foreignService: (dataDir: string, definitionPath: string): string =>
          fillTemplate(g.status.foreignService, { dataDir, definitionPath }),
        logWriteErrors: (count: number, path: string): string =>
          fillTemplate(g.status.logWriteErrors, { count: String(count), path }),
        pollingFailed: (channel: string, path: string): string => fillTemplate(g.status.pollingFailed, { channel, path }),
        /** The project list cannot be read, so every project's system jobs stopped (T-1520); `path` is the file. */
        projectRegistryUnreadable: (path: string): string => fillTemplate(g.status.projectRegistryUnreadable, { path }),
        /** The files kept read-only because of their format, in the words of the Gateway's start notice (T-1760). */
        newerFormatFiles: (files: Iterable<NewerFormatTextFile>): string => newerFormatFilesText(locale, files),
        /** Conversation-record lines lost to failed writes since the Gateway started (T-1544); `path` is the log. */
        transcriptWriteErrors: (count: number, path: string): string =>
          fillTemplate(g.status.transcriptWriteErrors, { count: String(count), path }),
        /** Session store file writes that failed since start (T-1544); `path` is the log. */
        sessionStoreWriteErrors: (count: number, path: string): string =>
          fillTemplate(g.status.sessionStoreWriteErrors, { count: String(count), path }),
        /** Auth profile state writes (error counts, cooldowns) that failed since start (T-1582); `path` is the log. */
        profileStoreWriteErrors: (count: number, path: string): string =>
          fillTemplate(g.status.profileStoreWriteErrors, { count: String(count), path }),
        pollingRestarting: (channel: string, path: string): string =>
          fillTemplate(g.status.pollingRestarting, { channel, path }),
        bootLog: (path: string): string => fillTemplate(g.status.bootLog, { path }),
        log: (path: string): string => fillTemplate(g.status.log, { path }),
      },

      failure: {
        ...g.failure,
        foreign: (port: string, pid: number): string => fillTemplate(g.failure.foreign, { port, pid: pidStr(pid) }),
        foreignHint: (pid: number): string => fillTemplate(g.failure.foreignHint, { pid: pidStr(pid) }),
        portTaken: (port: string): string => fillTemplate(g.failure.portTaken, { port }),
        serviceStart: (error: string): string => fillTemplate(g.failure.serviceStart, { error }),
        spawnError: (error: string): string => fillTemplate(g.failure.spawnError, { error }),
        unresponsive: (pid: number, logPath: string): string =>
          fillTemplate(g.failure.unresponsive, { pid: pidStr(pid), logPath }),
        startFailed: (logPath: string): string => fillTemplate(g.failure.startFailed, { logPath }),
        sealedStart: (reason: string): string => fillTemplate(g.failure.sealedStart, { reason }),
        bootLog: (path: string): string => fillTemplate(g.failure.bootLog, { path }),
        bootLogUnavailable: (reason: string): string => fillTemplate(g.failure.bootLogUnavailable, { reason }),
        slowStart: (seconds: number): string => fillTemplate(g.failure.slowStart, { seconds: String(seconds) }),
        /** Load values arrive already formatted (`gateway.ts` rounds them). */
        loadLine: (load1: string, load5: string, load15: string, cpus: number): string =>
          fillTemplate(g.failure.loadLine, { load1, load5, load15, cpus: String(cpus) }),
      },
      /** The Gateway started but its boot log could not be opened. */
      bootLogUnavailable: (reason: string): string => fillTemplate(g.bootLogUnavailable, { reason }),

      start: {
        serviceStarted: (pid: string, mode: string): string => fillTemplate(g.start.serviceStarted, { pid, mode }),
        sessionStarted: (pid: string, mode: string): string => fillTemplate(g.start.sessionStarted, { pid, mode }),
        already: (pid: string): string => fillTemplate(g.start.already, { pid }),
        serviceDelayed: (seconds: number): string => fillTemplate(g.start.serviceDelayed, { seconds: String(seconds) }),
      },

      stop: {
        ...g.stop,
        stuck: (pid: number): string => fillTemplate(g.stop.stuck, { pid: pidStr(pid) }),
        stopped: (pid: number): string => fillTemplate(g.stop.stopped, { pid: pidStr(pid) }),
        servicePendingFailed: (error: string): string => fillTemplate(g.stop.servicePendingFailed, { error }),
        foreignStillUp: (port: string, pid: number): string =>
          fillTemplate(g.stop.foreignStillUp, { port, pid: pidStr(pid) }),
      },

      restart: {
        stuck: (pid: number): string => fillTemplate(g.restart.stuck, { pid: pidStr(pid) }),
      },

      incompatible: {
        ...g.incompatible,
        protocol: (gateway: number, cli: number): string =>
          fillTemplate(g.incompatible.protocol, { gateway: String(gateway), cli: String(cli) }),
        found: (port: string, protocol: string): string => fillTemplate(g.incompatible.found, { port, protocol }),
        statusFound: (port: string, protocol: string): string =>
          fillTemplate(g.incompatible.statusFound, { port, protocol }),
        busy: (activity: string): string => fillTemplate(g.incompatible.busy, { activity }),
        clients: (clients: number): string =>
          fillPlural(locale, g.incompatible.clients, clients, { clients: String(clients) }),
        notOurs: (port: string): string => fillTemplate(g.incompatible.notOurs, { port }),
        stillIncompatible: (protocol: string): string => fillTemplate(g.incompatible.stillIncompatible, { protocol }),
        restarting: (pid: number): string => fillTemplate(g.incompatible.restarting, { pid: pidStr(pid) }),
      },

      install: {
        ...g.install,
        stuck: (pid: number): string => fillTemplate(g.install.stuck, { pid: pidStr(pid) }),
        stoppedFirst: (pid: number): string => fillTemplate(g.install.stoppedFirst, { pid: pidStr(pid) }),
        failed: (error: string): string => fillTemplate(g.install.failed, { error }),
        registered: (definitionPath: string): string => fillTemplate(g.install.registered, { definitionPath }),
        apiKeys: (configFile: string): string => fillTemplate(g.install.apiKeys, { configFile }),
        bootFailureLog: (path: string): string => fillTemplate(g.install.bootFailureLog, { path }),
        notResponding: (seconds: number, logPath: string): string =>
          fillTemplate(g.install.notResponding, { seconds: String(seconds), logPath }),
        foreign: (dataDir: string, port: number, definitionPath: string): string =>
          fillTemplate(g.install.foreign, { dataDir, port: String(port), definitionPath }),
      },

      /** Possible cause appended when a registered service did not respond and runs from a guarded folder. */
      protectedFolderHint: (folder: string): string => fillTemplate(g.protectedFolderHint, { folder }),

      uninstall: {
        ...g.uninstall,
        failed: (error: string): string => fillTemplate(g.uninstall.failed, { error }),
        removed: (definitionPath: string): string => fillTemplate(g.uninstall.removed, { definitionPath }),
        foreign: (dataDir: string, port: number, definitionPath: string): string =>
          fillTemplate(g.uninstall.foreign, { dataDir, port: String(port), definitionPath }),
      },
    },
  };
}

const BY_LOCALE = mapLocales(build);

export type SpongeText = ReturnType<typeof build>;

export const spongeText = (locale: Locale): SpongeText => BY_LOCALE[locale];
