/**
 * core/cron/job-name.ts
 *
 * The display name of a job made by `cron_create` — a pure function, no IO.
 *
 * The name heads every delivered result (`⏰ [project] <name>`) and every `cron_list` line, so the user
 * recognises a job by it. A short name from the model wins; without one, the instruction's first sentence
 * stands in. Either way a name longer than the limit is cut at the last space inside it and ends in `…`,
 * so it never stops mid-word and always shows that it was cut.
 *
 * Lengths count code points, not UTF-16 units, so an emoji is never split in half.
 *
 * The stored name carries no prefix: the header's `⏰ [project]` already says it is a scheduled job (T-264).
 * The stored name is shown as it is.
 */

/** The longest stored name, `…` included. */
export const CRON_JOB_NAME_MAX = 60;

const ELLIPSIS = "…";

/**
 * A sentence ends at the first newline, at `.`·`!`·`?` followed by whitespace or the end, or at `。`
 * (CJK text puts no space after it). A dot inside a token (`3.5`, `naver.com`) is not an end because no
 * space follows it.
 */
const SENTENCE_END = /^(.*?(?:[.!?](?=\s|$)|。|(?=\n)))/s;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function firstSentence(text: string): string {
  const match = SENTENCE_END.exec(text.trim());
  return match?.[1] ?? text;
}

function capLength(text: string): string {
  const points = [...text];
  if (points.length <= CRON_JOB_NAME_MAX) return text;
  const window = points.slice(0, CRON_JOB_NAME_MAX - 1);
  const lastSpace = window.lastIndexOf(" ");
  // No space in the window (a long run of Korean without spaces, a URL): a hard cut is the only option.
  const kept = lastSpace > 0 ? window.slice(0, lastSpace) : window;
  return `${kept.join("").trimEnd()}${ELLIPSIS}`;
}

/**
 * The stored job name. `name` is the model's short name; blank or absent means it is derived from
 * `prompt`'s first sentence.
 */
export function cronJobName(prompt: string, name?: string): string {
  const given = name === undefined ? "" : collapseWhitespace(name);
  const base = given !== "" ? given : collapseWhitespace(firstSentence(prompt));
  return capLength(base);
}

/**
 * True when no usable name was given, so the stored name is the one derived from the instruction.
 * `cron_create` records this as `nameAuto` so `cron_update` knows whether a changed instruction should
 * rename the job.
 */
export function isDerivedName(given: string | undefined): boolean {
  return given === undefined || collapseWhitespace(given) === "";
}

/**
 * Whether a job's name is the auto-derived one, as `cron_create` recorded it in `nameAuto`. A job without
 * that record (a config job) keeps its name when its instruction changes.
 */
export function nameIsAuto(job: { nameAuto?: boolean }): boolean {
  return job.nameAuto === true;
}
