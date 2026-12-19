/**
 * core/models/exhaustion-message.ts
 *
 * Pure function that assembles the final message for the user when all fallback candidates are
 * exhausted.
 *
 * If there is only one candidate, it returns `""`, and the caller (`runtime`) uses the original provider
 * error as is (preserving it without aggregate wrapping). Only when several candidates have failed does
 * it summarize in one line which models were tried and why each one failed.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { exhaustionText } from "./exhaustion-text.js";

export function buildExhaustionMessage(
  failures: readonly { model: string; reason: string }[],
  locale: Locale,
): string {
  if (failures.length <= 1) return "";
  const trace = failures.map((f) => `${f.model} (${f.reason})`).join(" → ");
  const last = failures[failures.length - 1]!;
  return exhaustionText(locale).allFailed(failures.length, last.model, last.reason, trace);
}
