/**
 * entrypoints/gateway/gateway-text.ts
 *
 * What the Gateway process itself tells the owner: an internal error it survived, and the one-time
 * note that schedules only run while the Gateway is up (session mode), the startup warning when no
 * provider registered, the line it writes before exiting when it cannot start (port or pid file), and the
 * notice that a store of the user's own data was found damaged (T-1318), and the startup warning that it is
 * bound beyond this machine without a token (T-1521), that a channel stopped receiving for good (T-1550), and
 * the startup notice that some state files were written by a newer build, or are older ones not moved forward, and are
 * kept read-only (T-1542, T-1732).
 * Command names, env var names and error codes are the same in both languages.
 *
 * The words are in `contracts/copy/<locale>/gateway.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";
import type { UserStore, UserStoreProblem } from "../../contracts/projects/user-store-problem.js";
import { newerFormatFilesText, type NewerFormatTextFile } from "../../core/text/newer-format-notice.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].gateway;
  // The CLI's status lines: the board words the notices a CLI also prints by itself with the very same strings.
  const cliStatus = CATALOGS[locale].sponge.gateway.status;
  const writeErrorLines = {
    gatewayLog: cliStatus.logWriteErrors,
    transcript: cliStatus.transcriptWriteErrors,
    sessionStore: cliStatus.sessionStoreWriteErrors,
    profileStore: cliStatus.profileStoreWriteErrors,
    cronLastRun: c.statusNotices.cronLastRunWriteErrors,
    systemJobState: c.statusNotices.systemJobStateWriteErrors,
    missedInbox: c.statusNotices.missedInboxWriteErrors,
  } satisfies Record<WriteFailureStore, string>;
  // How a list joins with "or" is language knowledge the runtime (ICU) already has, so the catalog holds no joiner.
  const orList = new Intl.ListFormat(locale, { type: "disjunction" });
  return {
    unhandledRejection: c.unhandledRejection,
    uncaughtException: c.uncaughtException,
    /** Appended to a crash notice: how many of the same kind were held back since the last one (T-1552). */
    crashRepeatedSuffix: (count: number): string => fillTemplate(c.crashRepeatedSuffix, { count: String(count) }),
    sessionModeCronNotice: c.sessionModeCronNotice,
    noApiKeys: (keyEnvNames: readonly string[]): string =>
      fillTemplate(c.noApiKeys, { keyEnvNames: orList.format(keyEnvNames) }),
    // Startup failure line: a fixed lead plus one cause. Error codes and OS messages go in as values, untranslated.
    startFailed: (cause: string): string => fillTemplate(c.startFailed, { cause }),
    portInUse: (port: number, code: string): string => fillTemplate(c.portInUse, { port, code }),
    portNoPermission: (port: number, code: string): string => fillTemplate(c.portNoPermission, { port, code }),
    portOpenFailed: (port: number, detail: string): string => fillTemplate(c.portOpenFailed, { port, detail }),
    pidFileWriteFailed: (detail: string): string => fillTemplate(c.pidFileWriteFailed, { detail }),
    exposedWithoutToken: c.exposedWithoutToken,
    /** A channel's receiving stopped for good (T-1550); worded like `sponge gateway status`'s polling warning. */
    channelReceiveFailed: (channel: string, path: string): string => fillTemplate(c.channelReceiveFailed, { channel, path }),
    /** The project list cannot be read, so every project's system jobs stopped; `path` is the file, left as it is (T-1520). */
    projectRegistryUnreadable: (path: string): string => fillTemplate(c.projectRegistryUnreadable, { path }),
    /** The files kept read-only because of their format; the CLI says the same words (`core/text/newer-format-notice.ts`). */
    newerFormatFiles: (files: Iterable<NewerFormatTextFile>): string => newerFormatFilesText(locale, files),
    /**
     * A store of the user's own data was found broken (moved aside to `path`), unreadable (`path` is the file)
     * (T-1318), or broken but not movable aside (`path` is the file, left and not written over — T-1344). The three stores share the rule, so they share the sentence; `store` is the label from `stores`.
     * `rejected` (T-1345) is the conversation list's alone: some entries left out, the original copied to `path`.
     */
    userStoreDamage: {
      corrupt: (project: string, store: string, path: string): string =>
        fillTemplate(c.userStoreDamage.corrupt, { project, store, path }),
      unreadable: (project: string, store: string, path: string): string =>
        fillTemplate(c.userStoreDamage.unreadable, { project, store, path }),
      quarantineFailed: (project: string, store: string, path: string): string =>
        fillTemplate(c.userStoreDamage.quarantineFailed, { project, store, path }),
      // Conversation-list entries left out (T-1345); only that store rejects single entries, so it names no store.
      rejected: (project: string, count: number, path: string): string =>
        fillTemplate(c.userStoreDamage.rejected, { project, count: String(count), path }),
      stores: c.userStoreDamage.stores satisfies Record<UserStore, string>,
    },
    /**
     * The lines of the status board (`app/notifications/status-notice-board.ts`, T-1824), worded as
     * `sponge gateway status` prints them. The lines a CLI also prints for a Gateway older than `notices` are bound
     * to that CLI's own catalog strings, so the two never differ; the lines only the board makes are the Gateway's.
     */
    statusNotices: {
      projectRegistryUnreadable: (path: string): string => fillTemplate(cliStatus.projectRegistryUnreadable, { path }),
      newerFormatFiles: (files: Iterable<NewerFormatTextFile>): string => newerFormatFilesText(locale, files),
      /** This Gateway could not read its own build identity (T-1910); `path` is the Gateway log that names the step. */
      buildIdentityUnreadable: (path: string): string => fillTemplate(c.statusNotices.buildIdentityUnreadable, { path }),
      /** Per counted store: its status line for `count` failed writes; `path` is the Gateway log. */
      writeErrors: mapStores(
        (store) =>
          (count: number, path: string): string =>
            fillTemplate(writeErrorLines[store], { count: String(count), path }),
      ),
      /** Per counted store: the owner notice sent once, at its first failed write; `path` is the Gateway log. */
      firstWriteFailure: mapStores(
        (store) =>
          (path: string): string =>
            fillTemplate(c.statusNotices.firstWriteFailure, { store: c.statusNotices.stores[store], path }),
      ),
      /** A problem its source already told the owner about, as a status line. */
      reported: (text: string): string => fillTemplate(c.statusNotices.reported, { text }),
    },
  };
}

/** The stores whose failed writes the status board counts, in display order. */
export const WRITE_FAILURE_STORES = [
  "gatewayLog",
  "transcript",
  "sessionStore",
  "profileStore",
  "cronLastRun",
  "systemJobState",
  "missedInbox",
] as const;

export type WriteFailureStore = (typeof WRITE_FAILURE_STORES)[number];

/** One function per counted store, so each store's words are looked up by name, not by an argument. */
function mapStores<F>(make: (store: WriteFailureStore) => F): Record<WriteFailureStore, F> {
  return {
    gatewayLog: make("gatewayLog"),
    transcript: make("transcript"),
    sessionStore: make("sessionStore"),
    profileStore: make("profileStore"),
    cronLastRun: make("cronLastRun"),
    systemJobState: make("systemJobState"),
    missedInbox: make("missedInbox"),
  };
}

const BY_LOCALE = mapLocales(build);

export const gatewayText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

/** The owner notice line for one user-data store problem (T-1318). */
export function userStoreDamageLine(locale: Locale, problem: UserStoreProblem): string {
  const copy = BY_LOCALE[locale].userStoreDamage;
  const label = copy.stores[problem.store];
  switch (problem.kind) {
    case "corrupt":
      return copy.corrupt(problem.projectId, label, problem.path);
    case "unreadable":
      return copy.unreadable(problem.projectId, label, problem.path);
    case "quarantine_failed":
      return copy.quarantineFailed(problem.projectId, label, problem.path);
    case "rejected":
      return copy.rejected(problem.projectId, problem.count, problem.path);
  }
}
