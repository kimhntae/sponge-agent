/**
 * platform/secrets/secret-list.ts
 *
 * The list of stored secrets (`state/secrets.json`, `contracts/secrets/secret-files.ts`). It holds no value, so a broken
 * one is moved aside and started over like sponge's other state files; one a newer build wrote is never written.
 */
import {
  SECRET_LIST_VERSION,
  secretListFileFormat,
  type SecretListEntry,
} from "../../contracts/secrets/secret-files.js";
import type { SecretRef } from "../../contracts/secrets/secret-name.js";
import { errorCode } from "../../contracts/errors.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile } from "../fs/json-file.js";

export type SecretListRead =
  | { readonly kind: "ok"; readonly entries: readonly SecretListEntry[] }
  | { readonly kind: "unreadable"; readonly reason: string };

export type SecretListWrite =
  /** `movedAside`: the list was broken; the old file is there now. */
  | { readonly ok: true; readonly movedAside?: string }
  | { readonly ok: false; readonly reason: string };

export class SecretList {
  constructor(
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  read(): SecretListRead {
    const read = readJsonFile(this.file, secretListFileFormat);
    if (read.kind === "ok") return { kind: "ok", entries: read.value.secrets };
    if (read.kind === "absent") return { kind: "ok", entries: [] };
    return { kind: "unreadable", reason: `${this.file}: ${read.kind}` };
  }

  put(entry: Omit<SecretListEntry, "savedAt">): SecretListWrite {
    const savedAt = this.now().toISOString();
    return this.change((entries) => [...entries.filter((each) => !isFor(each, entry)), { ...entry, savedAt }]);
  }

  remove(ref: SecretRef): SecretListWrite {
    return this.change((entries) => entries.filter((each) => !isFor(each, ref)));
  }

  private change(next: (entries: readonly SecretListEntry[]) => readonly SecretListEntry[]): SecretListWrite {
    const gate = prepareJsonWrite(this.file, secretListFileFormat, this.now().getTime());
    if (gate.kind === "refuse") return { ok: false, reason: `${this.file}: ${gate.cause}` };
    try {
      const secrets = next(gate.current?.secrets ?? []);
      writeFileAtomic(this.file, `${JSON.stringify({ version: SECRET_LIST_VERSION, secrets }, null, 2)}\n`, { mode: 0o600 });
      return { ok: true, ...(gate.backupPath !== undefined ? { movedAside: gate.backupPath } : {}) };
    } catch (error) {
      return { ok: false, reason: `${this.file}: ${errorCode(error) ?? "write failed"}` };
    }
  }
}

function isFor(entry: SecretRef, ref: SecretRef): boolean {
  return entry.name === ref.name && entry.alias === ref.alias;
}
