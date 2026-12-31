/**
 * entrypoints/gateway/assembly/status-notices.ts
 *
 * Builds the Gateway's status board (`app/notifications/status-notice-board.ts`, T-1824) and is the one place its
 * notices are registered — what is registered here reaches `sponge gateway status`, the `sponge chat` attach notice,
 * `sponge doctor` (through the `status` RPC's `notices`) and the owner notice.
 *
 * Made right after the foundation, before the stores: each counted store gets its `WriteFailureCount` at
 * construction, and the stores that report a damaged file get the reporters below. `register` then lays the notices
 * out in display order once the project store exists. `start.ts` connects the owner notice path once the channels
 * are attached.
 *
 * To add a notice: an id in `contracts/gateway/status-notices.ts`, its words in the Gateway's copy
 * (`gateway-text.ts` `statusNotices`), and one registration below. No display needs a change.
 */
import { STATUS_NOTICE_ID } from "../../../contracts/gateway/status-notices.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { UserStoreProblem } from "../../../contracts/projects/user-store-problem.js";
import type { DataLayout } from "../../../core/config/data-layout.js";
import { StatusNoticeBoard } from "../../../app/notifications/status-notice-board.js";
import { configSecretNames } from "../../../contracts/config/config-secrets.js";
import { secretText } from "../../../core/secrets/secret-text.js";
import { loadWizardConfig } from "../../../platform/config/wizard-config-store.js";
import type { SecretHealth, StoredSecrets } from "../../../platform/secrets/stored-secrets.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { WriteFailureCount } from "../../../platform/observability/write-failure-count.js";
import { readNewerFormatStatus } from "./newer-format-status.js";
import { gatewayText, userStoreDamageLine, type WriteFailureStore } from "../gateway-text.js";

/** The stores whose counts are made here, in display order; the Gateway log's count is the foundation's (its sink exists first). */
const COUNTED_STORES = ["transcript", "sessionStore", "profileStore", "cronLastRun", "systemJobState", "missedInbox"] as const;
type CountedStore = (typeof COUNTED_STORES)[number];

export function assembleStatusNotices(deps: {
  readonly logger: StructuredLogger;
  readonly locale: Locale;
  readonly dataLayoutPaths: DataLayout;
  readonly configPath: string;
  /** The Gateway log sink's count; absent when the Gateway does not log to a file (tests). */
  readonly logWriteFailures: WriteFailureCount | undefined;
}) {
  const { logger, locale, dataLayoutPaths, configPath, logWriteFailures } = deps;
  const text = gatewayText(locale).statusNotices;
  const logPath = dataLayoutPaths.gatewayLogFile;
  const board = new StatusNoticeBoard({ logger: logger.child({ component: "status-notices" }) });
  const writeFailures: Record<CountedStore, WriteFailureCount> = {
    transcript: new WriteFailureCount(),
    sessionStore: new WriteFailureCount(),
    profileStore: new WriteFailureCount(),
    cronLastRun: new WriteFailureCount(),
    systemJobState: new WriteFailureCount(),
    missedInbox: new WriteFailureCount(),
  };
  const countWrites = (store: WriteFailureStore, failures: WriteFailureCount): void => {
    board.countWrites(STATUS_NOTICE_ID[store], failures, {
      line: (count) => text.writeErrors[store](count, logPath),
      ownerLine: text.firstWriteFailure[store](logPath),
    });
  };

  // From the last reads: asking a locked keychain here would hold every `status` until its time limit. The config file
  // is read afresh, so its line goes once the keys are deleted from it.
  const watchSecrets = (stored: Pick<StoredSecrets, "lastHealth">): void => {
    const secrets = secretText(locale).status;
    const namesThatAre = (health: SecretHealth): string[] =>
      [...stored.lastHealth().names].filter(([, each]) => each === health).map(([name]) => name);
    board.watch(STATUS_NOTICE_ID.secretsUnreadable, () => {
      if (!stored.lastHealth().listReadable) return secrets.listUnreadable(dataLayoutPaths.secretListFile);
      const names = namesThatAre("unreadable");
      return names.length > 0 ? secrets.unreadable(names.join(", ")) : undefined;
    });
    board.watch(STATUS_NOTICE_ID.secretsMissing, () => {
      const names = namesThatAre("missing");
      return names.length > 0 ? secrets.missing(names.join(", ")) : undefined;
    });
    board.watch(STATUS_NOTICE_ID.secretsConfigUnused, async () => {
      const found = new Set(namesThatAre("found"));
      if (found.size === 0) return undefined;
      const names = configSecretNames(await loadWizardConfig(configPath, { logger })).filter((name) => found.has(name));
      return names.length > 0 ? secrets.configUnused(names.join(", "), configPath) : undefined;
    });
  };

  return {
    board,
    writeFailures,
    /**
     * Registers every notice, in the order the displays show them: what stops work first, then lost writes, then
     * the problems already told this start (those slots open at their first report).
     */
    register(sources: {
      readonly registryUnreadable: () => boolean;
      readonly buildIdentityUnreadable?: () => boolean;
      readonly storedSecrets?: Pick<StoredSecrets, "lastHealth">;
    }): void {
      board.watch(STATUS_NOTICE_ID.projectRegistry, () =>
        sources.registryUnreadable() ? text.projectRegistryUnreadable(dataLayoutPaths.projectRegistryFile) : undefined,
      );
      // Read afresh too, the config file included (`newer-format-status.ts`): the line goes once the files are fixed.
      board.watch(STATUS_NOTICE_ID.newerFormat, async () => {
        const files = await readNewerFormatStatus({ layout: dataLayoutPaths, configPath, logger });
        return files.length > 0
          ? text.newerFormatFiles(
              files.map(({ path, kind, consequence }) => ({
                path,
                newer: { kind },
                ...(consequence !== undefined ? { consequence } : {}),
              })),
            )
          : undefined;
      });
      // Read once at start, so the line stays until the Gateway restarts on a readable build.
      board.watch(STATUS_NOTICE_ID.buildIdentity, () =>
        sources.buildIdentityUnreadable?.() ? text.buildIdentityUnreadable(logPath) : undefined,
      );
      if (sources.storedSecrets) watchSecrets(sources.storedSecrets);
      if (logWriteFailures) countWrites("gatewayLog", logWriteFailures);
      for (const store of COUNTED_STORES) countWrites(store, writeFailures[store]);
    },
    /** A user-data store's problem, in the owner notice's words (that notice goes out on its own path). */
    reportUserStoreDamage: (problem: UserStoreProblem): void => {
      board.record(STATUS_NOTICE_ID.userStoreDamage, text.reported(userStoreDamageLine(locale, problem)));
    },
    /** A schedule store's problem, in the scheduler's owner notice words (that notice goes out on its own path). */
    reportCronStoreProblem: (line: string): void => {
      board.record(STATUS_NOTICE_ID.cronStore, text.reported(line));
    },
  };
}

export type StatusNotices = ReturnType<typeof assembleStatusNotices>;
