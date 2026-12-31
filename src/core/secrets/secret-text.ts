/**
 * core/secrets/secret-text.ts
 *
 * What sponge says about stored secrets: `sponge secret`, the Gateway's status lines and the owner notices. The words
 * are in `contracts/copy/<locale>/secret.json`; this file only binds them. Names go in, never a value. A place, a state and a source go in as
 * their words (`place`, `state`, `sourceName`), so every function takes plain strings.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { KNOWN_SECRETS } from "../../contracts/secrets/secret-name.js";
import { fillTemplate } from "../text/template.js";
import type { SecretSource } from "./choose-secret.js";
import { MAX_SECRET_LENGTH } from "./secret-value.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].secret;
  const names = KNOWN_SECRETS.map(({ name, label }) => fillTemplate(c.nameLine, { name, label })).join("\n");
  const { source, ...copy } = c;
  return {
    ...copy,
    usage: fillTemplate(c.usage, { names }),
    unknownName: fillTemplate(c.unknownName, { names }),
    prompt: (label: string): string => fillTemplate(c.prompt, { label }),
    problem: { ...c.problem, too_long: fillTemplate(c.problem.too_long, { max: String(MAX_SECRET_LENGTH) }) },
    saveFailed: (reason: string): string => fillTemplate(c.saveFailed, { reason }),
    valuesFileBroken: (path: string): string => fillTemplate(c.valuesFileBroken, { path }),
    saved: (name: string, place: string): string => fillTemplate(c.saved, { name, place }),
    savedPlaintext: (path: string): string => fillTemplate(c.savedPlaintext, { path }),
    listMovedAside: (path: string): string => fillTemplate(c.listMovedAside, { path }),
    leftInOldPlace: (place: string): string => fillTemplate(c.leftInOldPlace, { place }),
    configUnused: (path: string): string => fillTemplate(c.configUnused, { path }),
    sourceName: { store: source.store, config: source.config, none: source.none },
    sourceEnv: (envName: string): string => fillTemplate(source.env, { envName }),
    listEntry: (name: string, label: string, place: string, state: string, from: string): string =>
      fillTemplate(c.listEntry, { name, label, place, state, source: from }),
    listOther: (name: string, label: string, from: string): string => fillTemplate(c.listOther, { name, label, source: from }),
    listMissingHint: (name: string): string => fillTemplate(c.listMissingHint, { name }),
    listUnreadableHint: (reason: string): string => fillTemplate(c.listUnreadableHint, { reason }),
    listUnreadable: (reason: string): string => fillTemplate(c.listUnreadable, { reason }),
    notStored: (name: string): string => fillTemplate(c.notStored, { name }),
    removeAsk: {
      ...c.removeAsk,
      title: (name: string, label: string, place: string): string => fillTemplate(c.removeAsk.title, { name, label, place }),
      fallback: (from: string): string => fillTemplate(c.removeAsk.fallback, { source: from }),
      noFallback: (label: string): string => fillTemplate(c.removeAsk.noFallback, { label }),
      defaultModel: (model: string): string => fillTemplate(c.removeAsk.defaultModel, { model }),
      job: (job: string, project: string): string => fillTemplate(c.removeAsk.job, { job, project }),
    },
    removed: (name: string): string => fillTemplate(c.removed, { name }),
    removeFailed: (reason: string): string => fillTemplate(c.removeFailed, { reason }),
    status: {
      unreadable: (listed: string): string => fillTemplate(c.status.unreadable, { names: listed }),
      listUnreadable: (path: string): string => fillTemplate(c.status.listUnreadable, { path }),
      missing: (listed: string): string => fillTemplate(c.status.missing, { names: listed }),
      configUnused: (listed: string, path: string): string => fillTemplate(c.status.configUnused, { names: listed, path }),
    },
    owner: {
      unreadable: (name: string): string => fillTemplate(c.owner.unreadable, { name }),
      missing: (name: string): string => fillTemplate(c.owner.missing, { name }),
      telegramBack: c.owner.telegramBack,
    },
  };
}

const BY_LOCALE = mapLocales(build);

export type SecretText = ReturnType<typeof build>;

export const secretText = (locale: Locale): SecretText => BY_LOCALE[locale];

/** Where a value comes from, in words; `envName` is the variable for one from the environment. */
export function sourceWords(text: SecretText, source: SecretSource | undefined, envName: string): string {
  return source === "env" ? text.sourceEnv(envName) : text.sourceName[source ?? "none"];
}
