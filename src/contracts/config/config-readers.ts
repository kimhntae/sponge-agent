/**
 * contracts/config/config-readers.ts
 *
 * Readers for single keys of the loaded config file. The file is external input the user edits, so each reader
 * checks the shape and answers `undefined` for a missing or wrong value — the caller then takes its default
 * instead of passing a wrong value (a number as a model name) downstream.
 */
import { isRecord } from "../parse.js";
import { Value } from "@sinclair/typebox/value";
import { SkillsConfigSchema } from "./skills-config.js";

/** `projects.maintenanceModel` when it is a non-empty string; otherwise `undefined` (the default model is used). */
export function readMaintenanceModel(config: Readonly<Record<string, unknown>>): string | undefined {
  const projects = config["projects"];
  if (!isRecord(projects)) return undefined;
  const model = projects["maintenanceModel"];
  return typeof model === "string" && model !== "" ? model : undefined;
}

/** The saved `defaultModel` string; otherwise `undefined` (no model was saved). */
export function readDefaultModel(config: Readonly<Record<string, unknown>>): string | undefined {
  const model = config["defaultModel"];
  return typeof model === "string" ? model : undefined;
}

/**
 * `channels.telegram` when it is an object; otherwise `undefined`. Its fields are checked by their own parsers
 * downstream (`allowedChatIds`, `inlineButtons`, `ownerId`).
 */
export function readTelegramChannelConfig(config: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const channels = config["channels"];
  if (!isRecord(channels)) return undefined;
  const telegram = channels["telegram"];
  return isRecord(telegram) ? telegram : undefined;
}

/**
 * `historyLimit`, the number of recent turns sent to the model. Unlike the readers above, a wrong value is told
 * apart from a missing one, so the caller can warn: only a positive integer is `ok`; a string (`"30"`), zero,
 * a negative, a fraction or a non-finite number is `invalid`.
 */
export type HistoryLimitRead =
  | { readonly kind: "unset" }
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "invalid" };

export function readHistoryLimit(config: Readonly<Record<string, unknown>>): HistoryLimitRead {
  if (!Object.hasOwn(config, "historyLimit")) return { kind: "unset" };
  const value = config["historyLimit"];
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? { kind: "ok", value } : { kind: "invalid" };
}

/**
 * `skills.disabled`, the bundled skills the owner turned off. Only off names are kept, so a bundled skill added by a
 * later build starts on. A wrong value is told apart from a missing one, because reading it as "nothing is off" would
 * silently turn skills back on: `names` holds what can still be read of a list with foreign items, and is absent when
 * there is no list at all.
 */
export type DisabledSkillsRead =
  | { readonly kind: "unset" }
  | { readonly kind: "ok"; readonly names: readonly string[] }
  | { readonly kind: "invalid"; readonly names?: readonly string[] };

export function readDisabledSkillNames(config: Readonly<Record<string, unknown>>): DisabledSkillsRead {
  const skills = config["skills"];
  if (skills === undefined) return { kind: "unset" };
  if (!isRecord(skills)) return { kind: "invalid" };
  const disabled = skills["disabled"];
  if (disabled === undefined) return { kind: "unset" };
  if (Value.Check(SkillsConfigSchema.properties.disabled, disabled)) return { kind: "ok", names: [...disabled] };
  if (!Array.isArray(disabled)) return { kind: "invalid" };
  return { kind: "invalid", names: (disabled as unknown[]).filter((name): name is string => typeof name === "string") };
}
