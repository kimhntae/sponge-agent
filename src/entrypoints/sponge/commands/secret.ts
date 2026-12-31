/**
 * entrypoints/sponge/commands/secret.ts
 *
 * `sponge secret set|list|rm` (T-2430): the only way a secret gets into the secret store. A value is read from the
 * terminal with hidden input and from nowhere else: not from an argument or a pipe, which would leave it in the shell
 * history or the process list. No command shows or exports one, and what the user typed where a name goes is never
 * printed back, since it may be a key.
 */
import type { Locale } from "../../../contracts/config/locale.js";
import { DEFAULT_SECRET_ALIAS, KNOWN_SECRETS, findKnownSecret, type KnownSecret } from "../../../contracts/secrets/secret-name.js";
import type { SecretListEntry } from "../../../contracts/secrets/secret-files.js";
import type { SecretPlace, StoredSecret } from "../../../contracts/secrets/secret-store.js";
import { readSecretInput } from "../../../core/secrets/secret-value.js";
import { secretText, sourceWords } from "../../../core/secrets/secret-text.js";
import type { SecretSources } from "../../../platform/config/secret-sources.js";
import type { StoredSecrets } from "../../../platform/secrets/stored-secrets.js";

/** What stops when a secret goes: the default model of its provider, and the schedules that need it. */
export type SecretDependents = {
  readonly defaultModel?: string;
  readonly jobs: readonly { readonly name: string; readonly project: string }[];
  /** Some schedule files could not be read. */
  readonly incomplete: boolean;
};

export interface SecretCommandDeps {
  readonly locale: Locale;
  readonly stored: Pick<StoredSecrets, "entries" | "read" | "save" | "remove">;
  readonly sources: Pick<SecretSources, "choose" | "chooseFrom" | "provider" | "telegramToken">;
  /** Where a new value goes (`secrets.store`). */
  readonly place: SecretPlace;
  readonly configPath: string;
  readonly valuesFile: string;
  /** Standard input and output are both a terminal. */
  readonly interactive: boolean;
  /** Asks with hidden input; `null` when the user stopped. */
  readonly askHidden: (prompt: string) => Promise<string | null>;
  /** Asks a plain question; `null` when the user stopped. */
  readonly ask: (question: string) => Promise<string | null>;
  readonly dependents: (secret: KnownSecret) => SecretDependents;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Returns the exit code. */
export async function runSecretCommand(args: readonly string[], deps: SecretCommandDeps): Promise<number> {
  const text = secretText(deps.locale);
  const [sub, name, ...extra] = args;
  if (sub === "list" && name === undefined) return listSecrets(deps);
  if (sub !== "set" && sub !== "rm") {
    if (sub !== undefined && sub !== "list") deps.stderr(text.unknownSub);
    deps.stderr(text.usage);
    return 1;
  }
  if (name === undefined) {
    deps.stderr(text.usage);
    return 1;
  }
  if (extra.length > 0 || name.includes("=")) {
    deps.stderr(sub === "set" ? text.valueOnCommandLine : text.usage);
    return 1;
  }
  return sub === "set" ? setSecret(name, deps) : removeSecret(name, deps);
}

async function setSecret(name: string, deps: SecretCommandDeps): Promise<number> {
  const text = secretText(deps.locale);
  const secret = findKnownSecret(name);
  if (secret === undefined) {
    deps.stderr(text.unknownName);
    return 1;
  }
  if (!deps.interactive) {
    deps.stderr(text.needsTerminal);
    return 1;
  }
  const typed = await deps.askHidden(text.prompt(secret.label));
  if (typed === null) {
    deps.stderr(text.cancelled);
    return 1;
  }
  const input = readSecretInput(typed);
  if (!input.ok) {
    deps.stderr(text.problem[input.problem]);
    return 1;
  }
  const before = await deps.sources.choose(secret);
  const ref = { name: secret.name, alias: DEFAULT_SECRET_ALIAS };
  const saved = await deps.stored.save(ref, input.value, deps.place);
  if (!saved.ok) {
    deps.stderr(text.saveFailed(saved.reason));
    if (saved.reason.startsWith(deps.valuesFile)) deps.stderr(text.valuesFileBroken(deps.valuesFile));
    return 1;
  }
  deps.stdout(text.saved(secret.name, text.place[deps.place]));
  if (deps.place === "file") deps.stdout(text.savedPlaintext(deps.valuesFile));
  if (saved.movedAside !== undefined) deps.stdout(text.listMovedAside(saved.movedAside));
  if (saved.leftIn !== undefined) deps.stdout(text.leftInOldPlace(text.place[saved.leftIn]));
  if ((await deps.sources.choose(secret)).configUnused) deps.stdout(text.configUnused(deps.configPath));
  if (await isSwitchedOff(secret, deps)) {
    deps.stdout(text.switchedOff);
    return 0;
  }
  const hadValue = before.value !== undefined || before.storeUnreadable;
  if (secret.use.kind === "telegram") deps.stdout(text.applies.telegram);
  else if (hadValue) deps.stdout(text.applies.replaced);
  else deps.stdout(secret.use.kind === "provider" ? text.applies.firstProvider : text.applies.search);
  return 0;
}

/** Whether the config turns off what this secret, now stored, is for. */
async function isSwitchedOff(secret: KnownSecret, deps: SecretCommandDeps): Promise<boolean> {
  if (secret.use.kind === "provider") return (await deps.sources.provider(secret.use.id)) === undefined;
  if (secret.use.kind === "telegram") return (await deps.sources.telegramToken()).kind === "off";
  return false;
}

async function listSecrets(deps: SecretCommandDeps): Promise<number> {
  const text = secretText(deps.locale);
  const list = deps.stored.entries();
  if (list.kind === "unreadable") deps.stdout(text.listUnreadable(list.reason));
  const entries = list.kind === "ok" ? list.entries : [];
  // Asked together: a locked keychain holds each lookup until its time limit.
  const lines = await Promise.all([
    ...entries.map((entry) => describeStored(entry, deps)),
    ...KNOWN_SECRETS.filter((secret) => !entries.some((entry) => entry.name === secret.name)).map((secret) => describeOther(secret, deps)),
  ]);
  const shown = lines.filter((line) => line !== "");
  if (shown.length === 0 && list.kind === "ok") deps.stdout(text.listEmpty);
  for (const line of shown) deps.stdout(line);
  return 0;
}

async function describeStored(entry: SecretListEntry, deps: SecretCommandDeps): Promise<string> {
  const text = secretText(deps.locale);
  const secret = findKnownSecret(entry.name);
  const read: StoredSecret = await deps.stored.read(entry.name);
  const state = read.kind === "none" ? "missing" : read.kind;
  const source = secret === undefined ? undefined : deps.sources.chooseFrom(secret, read).source;
  const line = text.listEntry(
    entry.name,
    secret?.label ?? "-",
    text.place[entry.place],
    text.state[state],
    sourceWords(text, source, secret?.envName ?? ""),
  );
  if (read.kind === "unreadable") return line + text.listUnreadableHint(read.reason);
  return state === "missing" ? line + text.listMissingHint(entry.name) : line;
}

/** A secret that is not stored but comes from the config file or the environment. Nothing for one that is not set. */
async function describeOther(secret: KnownSecret, deps: SecretCommandDeps): Promise<string> {
  const text = secretText(deps.locale);
  const { source } = deps.sources.chooseFrom(secret, { kind: "none" });
  return source === undefined ? "" : text.listOther(secret.name, secret.label, sourceWords(text, source, secret.envName));
}

async function removeSecret(name: string, deps: SecretCommandDeps): Promise<number> {
  const text = secretText(deps.locale);
  const list = deps.stored.entries();
  if (list.kind === "unreadable") {
    deps.stderr(text.listUnreadable(list.reason));
    return 1;
  }
  const entry = list.entries.find((each) => each.name === name && each.alias === DEFAULT_SECRET_ALIAS);
  const secret = findKnownSecret(name);
  if (entry === undefined) {
    deps.stderr(secret === undefined ? text.unknownName : text.notStored(name));
    return 1;
  }
  if (!deps.interactive) {
    deps.stderr(text.needsTerminal);
    return 1;
  }
  deps.stdout(text.removeAsk.title(name, secret?.label ?? "-", text.place[entry.place]));
  if (secret !== undefined) deps.stdout(describeRemoval(secret, deps));
  const answer = await deps.ask(text.removeAsk.question);
  if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
    deps.stdout(text.cancelled);
    return answer === null ? 1 : 0;
  }
  const removed = await deps.stored.remove(entry);
  if (!removed.ok) {
    deps.stderr(text.removeFailed(removed.reason));
    if (removed.reason.startsWith(deps.valuesFile)) deps.stderr(text.valuesFileBroken(deps.valuesFile));
    return 1;
  }
  deps.stdout(text.removed(name));
  return 0;
}

/** What is used instead, or what stops when nothing is. */
function describeRemoval(secret: KnownSecret, deps: SecretCommandDeps): string {
  const text = secretText(deps.locale);
  const { removeAsk } = text;
  const { source } = deps.sources.chooseFrom(secret, { kind: "none" });
  if (source !== undefined) return removeAsk.fallback(sourceWords(text, source, secret.envName));
  const { defaultModel, jobs, incomplete } = deps.dependents(secret);
  return [
    removeAsk.noFallback(secret.label),
    defaultModel === undefined ? "" : removeAsk.defaultModel(defaultModel),
    jobs.length === 0 ? "" : removeAsk.jobs,
    ...jobs.map((job) => removeAsk.job(job.name, job.project)),
    incomplete ? removeAsk.jobsUnread : "",
  ].join("");
}
