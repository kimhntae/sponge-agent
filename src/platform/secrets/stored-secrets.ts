/**
 * platform/secrets/stored-secrets.ts
 *
 * The stored secrets as the rest of sponge sees them: the list, the two stores behind it, and what was read last.
 *
 * Reading: a name that is not on the list is `none` and no store is asked. A value read once is kept until the list says
 * it was written again, so a keychain that locks later does not stop what already works, and a value entered while the
 * Gateway runs is picked up without a restart. A failed read is never kept: the next one asks again.
 *
 * Writing goes store first, list second, and the value is read back before the list is touched, so the list never
 * names a value that is not there. Moving to another place writes the new one, then the list, then removes the old.
 */
import { DEFAULT_SECRET_ALIAS, type SecretRef } from "../../contracts/secrets/secret-name.js";
import type { SecretListEntry } from "../../contracts/secrets/secret-files.js";
import type {
  SecretPlace,
  SecretStore,
  SecretWrite,
  StoredSecret,
  StoredSecretReader,
} from "../../contracts/secrets/secret-store.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { SecretList, SecretListRead } from "./secret-list.js";

export type SavedSecret =
  /** `leftIn`: the older copy that could not be removed from its former place. */
  | { readonly ok: true; readonly movedAside?: string; readonly leftIn?: SecretPlace }
  | { readonly ok: false; readonly reason: string };

/** What the last read of a listed name came to, without the value. */
export type SecretHealth = "found" | "missing" | "unreadable";

type Kept = { readonly savedAt: string; readonly place: SecretPlace; readonly value: string };

export class StoredSecrets implements StoredSecretReader {
  private readonly kept = new Map<string, Kept>();
  private readonly health = new Map<string, SecretHealth>();
  private readonly reading = new Map<string, Promise<StoredSecret>>();
  private listReadable = true;
  private onChange: ((name: string, health: SecretHealth) => void) | undefined;

  constructor(
    private readonly deps: {
      readonly list: SecretList;
      readonly stores: Readonly<Record<SecretPlace, SecretStore>>;
      readonly logger?: StructuredLogger;
    },
  ) {}

  entries(): SecretListRead {
    return this.deps.list.read();
  }

  /** Never rejects. An unreadable list answers `unreadable` for every name: whether it was stored is not known. */
  async read(name: string): Promise<StoredSecret> {
    const list = this.deps.list.read();
    this.noteList(list);
    if (list.kind === "unreadable") return { kind: "unreadable", reason: list.reason, listUnreadable: true };
    const entry = list.entries.find((each) => each.name === name && each.alias === DEFAULT_SECRET_ALIAS);
    if (entry === undefined) {
      this.kept.delete(name);
      this.health.delete(name);
      return { kind: "none" };
    }
    const kept = this.kept.get(name);
    if (kept !== undefined && kept.savedAt === entry.savedAt && kept.place === entry.place) {
      return { kind: "found", value: kept.value };
    }
    // Two askers at once share one lookup.
    const key = `${name} ${entry.place} ${entry.savedAt}`;
    const running = this.reading.get(key);
    if (running !== undefined) return running;
    const lookup = this.lookUp(entry).finally(() => this.reading.delete(key));
    this.reading.set(key, lookup);
    return lookup;
  }

  /** Reads again every listed value that is not known to be there: one that failed, or one stored since. */
  async recheck(): Promise<void> {
    const list = this.deps.list.read();
    this.noteList(list);
    if (list.kind === "unreadable") return;
    const listed = new Set(list.entries.map((entry) => entry.name));
    for (const name of this.health.keys()) if (!listed.has(name)) this.health.delete(name);
    await Promise.all([...listed].filter((name) => this.health.get(name) !== "found").map((name) => this.read(name)));
  }

  /** The last answer for a name, without asking any store. */
  peek(name: string): SecretHealth | "none" {
    return this.health.get(name) ?? (this.listReadable ? "none" : "unreadable");
  }

  /** The last answer for every listed name that was read, and whether the list itself could be read. */
  lastHealth(): { readonly listReadable: boolean; readonly names: ReadonlyMap<string, SecretHealth> } {
    return { listReadable: this.listReadable, names: this.health };
  }

  /** `listener` hears each change of a name's health from now on, and the unhealthy ones already found. */
  connect(listener: (name: string, health: SecretHealth) => void): void {
    this.onChange = listener;
    for (const [name, health] of this.health) if (health !== "found") listener(name, health);
  }

  async save(ref: SecretRef, value: string, place: SecretPlace): Promise<SavedSecret> {
    const before = this.deps.list.read();
    const store = this.deps.stores[place];
    const wrote = await store.write(ref, value);
    if (!wrote.ok) return wrote;
    const back = await store.read(ref);
    if (back.kind !== "found" || back.value !== value) {
      return { ok: false, reason: back.kind === "unreadable" ? back.reason : "the value could not be read back" };
    }
    const listed = this.deps.list.put({ name: ref.name, alias: ref.alias, place });
    if (!listed.ok) return listed;
    const moved = listed.movedAside !== undefined ? { movedAside: listed.movedAside } : {};
    const old = before.kind === "ok" ? before.entries.find((each) => each.name === ref.name && each.alias === ref.alias) : undefined;
    if (old === undefined || old.place === place) return { ok: true, ...moved };
    const removed = await this.deps.stores[old.place].remove(ref);
    return { ok: true, ...moved, ...(removed.ok ? {} : { leftIn: old.place }) };
  }

  async remove(entry: SecretListEntry): Promise<SecretWrite> {
    const removed = await this.deps.stores[entry.place].remove(entry);
    if (!removed.ok) return removed;
    return this.deps.list.remove(entry);
  }

  private async lookUp(entry: SecretListEntry): Promise<StoredSecret> {
    const read = await this.deps.stores[entry.place].read(entry);
    if (read.kind === "found") this.kept.set(entry.name, { savedAt: entry.savedAt, place: entry.place, value: read.value });
    this.noteHealth(entry, read.kind, read.kind === "unreadable" ? read.reason : undefined);
    return read;
  }

  /** Logged and told only when it changed: a locked keychain is asked again and again. */
  private noteHealth(entry: SecretListEntry, health: SecretHealth, reason: string | undefined): void {
    const before = this.health.get(entry.name);
    this.health.set(entry.name, health);
    if (before === health) return;
    const fields = { name: entry.name, place: entry.place, ...(reason !== undefined ? { reason } : {}) };
    if (health === "unreadable") this.deps.logger?.warn("secrets.unreadable", fields);
    else if (health === "missing") this.deps.logger?.warn("secrets.missing", fields);
    else if (before !== undefined) this.deps.logger?.info("secrets.readable_again", fields);
    if (health !== "found" || before !== undefined) this.onChange?.(entry.name, health);
  }

  private noteList(list: SecretListRead): void {
    const readable = list.kind === "ok";
    if (readable !== this.listReadable) {
      if (list.kind === "unreadable") this.deps.logger?.warn("secrets.list_unreadable", { reason: list.reason });
      else this.deps.logger?.info("secrets.list_readable_again", {});
    }
    this.listReadable = readable;
  }
}
