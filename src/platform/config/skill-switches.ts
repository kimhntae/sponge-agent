/**
 * platform/config/skill-switches.ts
 *
 * Which bundled skills the owner turned off (`skills.disabled` in the config file): the running Gateway's reader and
 * the one way to change the list. The CLI reaches it through the Gateway; setup runs without one and calls
 * `withSkillEnabled` inside its own config write.
 *
 * **The file is read again on every call**, not taken from the startup snapshot, so a change applies from the next
 * turn without a restart (the same rule as the saved default model, `platform/models/profiles-accessor.ts`).
 *
 * **A list that cannot be read keeps the last one that could.** Unlike the default model, "nothing is set" is not a
 * safe reading here: skills the owner turned off, and the keys they ask for, would silently come back. A missing file
 * is a normal state (no settings), and writes replace the file atomically, so it reads as "nothing is off".
 */
import { readDisabledSkillNames } from "../../contracts/config/config-readers.js";
import { asRecord } from "../../contracts/parse.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { describeCorruptReason, readConfigFile, updateConfig } from "./config-file.js";

export type DisabledSkillsSource = () => Promise<ReadonlySet<string>>;

export function createDisabledSkillsSource(options: {
  configPath: string;
  logger?: StructuredLogger;
}): DisabledSkillsSource {
  const { configPath, logger } = options;
  let last: ReadonlySet<string> = new Set();
  // Every turn and command reads the file, so a problem is logged when it appears, not on each read.
  let problem: string | undefined;
  const report = (reason: string | undefined): void => {
    if (reason !== undefined && reason !== problem) logger?.warn("skills.disabled_list.unreadable", { path: configPath, reason });
    problem = reason;
  };

  return async () => {
    const file = await readConfigFile(configPath);
    if (file.kind === "corrupt") {
      report(describeCorruptReason(file.reason, "en"));
      return last;
    }
    const read = file.kind === "ok" ? readDisabledSkillNames(file.config) : ({ kind: "unset" } as const);
    report(read.kind === "invalid" ? "skills.disabled must be an array of skill names" : undefined);
    if (read.kind === "unset") last = new Set();
    else if (read.names !== undefined) last = new Set(read.names);
    return last;
  };
}

/**
 * The config with one skill turned on or off. Returns the very object it was given when nothing changes, which
 * `updateConfig` takes as "do not write". Everything else in the file is kept, names this build does not know
 * included; only items of the list that are not names are dropped. An empty list leaves no key behind.
 */
export function withSkillEnabled(
  config: Record<string, unknown>,
  name: string,
  enabled: boolean,
): Record<string, unknown> {
  const read = readDisabledSkillNames(config);
  const names = read.kind === "unset" ? [] : (read.names ?? []);
  if (names.includes(name) !== enabled) return config;

  const disabled = enabled ? names.filter((other) => other !== name) : [...names, name];
  const { disabled: _replaced, ...siblings } = asRecord(config["skills"]) ?? {};
  const skills = disabled.length > 0 ? { ...siblings, disabled } : siblings;
  if (Object.keys(skills).length > 0) return { ...config, skills };
  const { skills: _emptied, ...rest } = config;
  return rest;
}

/** Saves one skill's switch. Refused writes throw as `updateConfig` does. Returns whether the file changed. */
export async function saveSkillEnabled(
  configPath: string,
  name: string,
  enabled: boolean,
  options: { logger?: StructuredLogger } = {},
): Promise<{ readonly changed: boolean }> {
  let changed = false;
  await updateConfig(
    configPath,
    (current) => {
      const next = withSkillEnabled(current, name, enabled);
      changed = next !== current;
      return next;
    },
    options,
  );
  if (changed) options.logger?.info("skills.switch.saved", { name, enabled });
  return { changed };
}
