/**
 * platform/projects/web-grant-file.ts
 *
 * File IO for the persistent web address approvals (spec PM-33): one file per project,
 * `state/projects/<p>/web-grants.json`, in the sealed state folder the agent can neither read nor write.
 *
 * - A file that is missing, broken, unreadable or written by a newer build gives no approval, so the user is asked
 *   again; the reason is logged. A broken one is moved aside on the next write (`quarantinedFiles`); an unreadable or
 *   newer one is never written over, so an approval then fails to save and covers the one call.
 * - Nothing is written when the project's state folder is missing, so a deleted project is not revived.
 * - Calls are synchronous, so two approvals in one process cannot interleave.
 */
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../../contracts/errors.js";
import { WEB_GRANTS_VERSION, webGrantFileFormat, type WebGrantEntry } from "../../contracts/security/web-grants.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

export type WebGrantFileStoreOptions = {
  /** projectId → `web-grants.json` (`DataLayout.projectState(p).webGrantsFile`). */
  readonly file: (projectId: string) => string;
  readonly logger: StructuredLogger;
  readonly now?: () => Date;
};

export class WebGrantFileStore {
  constructor(private readonly options: WebGrantFileStoreOptions) {}

  read(projectId: string): readonly WebGrantEntry[] {
    const read = readJsonFile(this.options.file(projectId), webGrantFileFormat);
    if (read.kind === "ok") return read.value.grants;
    if (read.kind === "newer") this.options.logger.warn("web_grants.newer_format", { projectId });
    else if (read.kind !== "absent") {
      this.options.logger.warn("web_grants.unreadable", { projectId, kind: read.kind, reason: read.reason });
    }
    return [];
  }

  /** Writes what `change` returns; the same array back means nothing to write. Never throws — a failure is the result. */
  update(projectId: string, change: (grants: readonly WebGrantEntry[]) => readonly WebGrantEntry[]): boolean {
    const file = this.options.file(projectId);
    const failed = (reason: string): false => {
      this.options.logger.warn("web_grants.persist_failed", { projectId, reason });
      return false;
    };
    if (!fs.existsSync(path.dirname(file))) return failed("no-project");
    try {
      const gate = prepareJsonWrite(file, webGrantFileFormat, (this.options.now?.() ?? new Date()).getTime());
      if (gate.kind === "refuse") return failed(gate.reason);
      if (gate.backupPath !== undefined) {
        this.options.logger.warn("web_grants.quarantined", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
      }
      const current = gate.current?.grants ?? [];
      const grants = change(current);
      if (grants !== current) writeFileAtomic(file, `${JSON.stringify({ version: WEB_GRANTS_VERSION, grants }, null, 2)}\n`);
      return true;
    } catch (error) {
      return failed(errorMessage(error));
    }
  }
}
