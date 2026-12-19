/**
 * core/projects/project-table.ts
 *
 * The `/project list` status table, drawn the same way on every surface: the service words its `text` with
 * it (phone width), the CLI redraws it at the terminal's width from the `project.list` entries, and Telegram
 * adds the forum topic column and sends it in a fixed-width block. What a row holds is gathered by the owner
 * command service (`ProjectSummary`); this file only lays it out. Pure: the clock comes in as `nowMs`.
 *
 * Columns: current mark · name · description · last conversation (relative age) · scheduled jobs · [topic].
 * Widths are display cells (a Hangul syllable is two), and only the description is shortened to fit — a
 * name is never cut, since it is what the user types.
 */
import stringWidth from "string-width";
import type { ProjectSummary } from "../../contracts/commands/owner-commands.js";
import { sessionKindOf } from "../routing/session-key-view.js";

/** The phone-friendly width the service's own `text` uses (Telegram falls back to it too). */
export const PROJECT_TABLE_PHONE_WIDTH = 36;

/** The words a table needs, from the owner command copy. */
export type ProjectTableLabels = {
  readonly name: string;
  readonly description: string;
  readonly lastActive: string;
  readonly jobs: string;
  readonly topic: string;
  readonly age: {
    readonly now: string;
    readonly minutes: (n: number) => string;
    readonly hours: (n: number) => string;
    readonly days: (n: number) => string;
    readonly none: string;
  };
};

export type ProjectTableOptions = {
  readonly nowMs: number;
  /** Display cells per line; the description column takes what the other columns leave. */
  readonly width: number;
  /** Topic label per project name; present only in Telegram topic mode (adds the column). */
  readonly topics?: ReadonlyMap<string, string>;
};

const CURRENT_MARK = "●";
const GAP = " ";
const ELLIPSIS = "…";
/** Below this many cells a description says nothing; the column is then left out. */
const MIN_DESCRIPTION = 4;

/** How long ago `iso` was, in the largest whole unit; a time in the future reads as now. */
export function ageLabel(iso: string | undefined, nowMs: number, age: ProjectTableLabels["age"]): string {
  if (iso === undefined) return age.none;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return age.none;
  const minutes = Math.floor(Math.max(0, nowMs - at) / 60_000);
  if (minutes < 1) return age.now;
  if (minutes < 60) return age.minutes(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return age.hours(hours);
  return age.days(Math.floor(hours / 24));
}

/**
 * The last conversation among a project's sessions: the newest `updatedAt` of a session a person talks in.
 * Scheduled runs, subagents and ACP sessions are left out — their activity is not the owner's conversation.
 */
export function latestConversationAt(sessions: ReadonlyArray<{ readonly key: string; readonly updatedAt: string }>): string | undefined {
  let latest: { iso: string; ms: number } | undefined;
  for (const session of sessions) {
    const kind = sessionKindOf(session.key);
    if (kind === "cron" || kind === "subagent" || kind === "acp") continue;
    const ms = Date.parse(session.updatedAt);
    if (Number.isNaN(ms)) continue;
    if (latest === undefined || ms > latest.ms) latest = { iso: session.updatedAt, ms };
  }
  return latest?.iso;
}

/** Shortens `text` to at most `width` display cells, ending in an ellipsis when cut. One line, always. */
export function fitToWidth(text: string, width: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (width <= 0) return "";
  if (stringWidth(flat) <= width) return flat;
  let out = "";
  for (const char of flat) {
    if (stringWidth(out + char) + stringWidth(ELLIPSIS) > width) break;
    out += char;
  }
  return out + ELLIPSIS;
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - stringWidth(text)));
}

function padStart(text: string, width: number): string {
  return " ".repeat(Math.max(0, width - stringWidth(text))) + text;
}

/** The status table, header first. Trailing spaces are trimmed from every line. */
export function formatProjectTable(
  rows: readonly ProjectSummary[],
  labels: ProjectTableLabels,
  options: ProjectTableOptions,
): string {
  const ages = rows.map((row) => ageLabel(row.lastActiveAt, options.nowMs, labels.age));
  const topics = options.topics;
  const topicCells = topics ? rows.map((row) => topics.get(row.name) ?? labels.age.none) : [];
  const widest = (header: string, cells: readonly string[]): number =>
    Math.max(stringWidth(header), ...cells.map((cell) => stringWidth(cell)));

  const markWidth = stringWidth(CURRENT_MARK);
  const nameWidth = widest(labels.name, rows.map((row) => row.name));
  const ageWidth = widest(labels.lastActive, ages);
  const jobsWidth = widest(labels.jobs, rows.map((row) => String(row.scheduledJobs)));
  const topicWidth = topics ? widest(labels.topic, topicCells) : 0;
  const fixed =
    markWidth + GAP.length + nameWidth + GAP.length + ageWidth + GAP.length + jobsWidth + (topics ? GAP.length + topicWidth : 0);
  const left = options.width - fixed - GAP.length;
  const descriptionWidth = left >= MIN_DESCRIPTION ? Math.min(left, widest(labels.description, rows.map((row) => row.description ?? ""))) : 0;

  const line = (mark: string, name: string, description: string, age: string, jobs: string, topic: string): string => {
    const cells = [pad(mark, markWidth), pad(name, nameWidth)];
    if (descriptionWidth > 0) cells.push(pad(fitToWidth(description, descriptionWidth), descriptionWidth));
    cells.push(pad(age, ageWidth), padStart(jobs, jobsWidth));
    if (topics) cells.push(pad(topic, topicWidth));
    return cells.join(GAP).trimEnd();
  };

  return [
    line("", labels.name, labels.description, labels.lastActive, labels.jobs, labels.topic),
    ...rows.map((row, i) =>
      line(row.current ? CURRENT_MARK : "", row.name, row.description ?? "", ages[i] ?? labels.age.none, String(row.scheduledJobs), topicCells[i] ?? ""),
    ),
  ].join("\n");
}
