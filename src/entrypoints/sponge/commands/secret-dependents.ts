/**
 * entrypoints/sponge/commands/secret-dependents.ts
 *
 * What needs a secret, for the question `sponge secret rm` asks: the default model, and each project's schedules, read
 * from their files (the Gateway need not run). A schedule without a model of its own runs on the default model. A model
 * may be an alias (`sonnet`); which provider it stands for does not depend on the live model list.
 */
import type { KnownSecret } from "../../../contracts/secrets/secret-name.js";
import { parsePersistedCronJobsEntries, type PersistedCronJob } from "../../../contracts/cron/persisted.js";
import type { DataLayout } from "../../../core/config/data-layout.js";
import { normalizeModelRef } from "../../../core/models/model-ref.js";
import { RAW_JSON } from "../../../platform/config/persisted-format-scan.js";
import { readJsonFile } from "../../../platform/fs/json-file.js";
import { listSubdirectories } from "../../../platform/fs/list-dirs.js";
import type { SecretDependents } from "./secret.js";

export function findSecretDependents(
  secret: KnownSecret,
  from: {
    readonly layout: DataLayout;
    readonly defaultModel: string | undefined;
    readonly aliases: Readonly<Record<string, string>>;
  },
): SecretDependents {
  const { use } = secret;
  const runsOnProvider = (model: string | undefined): boolean =>
    use.kind === "provider" && model !== undefined && normalizeModelRef(from.aliases[model] ?? model).provider === use.id;
  const needs = (job: PersistedCronJob): boolean =>
    use.kind === "telegram" ? job.origin?.channelType === "telegram" : runsOnProvider(job.model ?? from.defaultModel);

  const jobs: { name: string; project: string }[] = [];
  let incomplete = false;
  for (const project of listSubdirectories(from.layout.projectStatesDir)) {
    const read = readJsonFile(from.layout.projectState(project).cronFile, RAW_JSON);
    if (read.kind === "absent") continue;
    const parsed = read.kind === "ok" ? parsePersistedCronJobsEntries(read.value) : undefined;
    if (!parsed?.ok) {
      incomplete = true;
      continue;
    }
    if (parsed.rejected.length > 0) incomplete = true;
    for (const job of parsed.jobs) if (needs(job)) jobs.push({ name: job.name, project });
  }
  return {
    ...(from.defaultModel !== undefined && runsOnProvider(from.defaultModel) ? { defaultModel: from.defaultModel } : {}),
    jobs,
    incomplete,
  };
}
