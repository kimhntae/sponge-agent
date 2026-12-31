/**
 * platform/config/save-setup.ts
 *
 * Setup's side of the secret store (T-2433): the stored values are read before the wizard opens, and saving puts every
 * key in the store and leaves none in the config file.
 *
 * The order keeps every key somewhere, wherever it stops:
 *
 * 1. the config file is read for writing first, so one that will be refused changes nothing;
 * 2. each value goes into the store, is read back and listed (`StoredSecrets.save`), the bot token last;
 * 3. one write of the config file saves the settings and takes the keys out.
 *
 * Between 2 and 3 a key is in both places, and the store is read first, so nothing changes for a Gateway that runs. A
 * failure in 2 leaves the config file as it was.
 *
 * A key is taken out only when the store holds a value for it and the file still says what it said when the wizard
 * opened. What stays behind, and why, is returned for the user to be told.
 */
import { withConfigSecret, withoutConfigSecret, writtenConfigSecret } from "../../contracts/config/config-secrets.js";
import { parseProviderSections } from "../../contracts/config/provider-channel-config.js";
import { parseSecretStoreSetting } from "../../contracts/config/secrets-config.js";
import type { WizardConfig } from "../../contracts/config/wizard-config.js";
import { errorCode } from "../../contracts/errors.js";
import { asRecord } from "../../contracts/parse.js";
import { DEFAULT_SECRET_ALIAS, KNOWN_SECRETS, type KnownSecret } from "../../contracts/secrets/secret-name.js";
import type { SecretPlace, StoredSecret } from "../../contracts/secrets/secret-store.js";
import type { SecretListEntry } from "../../contracts/secrets/secret-files.js";
import { readSecretInput, isStorableSecret } from "../../core/secrets/secret-value.js";
import { startingConfig, type SecretChanges, type SetupSecrets } from "../../core/setup/setup-secrets.js";
import type { StoredSecrets } from "../secrets/stored-secrets.js";
import { readConfigForWrite } from "./config-file.js";
import { loadWizardConfig, saveWizardConfig } from "./wizard-config-store.js";

export type SetupSaveRequest = {
  readonly config: WizardConfig;
  readonly skillSwitches: Readonly<Record<string, boolean>>;
  readonly changes: SecretChanges;
  /** Where the keys go; absent when setup had none to keep, and then `secrets.store` is not written. */
  readonly place: SecretPlace | undefined;
};

/** Something the save could not finish with. The settings are saved all the same. */
export type SetupLeftover = {
  readonly name: string;
  readonly kind:
    /** The store could not be read: the value stays where it is. */
    | "unreadable"
    /** The store does not take this value: it stays in the config file, in use. */
    | "not_storable"
    /** The config file was given another value while the wizard was open: that one stays there. */
    | "changed_meanwhile"
    /** Stored in the new place; the copy in the old one could not be removed. */
    | "old_copy"
    /** Emptied in the wizard, but the store would not remove it: it is still used. */
    | "not_removed";
};

/** A key could not be stored, so the config file was not touched. `saved`: the ones already in the store. */
export class SetupSecretError extends Error {
  constructor(
    readonly secretName: string,
    readonly problem: "not_storable" | "store_failed" | "list_unreadable",
    readonly saved: readonly string[],
    /** The store's own words, never the value. */
    readonly detail?: string,
  ) {
    super(`secret not stored: ${secretName} (${problem})`);
    this.name = "SetupSecretError";
  }
}

export type SetupStart = {
  /** The config with the stored values laid over it, for the screens only. */
  readonly config: Record<string, unknown>;
  readonly secrets: SetupSecrets;
  readonly save: SaveSetup;
};

export type SaveSetup = (request: SetupSaveRequest) => Promise<readonly SetupLeftover[]>;

type SecretStorage = Pick<StoredSecrets, "entries" | "read" | "save" | "remove">;

/** Reads what the wizard starts from. The stores are asked only for names on the list, all at once. */
export async function openSetup(deps: {
  readonly configPath: string;
  readonly stored: SecretStorage;
  readonly platform: NodeJS.Platform;
}): Promise<SetupStart> {
  const { configPath, stored, platform } = deps;
  const config = await loadWizardConfig(configPath);
  const reads = new Map<string, StoredSecret>(
    await Promise.all(KNOWN_SECRETS.map(async ({ name }) => [name, await stored.read(name)] as const)),
  );
  const start = startingConfig({
    config,
    reads,
    place: parseSecretStoreSetting(config, platform).place,
    keychainAvailable: platform === "darwin",
  });
  return { ...start, save: (request) => saveSetup({ configPath, stored, opened: config }, request) };
}

/** What becomes of one secret's field in the config file. */
type FieldPlan = { readonly secret: KnownSecret; readonly keep: boolean };

async function saveSetup(
  deps: { readonly configPath: string; readonly stored: SecretStorage; readonly opened: Readonly<Record<string, unknown>> },
  request: SetupSaveRequest,
): Promise<readonly SetupLeftover[]> {
  const { configPath, stored, opened } = deps;
  const { entered, cleared } = request.changes;
  const now = await readConfigForWrite(configPath);
  const list = stored.entries();
  if (list.kind !== "ok") throw new SetupSecretError("", "list_unreadable", [], list.reason);
  const listed = new Map<string, SecretListEntry>(
    list.entries.filter((entry) => entry.alias === DEFAULT_SECRET_ALIAS).map((entry) => [entry.name, entry]),
  );

  // Every new value is looked at before the first is stored.
  const values = new Map<string, string>();
  for (const [name, raw] of entered) {
    const input = readSecretInput(raw);
    if (!input.ok) throw new SetupSecretError(name, "not_storable", []);
    values.set(name, input.value);
  }

  const leftovers: SetupLeftover[] = [];
  const saved: string[] = [];
  const store = async (name: string, value: string, place: SecretPlace): Promise<void> => {
    const result = await stored.save({ name, alias: DEFAULT_SECRET_ALIAS }, value, place).catch((error: unknown) => ({
      ok: false as const,
      // The message could quote what was being written.
      reason: errorCode(error) ?? "unknown",
    }));
    if (!result.ok) throw new SetupSecretError(name, "store_failed", saved, result.reason);
    saved.push(name);
    if (result.leftIn !== undefined) leftovers.push({ name, kind: "old_copy" });
  };

  const offInConfig = parseProviderSections(now).entries;
  const picked = (secret: KnownSecret): boolean =>
    secret.use.kind !== "provider" || request.config.providers[secret.use.id] !== undefined;
  const fields: FieldPlan[] = [];
  // The bot token last: until the config is written, a new one runs with the owner saved for the old one.
  const inOrder = [...KNOWN_SECRETS].sort((a, b) => Number(a.use.kind === "telegram") - Number(b.use.kind === "telegram"));
  for (const secret of inOrder) {
    const { name } = secret;
    const { place } = request;
    const entry = listed.get(name);
    const plain = writtenConfigSecret(now, secret);
    const changed = plain !== undefined && plain !== writtenConfigSecret(opened, secret);
    const value = values.get(name);
    const leave = (kind: SetupLeftover["kind"]): void => {
      leftovers.push({ name, kind });
      fields.push({ secret, keep: true });
    };

    if (cleared.has(name)) {
      fields.push({ secret, keep: false });
      continue;
    }
    if (value !== undefined && place !== undefined) {
      await store(name, value, place);
      if (changed) leave("changed_meanwhile");
      else fields.push({ secret, keep: false });
      continue;
    }
    if (entry !== undefined) {
      const read = await stored.read(name);
      if (read.kind === "unreadable") {
        leave("unreadable");
        continue;
      }
      if (read.kind === "found") {
        if (place !== undefined && entry.place !== place) await store(name, read.value, place);
        if (changed) leave("changed_meanwhile");
        else fields.push({ secret, keep: false });
        continue;
      }
    }
    if (plain === undefined) {
      // Also drops the empty field the wizard writes for a token it has no value of.
      fields.push({ secret, keep: false });
      continue;
    }
    // Unpicked in this wizard: the key goes with its entry, as it always has.
    if (secret.use.kind === "provider" && !picked(secret) && offInConfig[secret.use.id]?.enabled !== false) continue;
    if (changed || place === undefined) {
      leave("changed_meanwhile");
      continue;
    }
    if (!isStorableSecret(plain)) {
      leave("not_storable");
      continue;
    }
    await store(name, plain, place);
    fields.push({ secret, keep: false });
  }

  await saveWizardConfig(configPath, request.config, request.skillSwitches, (existing, merged) => {
    let next = merged;
    for (const { secret, keep } of fields) {
      const current = writtenConfigSecret(existing, secret);
      next = withoutConfigSecret(next, secret);
      // Compared once more: this is the read the write goes by.
      const alsoChanged = !keep && current !== undefined && current !== writtenConfigSecret(now, secret);
      if (alsoChanged) leftovers.push({ name: secret.name, kind: "changed_meanwhile" });
      if ((keep || alsoChanged) && current !== undefined) next = withConfigSecret(next, secret, current);
    }
    next = withStoredProvidersOff(next, KNOWN_SECRETS.filter((secret) => listed.has(secret.name) && !picked(secret)));
    if (request.place === undefined) return next;
    return { ...next, secrets: { ...asRecord(next["secrets"]), store: request.place } };
  });

  // After the config: a refused write must not have lost the key.
  for (const name of cleared) {
    const entry = listed.get(name);
    if (entry === undefined) continue;
    const removed = await stored.remove(entry);
    if (!removed.ok) leftovers.push({ name, kind: "not_removed" });
  }
  return leftovers;
}

/** A stored key switches its provider on, so one that is not picked has to be turned off in so many words. */
function withStoredProvidersOff(config: Record<string, unknown>, secrets: readonly KnownSecret[]): Record<string, unknown> {
  const providers = { ...asRecord(config["providers"]) };
  for (const { use } of secrets) {
    if (use.kind === "provider") providers[use.id] = { ...asRecord(providers[use.id]), enabled: false };
  }
  return { ...config, providers };
}
