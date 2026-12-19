/**
 * core/sessions/recorded-line.ts
 *
 * Which conversation lines sponge recorded itself rather than the model answering a turn (T-1497, T-1665).
 *
 * Three writers append such a line as an assistant line after the conversation's own work
 * (`runtime.appendAfterSessionWork`): a scheduled run's result (`app/cron/run-delivery.ts`, T-229), an out-of-band
 * message the user saw — a security alert, a notice from sponge, an inbox item shown on return
 * (`app/notifications/out-of-band-record.ts`, T-232) — and a skill state change the owner made with `/skills`
 * (`app/skills/skill-draft-service.ts`, T-272). The `runId` prefix is each line's only marker: its text is a header
 * plus the body and may change. The writers and the renderer (`app/agent/transcript-history.ts`) both read the
 * prefixes from here, so they cannot drift and the agent layer does not depend on those modules.
 */

/** The runId prefix of a scheduled result kept in a conversation's transcript. */
export const CRON_RESULT_RUN_ID_PREFIX = "cron-result-";
/** Run IDs of out-of-band record lines (alerts, notices, inbox items). */
export const OUT_OF_BAND_RECORD_RUN_ID_PREFIX = "oob-record-";
/** Run IDs of the conversation lines that record an approval. */
export const SKILL_APPROVED_RUN_ID_PREFIX = "skill-approved-";
/** Run IDs of the conversation lines that record a removal, a restore, or a discarded draft (T-272). */
export const SKILL_REMOVED_RUN_ID_PREFIX = "skill-removed-";
export const SKILL_RESTORED_RUN_ID_PREFIX = "skill-restored-";
export const SKILL_DISCARDED_RUN_ID_PREFIX = "skill-discarded-";

const SPONGE_RECORD_PREFIXES = [
  OUT_OF_BAND_RECORD_RUN_ID_PREFIX,
  SKILL_APPROVED_RUN_ID_PREFIX,
  SKILL_REMOVED_RUN_ID_PREFIX,
  SKILL_RESTORED_RUN_ID_PREFIX,
  SKILL_DISCARDED_RUN_ID_PREFIX,
] as const;

/**
 * What kind of recorded line a runId marks. A scheduled result keeps its own kind: its notice says a run finished in
 * its own session, which is false for an alert or a skill change.
 */
export type RecordedLineKind = "scheduledResult" | "spongeRecord";

export function recordedLineKind(runId: string | undefined): RecordedLineKind | undefined {
  if (typeof runId !== "string") return undefined;
  if (runId.startsWith(CRON_RESULT_RUN_ID_PREFIX)) return "scheduledResult";
  return SPONGE_RECORD_PREFIXES.some((prefix) => runId.startsWith(prefix)) ? "spongeRecord" : undefined;
}

export function isCronResultRunId(runId: string | undefined): boolean {
  return recordedLineKind(runId) === "scheduledResult";
}

/**
 * runId prefix of user lines written by `chat.inject`. Such a line is context the operator put in, not a
 * run: it never had a reply to wait for, so it is never treated as unanswered — and it is not something the user typed
 * in the conversation (`core/security/web-address-origins.ts`).
 */
export const INJECTED_USER_RUN_ID_PREFIX = "gateway-inject-";

const SKILL_CHANGE_PREFIXES = [
  SKILL_APPROVED_RUN_ID_PREFIX,
  SKILL_REMOVED_RUN_ID_PREFIX,
  SKILL_RESTORED_RUN_ID_PREFIX,
  SKILL_DISCARDED_RUN_ID_PREFIX,
] as const;

/** Whether the line only records a skill change the owner made — sponge's own words, none from outside. */
export function isSkillChangeRunId(runId: string): boolean {
  return SKILL_CHANGE_PREFIXES.some((prefix) => runId.startsWith(prefix));
}
