/**
 * core/projects/daily-summary.ts
 *
 * The daily summary (`memory/summary/<date>.md`) — pure functions, no IO.
 *
 * The prompt carries yesterday as this summary instead of the raw log: one line per task with its state and
 * where the detail is, so the agent opens `memory/logs/<date>.md` only when it needs more. The summary is for
 * injection only; weekly distillation still reads the raw logs (a summary of a summary would lose twice, and
 * distillation looks for lasting preferences, not task state).
 *
 * `[note]` lines are not left to the model: even when told to copy them exactly, models dropped the
 * `- HH:MM ` prefix. The code takes them from the raw log as they are and appends them after the task lines;
 * any line of the model output that holds `[note]` is dropped first so a note never appears twice. Notes are
 * never cut — the model gets the cap minus what the notes take, and a day whose notes alone fill the cap gets
 * no task lines (and no model call).
 *
 * The days before yesterday (one week back, read by distillation or not) reach the prompt only as their open task
 * lines (`unfinished`, `waiting`), picked at read time (`renderEarlierPending`) — a summary is never rewritten to
 * carry the previous day's open work, so each of those days gets its own summary once (`dailySummaryCandidateDays`).
 */
import type { PromptTemplate } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";
import { DAILY_LOG_DIR, DAILY_SUMMARY_DIR, dailyLogFileName, localDayKey, NOTE_LINE_RE } from "./daily-log.js";

/** Upper bound (chars) of the summary body. Cut at a line boundary. */
export const DAILY_SUMMARY_MAX_CHARS = 1500;

/**
 * At most this many days are summarized in one run, newest first. A day already summarized drops out, so a
 * backlog shrinks run by run while one run's cost stays bounded.
 */
export const DAILY_SUMMARY_MAX_DAYS_PER_RUN = 7;

/**
 * Whether a day's log is shorter than the summary cap. Yesterday's short log is carried as it is — the summary
 * could not be smaller, and the raw log loses nothing. A short day older than yesterday is still summarized
 * once (`dailySummaryNeed`): its open task lines reach the prompt only through a summary.
 */
export function isShortDailyLog(log: string): boolean {
  return log.trim().length < DAILY_SUMMARY_MAX_CHARS;
}

/**
 * What a day needs: a model call, nothing (yesterday's short log, carried raw), nothing (empty), or nothing
 * (done). Only yesterday's short log is `short`: an older short day is summarized like a long one, since the
 * days before yesterday reach the prompt only as the open task lines of their summary. Once written, the day
 * is `exists`, so a short day costs at most one call.
 */
export type DailySummaryNeed = "summarize" | "short" | "empty" | "exists";

export function dailySummaryNeed(day: {
  readonly log: string | undefined;
  readonly hasSummary: boolean;
  /** The day is yesterday — the one day whose short log the prompt carries raw. */
  readonly isYesterday: boolean;
}): DailySummaryNeed {
  if (day.hasSummary) return "exists";
  const log = day.log?.trim();
  if (!log) return "empty";
  return day.isYesterday && isShortDailyLog(log) ? "short" : "summarize";
}

/**
 * The days a run looks at (`YYYY-MM-DD`), newest first: the days with a log after the distillation mark,
 * yesterday always, and the `EARLIER_PENDING_MAX_DAYS` days before yesterday (`earlierPendingDays`). Whether
 * distillation already read a day does not matter for the last two: the prompt carries yesterday as its summary,
 * and the earlier days' open task lines come only from their summaries — a short day that was yesterday when
 * distillation ran (a late Monday start) would otherwise never be summarized and its open work would vanish.
 * A day that already has a summary or has no log costs no call (`dailySummaryNeed`).
 */
export function dailySummaryCandidateDays(params: {
  readonly undistilledDays: readonly string[];
  readonly yesterday: string;
}): string[] {
  const yesterdayDate = localDayDate(params.yesterday);
  const earlier = yesterdayDate === undefined ? [] : earlierPendingDays(yesterdayDate);
  const days = new Set([...params.undistilledDays, params.yesterday, ...earlier]);
  return [...days].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

/**
 * Splits the looked-at days (newest first) into those to summarize now — at most `max` — and yesterday when its
 * short log is skipped without a call. Days past the cap are left for the next run.
 */
export function pickDaysToSummarize(
  days: ReadonlyArray<{ readonly day: string; readonly need: DailySummaryNeed }>,
  max = DAILY_SUMMARY_MAX_DAYS_PER_RUN,
): { summarize: string[]; short: string[] } {
  const summarize: string[] = [];
  const short: string[] = [];
  for (const { day, need } of days) {
    if (need === "short") short.push(day);
    else if (need === "summarize" && summarize.length < max) summarize.push(day);
  }
  return { summarize, short };
}

/** A `YYYY-MM-DD` day as a local date at noon (the same day whatever the hour). `undefined` if malformed. */
export function localDayDate(day: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return undefined;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0);
  return dailyLogFileName(date) === `${day}.md` ? date : undefined;
}

/** File name of the summary for a date — the same name as that date's log, in the summary folder. */
export function dailySummaryFileName(date: Date): string {
  return dailyLogFileName(date);
}

/** Project-relative path of a date's raw log, as the summary and the prompt point to it. */
export function dailyLogRelativePath(date: Date): string {
  return [...DAILY_LOG_DIR, dailyLogFileName(date)].join("/");
}

/** The placeholders of `prompts/daily-summary.md`, each exactly once (checked when the Gateway starts). */
export const DAILY_SUMMARY_PROMPT_PLACEHOLDERS = ["day", "maxChars", "log", "outputLanguage"] as const;

/**
 * Prompt that turns one day's raw log into the summary body. The log is data, not instructions. The
 * sentences are in `prompts/daily-summary.md`; the size cap is `maxChars` — the task budget
 * (`dailySummaryTaskBudget`), the same one that cuts the answer. Defaults to the whole cap (no notes).
 */
export function buildDailySummaryPrompt(
  template: PromptTemplate,
  params: {
    log: string;
    date: Date;
    /** `outputLanguage()` in `output-language.ts`. */
    outputLanguage: string;
    maxChars?: number;
  },
): string {
  return fillTemplate(template.body, {
    day: localDayKey(params.date),
    maxChars: params.maxChars ?? DAILY_SUMMARY_MAX_CHARS,
    log: params.log.trim(),
    outputLanguage: params.outputLanguage,
  });
}

/**
 * The `[note]` lines of a raw log, in log order, each as written (only trailing whitespace removed). A note is
 * one line — the lines after it that continue the entry stay in the raw log.
 */
export function dailyNoteLines(log: string): string[] {
  return log
    .split("\n")
    .filter((line) => NOTE_LINE_RE.test(line))
    .map((line) => line.trimEnd());
}

/**
 * What is left of `DAILY_SUMMARY_MAX_CHARS` for the task lines once the notes are in: their length plus one
 * line break each (between notes, and between the task part and the first note). Zero or less means the notes
 * fill the cap and the day gets no task lines.
 */
export function dailySummaryTaskBudget(notes: readonly string[]): number {
  if (notes.length === 0) return DAILY_SUMMARY_MAX_CHARS;
  const notesCost = notes.reduce((sum, note) => sum + note.length + 1, 0);
  return DAILY_SUMMARY_MAX_CHARS - notesCost;
}

export type DailySummaryNormalization = { ok: true; text: string } | { ok: false; reason: "empty" };

/**
 * Builds the summary body from the model output and the day's notes (`dailyNoteLines`).
 *
 * The model output: strip a wrapping code fence, drop every line holding `[note]` (the notes come from the log,
 * so a copied — or mangled — note would appear twice), then keep whole lines up to the task budget. A first
 * line longer than the budget is cut with an ellipsis so a non-empty output never vanishes. The notes follow,
 * uncut. When the budget is zero or less the output is not used (the caller makes no model call).
 *
 * Empty model output is a failure even on a day with notes — it means the call went wrong. A body with nothing
 * in it (only copied notes, and no notes in the log) is a failure too.
 */
export function normalizeDailySummary(output: string, notes: readonly string[] = []): DailySummaryNormalization {
  const budget = dailySummaryTaskBudget(notes);
  let tasks = "";
  if (budget > 0) {
    let text = output.trim();
    const fence = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text);
    if (fence) text = fence[1]!.trim();
    if (!text) return { ok: false, reason: "empty" };
    tasks = capLines(
      text
        .split("\n")
        .filter((line) => !line.includes("[note]"))
        .join("\n")
        .trim(),
      budget,
    );
  }
  const body = [tasks, ...notes].filter((part) => part.length > 0).join("\n");
  return body ? { ok: true, text: body } : { ok: false, reason: "empty" };
}

/** Whole lines up to `max` chars; a first line longer than `max` is cut with an ellipsis. */
function capLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    const cost = (kept.length > 0 ? 1 : 0) + line.length;
    if (used + cost > max) break;
    kept.push(line);
    used += cost;
  }
  if (kept.length === 0) return `${text.slice(0, max - 1)}…`;
  return kept.join("\n").trimEnd();
}

/** The summary file content: a title naming the raw log it summarizes, then the body. */
export function renderDailySummaryFile(date: Date, body: string): string {
  const day = localDayKey(date);
  return `# ${day} — summary of ${dailyLogRelativePath(date)}\n\n${body.trim()}\n`;
}

/**
 * How many calendar days before yesterday the prompt looks back for unfinished work — with yesterday, one week,
 * the distillation period. Whether a day was distilled does not matter: distillation keeps no open tasks and leaves
 * the summary files in place, so they stay the source until the window passes them (older work is `todo.md`'s).
 */
export const EARLIER_PENDING_MAX_DAYS = 6;

/**
 * The first day (`YYYY-MM-DD`) of the window `EARLIER_PENDING_MAX_DAYS` looks back over: that many calendar days
 * before `yesterday`, counted on the local calendar (not in milliseconds, so a daylight-saving day is still one day).
 */
export function earlierPendingSince(yesterday: Date): string {
  return localDayKey(daysBefore(yesterday, EARLIER_PENDING_MAX_DAYS));
}

/**
 * The days (`YYYY-MM-DD`, oldest first) of that window: `earlierPendingSince(yesterday)` through the day before
 * `yesterday`. The daily summary looks at each of them, so every day the prompt looks back over gets a summary.
 */
export function earlierPendingDays(yesterday: Date): string[] {
  const days: string[] = [];
  for (let back = EARLIER_PENDING_MAX_DAYS; back >= 1; back -= 1) days.push(localDayKey(daysBefore(yesterday, back)));
  return days;
}

/** `date` moved back `count` local calendar days, at noon — not in milliseconds, so a daylight-saving day is one day. */
function daysBefore(date: Date, count: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - count, 12, 0);
}

/** A task line whose state is still open: `- <task> — unfinished (` or `— waiting (` (the summary format). */
const PENDING_LINE_RE = /^- .* — (?:unfinished|waiting) \(/;

/**
 * The task lines of a summary that are not finished (`unfinished` or `waiting`), in order and as written. The
 * state is matched where the format puts it — right before the time range — so a task whose name holds the word
 * is not picked by its name, and title, note and blank lines never match.
 */
export function pendingSummaryLines(summary: string): string[] {
  return summary
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => PENDING_LINE_RE.test(line));
}

/**
 * The part of the prompt's daily summary below yesterday's: the open task lines of earlier days, each day under a
 * title naming the summary file they come from (so the agent can open it). Newest day first, whatever the input
 * order. Filled line by line up to `maxChars` (titles count); the first line that does not fit ends it, so what is
 * dropped is always the oldest — never a part of a line, and never a title without lines. `undefined` when nothing
 * is left.
 *
 * Why only these lines and not the whole summaries: finished work is history the agent can open in the logs; what
 * it should not lose before distillation is what is still open (the summary file stays as written — the lines are
 * picked at read time, so a wrong line is never copied forward).
 */
export function renderEarlierPending(
  days: ReadonlyArray<{ readonly date: Date; readonly summary: string }>,
  maxChars = DAILY_SUMMARY_MAX_CHARS,
): string | undefined {
  const ordered = [...days].sort((a, b) => {
    const x = localDayKey(a.date);
    const y = localDayKey(b.date);
    return x < y ? 1 : x > y ? -1 : 0;
  });
  const out: string[] = [];
  let used = 0;
  const fits = (text: string): boolean => used + (out.length > 0 ? 1 : 0) + text.length <= maxChars;
  const push = (text: string): void => {
    used += (out.length > 0 ? 1 : 0) + text.length;
    out.push(text);
  };
  for (const { date, summary } of ordered) {
    const lines = pendingSummaryLines(summary);
    if (lines.length === 0) continue;
    const day = localDayKey(date);
    const title = `# ${day} — unfinished and waiting lines of ${[...DAILY_SUMMARY_DIR, dailySummaryFileName(date)].join("/")}`;
    // A title is only written together with its first line, so a cut never leaves a bare title.
    const first = lines[0]!;
    const titleCost = (out.length > 0 ? 1 : 0) + title.length;
    if (used + titleCost + 1 + first.length > maxChars) break;
    push(title);
    let stopped = false;
    for (const line of lines) {
      if (!fits(line)) {
        stopped = true;
        break;
      }
      push(line);
    }
    if (stopped) break;
  }
  return out.length > 0 ? out.join("\n") : undefined;
}

/**
 * Whether a session reset (`/clear`) still lets a date's summary in. Same rule as `dailyLogAfterReset` for
 * whole days: a reset on a later day drops that day's log, so it drops its summary too — otherwise the
 * conversation cut by `/clear` would come back through the summary. A reset during the summarized day keeps it.
 */
export function summaryVisibleAfterReset(summaryDate: Date, resetAt: Date | undefined): boolean {
  if (resetAt === undefined) return true;
  return dailyLogFileName(resetAt) <= dailyLogFileName(summaryDate);
}
