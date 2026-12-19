/**
 * entrypoints/gateway/assembly/newer-format-notice.ts
 *
 * The start-time notice for state files a newer build wrote (T-1542, user decision 2026-11-26). The stores keep
 * such a file read-only (`contracts/persisted-format.ts`) — that is silent from inside a store, and a store reads
 * its file only when a project is used — so the Gateway looks at every covered file once, after the channels are
 * attached, and tells the owner in one message on the process-wide owner path (every channel): the files belong
 * to many projects or none, like the project list notice (`app/notifications/project-registry-notice.ts`).
 *
 * An older file the start-time upgrade could not move forward (`kind: "older"`, T-1732 —
 * `platform/config/persisted-upgrade.ts`, which runs before the stores) is found by the same scan and told in its own
 * group: it is kept read-only the same way, and why it was not moved is in that pass's log.
 *
 * The config file a newer build wrote joins the same notice, first in the list (T-1615): this build starts on its
 * known sections but refuses every write to it (`platform/config/config-file.ts`). It is judged from the snapshot
 * the foundation read once, not read again, and by its own rule (`newerConfigFormat` — the version only).
 *
 * Only channels that take a process-wide owner notice (Telegram) show this one. An owner who uses the CLI alone
 * sees the same files, in the same words, in `sponge gateway status`, `sponge chat` and `sponge doctor`
 * (T-1760 — `newer-format-status.ts`, `core/text/newer-format-notice.ts`).
 *
 * The log line carries the count and the file names under each scope only (`cron.json`), never a project name
 * (A-06). A scan or send that fails is logged; the start goes on.
 */
import type { Locale } from "../../../contracts/config/locale.js";
import { errorMessage } from "../../../contracts/errors.js";
import { collectNewerFormatFiles, type NewerFormatFilesInput } from "../../../platform/config/newer-format-files.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { gatewayText } from "../gateway-text.js";

/** `config` is the config file and the content the foundation read at start (`{}` when missing). */
export type NewerFormatNoticeDeps = NewerFormatFilesInput & {
  readonly locale: Locale;
  readonly logger: StructuredLogger;
  readonly notifyOwner: (text: string) => Promise<void>;
};

/** Scans once and, when any file is newer, sends the owner one notice. Resolves when the send settled; never rejects. */
export async function announceNewerFormatFiles(deps: NewerFormatNoticeDeps): Promise<void> {
  const { files, scanError } = collectNewerFormatFiles(deps);
  // The config file is known without the scan; it is still told.
  if (scanError !== undefined) {
    deps.logger.warn("persisted.newer_format.scan_failed", { error: errorMessage(scanError) });
  }
  if (files.length === 0) return;
  deps.logger.warn("persisted.newer_format", {
    count: files.length,
    files: [...new Set(files.map((file) => file.name))].sort(),
    kinds: [...new Set(files.map((file) => file.newer.kind))].sort(),
  });
  try {
    await deps.notifyOwner(gatewayText(deps.locale).newerFormatFiles(files));
  } catch (error) {
    deps.logger.warn("persisted.newer_format.notice_failed", { error: errorMessage(error) });
  }
}
