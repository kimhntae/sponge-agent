/**
 * entrypoints/gateway/assembly/newer-format-status.ts
 *
 * The `status` RPC's `newerFormatFiles` (T-1760, user decision 2026-11-30): the files this Gateway keeps read-only
 * because of their format, for an owner who has no channel the start notice reaches (`newer-format-notice.ts`).
 * `sponge gateway status` and `sponge chat` show it.
 *
 * Read afresh on every call, the config file too: the stores judge a file again right before they write it
 * (`platform/fs/json-file.ts`), so what is on disk now is what is read-only now, and the line goes away once the
 * file is put back. The start notice keeps judging the snapshot the Gateway started on.
 *
 * A scan that fails is logged and does not fail `status` — the CLI judges the Gateway by that answer. A config file
 * that is broken or missing is not this field's news; `sponge gateway status` has its own line for a broken one.
 */
import { errorMessage } from "../../../contracts/errors.js";
import type { NewerFormatFileStatus } from "../../../contracts/gateway/payloads.js";
import type { DataLayout } from "../../../core/config/data-layout.js";
import { readConfigSnapshot } from "../../../platform/config/config-file.js";
import { collectNewerFormatFiles } from "../../../platform/config/newer-format-files.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

export type NewerFormatStatusDeps = {
  readonly layout: DataLayout;
  readonly configPath: string;
  readonly logger: StructuredLogger;
};

/** The files read-only now, as `status` carries them. Never rejects. */
export async function readNewerFormatStatus(deps: NewerFormatStatusDeps): Promise<NewerFormatFileStatus[]> {
  const { raw } = await readConfigSnapshot(deps.configPath);
  const { files, scanError } = collectNewerFormatFiles({
    layout: deps.layout,
    config: { path: deps.configPath, raw },
  });
  if (scanError !== undefined) {
    deps.logger.warn("persisted.newer_format.scan_failed", { error: errorMessage(scanError) });
  }
  return files.map((file) => ({
    path: file.path,
    kind: file.newer.kind,
    ...(file.consequence !== undefined ? { consequence: file.consequence } : {}),
  }));
}
