/**
 * platform/secrets/file-store.ts
 *
 * Secrets in a file of sponge's own (`state/secret-values.json`), in plain text and readable by the owner only. A broken
 * file is not moved aside and started over, unlike sponge's other state files: it may still hold the other keys, so
 * reads say "unreadable" and writes are refused until the user looks at it.
 */
import type { SecretRef } from "../../contracts/secrets/secret-name.js";
import type { SecretRead, SecretStore, SecretWrite } from "../../contracts/secrets/secret-store.js";
import {
  SECRET_VALUES_VERSION,
  secretValuesFileFormat,
  type SecretValuesFile,
} from "../../contracts/secrets/secret-files.js";
import { errorCode } from "../../contracts/errors.js";
import { isStorableSecret } from "../../core/secrets/secret-value.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { readJsonFile } from "../fs/json-file.js";

type Item = SecretValuesFile["values"][number];

export class FileSecretStore implements SecretStore {
  readonly place = "file";

  constructor(private readonly file: string) {}

  async read(ref: SecretRef): Promise<SecretRead> {
    const items = this.items();
    if (!items.ok) return { kind: "unreadable", reason: items.reason };
    const item = items.value.find((each) => isFor(each, ref));
    return item === undefined ? { kind: "missing" } : { kind: "found", value: item.value };
  }

  async write(ref: SecretRef, value: string): Promise<SecretWrite> {
    if (!isStorableSecret(value)) return { ok: false, reason: "the value cannot be stored" };
    return this.change((items) => [...items.filter((each) => !isFor(each, ref)), { name: ref.name, alias: ref.alias, value }]);
  }

  async remove(ref: SecretRef): Promise<SecretWrite> {
    return this.change((items) => (items.some((each) => isFor(each, ref)) ? items.filter((each) => !isFor(each, ref)) : items));
  }

  private change(next: (items: readonly Item[]) => readonly Item[]): SecretWrite {
    const items = this.items();
    if (!items.ok) return items;
    const values = next(items.value);
    if (values === items.value) return { ok: true };
    try {
      writeFileAtomic(this.file, `${JSON.stringify({ version: SECRET_VALUES_VERSION, values }, null, 2)}\n`, { mode: 0o600 });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: `${this.file}: ${errorCode(error) ?? "write failed"}` };
    }
  }

  private items(): { readonly ok: true; readonly value: readonly Item[] } | { readonly ok: false; readonly reason: string } {
    const read = readJsonFile(this.file, secretValuesFileFormat);
    if (read.kind === "ok") return { ok: true, value: read.value.values };
    if (read.kind === "absent") return { ok: true, value: [] };
    // Only the kind: a schema message is about the content.
    return { ok: false, reason: `${this.file}: ${read.kind}` };
  }
}

function isFor(item: Item, ref: SecretRef): boolean {
  return item.name === ref.name && item.alias === ref.alias;
}
