/**
 * platform/config/newer-format-files.ts
 *
 * The one list of files this build keeps read-only because of their format: the config file first (T-1615), then
 * what the state file scan finds (`persisted-format-scan.ts`). Everyone who tells the owner about these files takes
 * the list from here — the Gateway's start notice, its `status` RPC (shown by `sponge gateway status` and
 * `sponge chat`) and `sponge doctor` (T-1760) — so none of them leaves the config file out.
 *
 * The caller hands in the config content it wants judged: the start notice the snapshot the Gateway started on, the
 * others the file as it is now. The config has its own rule (`newerConfigFormat` — the version only); a config that
 * is broken or missing is not this list's news.
 *
 * A scan that fails does not throw: it comes back as `scanError` next to what is known without it, and the caller
 * says so in its own way (a log line, a doctor line).
 */
import path from "node:path";
import { newerConfigFormat } from "../../contracts/config/wizard-config.js";
import type { DataLayout } from "../../core/config/data-layout.js";
import { findNewerFormatFiles, type NewerFormatFile } from "./persisted-format-scan.js";

export type NewerFormatFilesInput = {
  readonly layout: DataLayout;
  /** The config file and its content (`{}` when missing). Unset: not checked. */
  readonly config?: { readonly path: string; readonly raw: Readonly<Record<string, unknown>> };
  /** Replaces the scan (tests). */
  readonly find?: (layout: DataLayout) => NewerFormatFile[];
};

export type NewerFormatFiles = {
  readonly files: readonly NewerFormatFile[];
  /** Why the state files could not be scanned; `files` then holds at most the config file. */
  readonly scanError?: unknown;
};

/** Collects the files. Reads only; never throws. */
export function collectNewerFormatFiles(input: NewerFormatFilesInput): NewerFormatFiles {
  const files: NewerFormatFile[] = [];
  const configNewer = input.config === undefined ? undefined : newerConfigFormat(input.config.raw);
  if (input.config !== undefined && configNewer !== undefined) {
    files.push({ path: input.config.path, name: path.basename(input.config.path), newer: configNewer });
  }
  try {
    files.push(...(input.find ?? findNewerFormatFiles)(input.layout));
  } catch (error) {
    return { files, scanError: error };
  }
  return { files };
}
