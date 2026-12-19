/**
 * core/projects/daily-log.ts
 *
 * Entry format of the daily log (memory/logs/YYYY-MM-DD.md) — pure functions, no IO.
 * Conversation entries are written mechanically by the harness at run end (D17).
 * Tool calls and outputs are not included — that is the role of the transcript JSONL.
 */

/**
 * Length limit (chars) for each of the request and response summaries **in the file**. The file is the detail
 * layer the agent opens on demand (the prompt carries the daily summary instead), so it keeps more than the
 * prompt does; `INJECT_ENTRY_MAX_CHARS` is the separate limit for what goes into the prompt.
 */
export const ENTRY_FIELD_LIMIT = 1000;

/*
 * The three injection limits below are the only bound on how much of the daily log reaches the prompt — there is
 * no separate daily log budget or health signal. At most 12 + 8 entries of 400 chars (about 8,000 chars) are
 * injected, so a budget near that size fired only when both tails were full and only restated these limits; it
 * was removed (T-1428).
 */
/** Length limit (chars) of one entry when it is injected into the prompt (`tailEntries`). */
export const INJECT_ENTRY_MAX_CHARS = 400;
/** Most recent entries of today's log injected into the prompt. */
export const TODAY_INJECT_ENTRIES = 12;
/** Most recent entries of yesterday's log injected while its daily summary is missing (fallback). */
export const YESTERDAY_FALLBACK_ENTRIES = 8;

/**
 * Folders under `memory/`, relative to the project folder — the single definition every reader and writer
 * joins. One kind per folder, so a grep or glob over one folder never hits another kind:
 * raw daily logs (the only place they live — whether a day was distilled is the `distilledUntil` watermark,
 * not a folder), the daily summaries of those logs (same date names), and what each distillation changed in
 * `memory.md`.
 */
export const DAILY_LOG_DIR = ["memory", "logs"] as const;
export const DAILY_SUMMARY_DIR = ["memory", "summary"] as const;
export const DISTILL_SUMMARY_DIR = ["memory", "distill"] as const;

/**
 * [note] entry line matcher — owned together with the entry format (`- HH:MM [note] …`).
 * To avoid false matches on a "[note]" string elsewhere in the body (e.g. quoted in a
 * conversation summary), it matches only on the line prefix (INFO-03).
 */
export const NOTE_LINE_RE = /^\s*-\s*\d{1,2}:\d{2}\s*\[note\]/m;

export interface ConversationEntryInput {
  /** Entry timestamp. */
  at: Date;
  /** Channel label (e.g. "cli", "telegram"). */
  channel: string;
  /** Raw user request — truncated here. */
  request: string;
  /** Raw final response — truncated here; truncation replaces a summary without an extra LLM call. */
  response: string;
}

function truncateOneLine(text: string, limit: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, limit - 1)}…`;
}

function formatTime(at: Date): string {
  const hh = String(at.getHours()).padStart(2, "0");
  const mm = String(at.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Builds the single line `- HH:MM [channel] <conversation label>: "request summary" → response summary`. */
export function formatConversationEntry(input: ConversationEntryInput): string {
  const request = truncateOneLine(input.request, ENTRY_FIELD_LIMIT);
  const response = truncateOneLine(input.response, ENTRY_FIELD_LIMIT);
  return `- ${formatTime(input.at)} [${input.channel}] chat: "${request}" → ${response}`;
}

/**
 * The local calendar day as `YYYY-MM-DD` — the daily log's key. The daily log file, its heading, the
 * distillation summary names and the structure archive folder all spell the day this way.
 */
export function localDayKey(at: Date): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, "0");
  const d = String(at.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Daily log file name (YYYY-MM-DD, local time). */
export function dailyLogFileName(at: Date): string {
  return `${localDayKey(at)}.md`;
}

/**
 * File name of a distillation change summary in `memory/distill/`: `YYYY-MM-DD-HHmmss.md` in local time, so
 * names sort by time and a grep for a date finds them. The writer adds `-2`, `-3`… when the name is taken
 * (two distillations ending in the same second) — that needs the folder, so it is not decided here.
 */
export function distillSummaryFileName(at: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `${localDayKey(at)}-${time}.md`;
}

/**
 * Matcher for an entry's first line: a line starting with `- HH:MM [` begins a new entry.
 * Any other line continues the previous entry.
 */
const ENTRY_HEAD_RE = /^\s*-\s*(\d{1,2}):(\d{2})\s*\[/;

/**
 * Keeps only the parts of the daily log that may be injected even after the session is `/clear`ed.
 *
 * - Logs from a day **before the reset day** → all excluded (tomorrow, today's log re-enters
 *   as "yesterday's log", so it is also cut by date)
 * - Logs from the **reset day** → only entries recorded **after** the reset time (in minutes).
 *   Entries in the same minute are excluded (they may be from before the reset)
 * - Logs from **after the reset day** → kept as is
 *
 * Entry timestamps use the same local time basis as `formatConversationEntry`. If no entries remain,
 * returns `undefined`.
 */
export function dailyLogAfterReset(logText: string, logDate: Date, resetAt: Date): string | undefined {
  const logDay = dailyLogFileName(logDate);
  const resetDay = dailyLogFileName(resetAt);
  if (logDay < resetDay) return undefined;
  if (logDay > resetDay) return logText;

  const resetMinute = resetAt.getHours() * 60 + resetAt.getMinutes();
  const kept: string[] = [];
  let keeping = false;
  let sawEntry = false;
  for (const line of logText.split("\n")) {
    const head = ENTRY_HEAD_RE.exec(line);
    if (head) {
      sawEntry = true;
      keeping = Number(head[1]) * 60 + Number(head[2]) > resetMinute;
      if (keeping) kept.push(line);
      continue;
    }
    // The header before the first entry (e.g. `# YYYY-MM-DD`) matters only if entries are kept; see below.
    if (!sawEntry) continue;
    if (keeping) kept.push(line);
  }
  const body = kept.join("\n").trim();
  return body ? body : undefined;
}

/** The `- HH:MM ` prefix of an entry head, up to its `[` label. */
const ENTRY_HEAD_TIME_RE = /^\s*-\s*\d{1,2}:\d{2}\s*(?=\[)/;

/** The `[<channel>] chat:` head of a conversation entry, after its time prefix. */
const CONVERSATION_HEAD_RE = /^\[([^\]]+)\] chat:/;

/**
 * The log without the conversation entries of one channel — the conversation the prompt is being built for.
 *
 * That conversation's turns already reach the model as its own history, so the same request and reply would be
 * sent twice (T-1151 measured it). Entries of other channels and `[note]` entries stay: they are what this
 * conversation cannot see otherwise. Entries are matched on the `- HH:MM [<channel>] chat:` head that
 * `formatConversationEntry` writes, with the same entry boundaries as `tailEntries`. When no entry is left the
 * result is an empty string, so a title line alone never reaches the prompt. An undefined channel returns the
 * log as is.
 */
export function withoutChannelEntries(logText: string, channel: string | undefined): string {
  if (channel === undefined) return logText;
  const kept: string[] = [];
  let dropping = false;
  let keptEntry = false;
  for (const line of logText.split("\n")) {
    const time = ENTRY_HEAD_TIME_RE.exec(line);
    if (time) {
      const label = CONVERSATION_HEAD_RE.exec(line.slice(time[0].length))?.[1];
      dropping = label !== undefined && label === channel;
      if (!dropping) keptEntry = true;
    }
    if (!dropping) kept.push(line);
  }
  return keptEntry ? kept.join("\n") : "";
}

/**
 * The last `n` entries of a daily log, oldest first, each cut to `maxChars` — what the prompt carries of a log.
 *
 * Entry boundaries follow `dailyLogAfterReset`: a line starting with `- HH:MM [` opens an entry and any other
 * line continues it, so a multi-line response stays whole and a `[note]` line counts as an entry. Lines before
 * the first entry (the `# YYYY-MM-DD` title) are not entries. Returns an empty string when there are none.
 */
export function tailEntries(logText: string, n: number, maxChars: number): string {
  const entries: string[][] = [];
  for (const line of logText.split("\n")) {
    if (ENTRY_HEAD_RE.test(line)) {
      entries.push([line]);
      continue;
    }
    const current = entries[entries.length - 1];
    if (current) current.push(line);
  }
  if (n <= 0) return "";
  return entries
    .slice(-n)
    .map((lines) => {
      const entry = lines.join("\n").trimEnd();
      return entry.length <= maxChars ? entry : `${entry.slice(0, maxChars - 1)}…`;
    })
    .join("\n");
}
