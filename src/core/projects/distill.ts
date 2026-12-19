/**
 * core/projects/distill.ts
 *
 * Distillation (full rewrite): prompt builder, output validation, and post-processing.
 * Pure functions, no IO (loop D, §5.3).
 *
 * Distillation does not append bullets to memory.md; it **rewrites the entire document**. It takes
 * the existing memory.md plus the new daily logs and returns the whole new document. The fixed
 * 4-section frame, the ban on state snapshots, and interest lifetimes let stale entries drop out
 * on their own. The LLM call and file IO belong to the app layer (DistillationService).
 *
 * The parts the model may get wrong (expired interests, missing dates, sharp shrinkage, injection)
 * are not left to prompt instructions; this file's **deterministic post-processing and validation**
 * closes them off.
 */
import type { PromptTemplate } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";

/**
 * Explicit marker meaning "nothing new to reflect" (WARN-06). An empty response cannot be told
 * apart from a provider soft failure (filtered or truncated), so it is treated as a failure; a
 * normal no-op requires the LLM to return this marker exactly.
 */
export const DISTILL_NOTHING_MARKER = "NOTHING";

/**
 * The fixed 4 sections of memory.md; this order and these headings are the contract of what a rewrite
 * outputs and of what counts as an already structured document. English for every user — the bullets
 * under them stay in the user's language.
 */
export const MEMORY_SECTIONS = ["## Preferences", "## Decisions", "## Lessons", "## Active interests"] as const;
export const INTEREST_SECTION = MEMORY_SECTIONS[3];

/** Removes an interest that has not been mentioned for more than this many days since its last mention. */
export const INTEREST_TTL_DAYS = 45;
/** Rejects a new document smaller than this fraction of the previous size (guards against data loss). */
export const MIN_KEEP_RATIO = 0.5;
/**
 * The first rewrite (migration) of a memory.md without the 4 sections drops environment and
 * state items, so the threshold is relaxed for it.
 */
export const MIGRATION_MIN_KEEP_RATIO = 0.25;
/**
 * Upper bound on the number of days with daily logs that one rewrite reads. Any excess is
 * picked up by the next run.
 */
export const REWRITE_MAX_LOG_DAYS = 28;
/**
 * Upper bound on the characters of daily logs that one rewrite reads, so the call does not
 * exceed the context in projects with large daily logs.
 */
export const REWRITE_MAX_LOG_CHARS = 60_000;

/** The placeholders of `prompts/distill.md`, each exactly once (checked when the Gateway starts). */
export const DISTILL_PROMPT_PLACEHOLDERS = [
  "sections",
  "today",
  "interestTtlDays",
  "budgetChars",
  "nothingMarker",
  "currentMemory",
  "dailyLogs",
  "outputLanguage",
] as const;

/**
 * Rewrite prompt: has the model rewrite the **entire document** from the existing memory.md and
 * the undistilled daily logs. If there is nothing new to reflect, it returns exactly `NOTHING`.
 * The sentences are in `prompts/distill.md`; the section headings and the marker come from the
 * constants above, the same ones `validateRewriteOutput` checks the answer against.
 */
export function buildRewritePrompt(
  template: PromptTemplate,
  params: {
    currentMemory: string;
    dailyLogs: string;
    /** Today's date (YYYY-MM-DD), the reference for an interest's last-mention date. */
    today: string;
    budgetChars: number;
    interestTtlDays: number;
    /** The language of the bullets (`outputLanguage()` in `output-language.ts`). */
    outputLanguage: string;
  },
): string {
  return fillTemplate(template.body, {
    sections: MEMORY_SECTIONS.join("\n"),
    today: params.today,
    interestTtlDays: params.interestTtlDays,
    budgetChars: params.budgetChars,
    nothingMarker: DISTILL_NOTHING_MARKER,
    currentMemory: params.currentMemory.trim() || "(empty)",
    dailyLogs: params.dailyLogs.trim(),
    outputLanguage: params.outputLanguage,
  });
}

export type RewriteValidation =
  | {
      ok: true;
      /** The `NOTHING` marker: an explicit signal that there is nothing new to reflect. */
      nothing?: boolean;
      /**
       * The existing memory.md had none of the 4 sections (first rewrite), so the shrinkage bar is relaxed.
       */
      migration: boolean;
    }
  | { ok: false; reason: string };

function sectionHeadingLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => /^##\s/.test(l));
}

/** Whether the existing memory.md has any fixed 4-section heading (none means first rewrite = migration). */
function hasFixedStructure(memory: string): boolean {
  const headings = new Set(sectionHeadingLines(memory));
  return MEMORY_SECTIONS.some((s) => headings.has(s));
}

/**
 * Validates LLM output: the line of defense that keeps memory.md from being corrupted. Size is
 * measured in **characters** (the same unit as the budget).
 *
 * - Exactly `NOTHING` (after trim) is a normal no-op. Any other **empty or whitespace-only output
 *   is a failure**: it cannot be told apart from a provider soft failure, so the watermark must not advance.
 * - All 4 sections must be present in this order, and no other `##` heading is allowed (`###` is allowed).
 * - Exceeding the budget or a sharp drop from the previous size is a failure. If the existing
 *   document was empty, the drop check is skipped.
 */
export function validateRewriteOutput(
  text: string,
  opts: { currentMemory: string; budgetChars: number },
): RewriteValidation {
  const trimmed = text.trim();
  if (trimmed === DISTILL_NOTHING_MARKER) {
    return { ok: true, nothing: true, migration: false };
  }
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty output (soft failure — no change is signalled by the NOTHING marker)" };
  }

  const headings = sectionHeadingLines(trimmed);
  const allowed = new Set<string>(MEMORY_SECTIONS);
  const stray = headings.find((h) => !allowed.has(h));
  if (stray !== undefined) {
    return { ok: false, reason: `section heading not allowed: ${stray}` };
  }
  let cursor = -1;
  for (const section of MEMORY_SECTIONS) {
    const at = headings.indexOf(section);
    if (at === -1) return { ok: false, reason: `section missing: ${section}` };
    if (at <= cursor) return { ok: false, reason: `section out of order: ${section}` };
    cursor = at;
  }

  if (trimmed.length > opts.budgetChars) {
    return { ok: false, reason: `over budget (${String(trimmed.length)} > ${String(opts.budgetChars)} characters)` };
  }

  const before = opts.currentMemory.trim();
  const migration = before.length > 0 && !hasFixedStructure(before);
  if (before.length > 0) {
    const ratio = migration ? MIGRATION_MIN_KEEP_RATIO : MIN_KEEP_RATIO;
    if (trimmed.length < before.length * ratio) {
      return {
        ok: false,
        reason: `sharp drop in size (${String(before.length)} → ${String(trimmed.length)} characters, below the ${String(Math.round(ratio * 100))}% bar)`,
      };
    }
  }
  return { ok: true, migration };
}

/** A level-1 heading line (`# title`); `##` section headings and `#word` without a space are not titles. */
const TITLE_RE = /^# \S/;

/** The first non-blank line and the lines after it. */
function splitFirstLine(doc: string): { first: string | undefined; rest: string } {
  const lines = doc.split("\n");
  const at = lines.findIndex((l) => l.trim().length > 0);
  if (at === -1) return { first: undefined, rest: "" };
  return { first: lines[at], rest: lines.slice(at + 1).join("\n") };
}

/**
 * Keeps the file's title line across a rewrite (T-1447). The template creates memory.md with a
 * level-1 title, but the rewrite prompt only asks for the 4 sections, so the model's answer usually
 * comes back without it. The title is not left to the model: when the existing document starts with
 * a title, that exact line heads the result and any title the model wrote at the top is dropped, so
 * there is always one title and it never changes. When the existing document has no title (the user
 * removed it, or the file is empty), the answer is returned as is — code does not add a title back.
 * Applied before validation so the budget and shrink checks see the document that will be written.
 */
export function keepMemoryTitle(currentMemory: string, rewritten: string): string {
  const { first: title } = splitFirstLine(currentMemory);
  if (title === undefined || !TITLE_RE.test(title)) return rewritten;
  const answer = splitFirstLine(rewritten);
  const body = answer.first !== undefined && TITLE_RE.test(answer.first) ? answer.rest : rewritten;
  return `${title}\n\n${body.replace(/^(?:[ \t]*\n)+/, "")}`;
}

/** The last-mention suffix: `(last mentioned YYYY-MM-DD)`. */
const DATE_LABEL = "last mentioned";
const DATE_SUFFIX_RE = /\s*\(last mentioned (\d{4}-\d{2}-\d{2})\)\s*$/;
/**
 * When the model shortens the format to just `(2026-10-03)`, that date is promoted to the
 * last-mention date (overwriting it with today would mean the interest never expires).
 */
const PLAIN_DATE_SUFFIX_RE = /\s*\((\d{4}-\d{2}-\d{2})\)\s*$/;
const ANY_DATE_SUFFIX_RE = /\s*\(last mentioned [^)]*\)\s*$/;
const BULLET_RE = /^[-*]\s/;

function isRealDate(dateStr: string): boolean {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === dateStr;
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Normalizes only the interests section (`INTEREST_SECTION`). This is deterministic post-processing,
 * so it always applies regardless of LLM instructions.
 * - If an item ends with only `(YYYY-MM-DD)` (shortened format), that date is promoted to the
 *   last-mention suffix.
 * - If a top-level bullet has no valid date (missing or malformed), it is filled in with today's date.
 * - If the last mention is earlier than `today - ttlDays`, that bullet (and its indented sub-lines) is
 *   removed. Future dates are kept.
 * Other sections and section headings are byte-for-byte unchanged; the heading stays even if every
 * item expires.
 */
export function normalizeInterests(doc: string, today: string, ttlDays: number): string {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === INTEREST_SECTION);
  if (start === -1) return doc;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i]!)) {
      end = i;
      break;
    }
  }

  const cutoff = addDays(today, -ttlDays);
  const out: string[] = lines.slice(0, start + 1);
  let i = start + 1;
  while (i < end) {
    const line = lines[i]!;
    if (!BULLET_RE.test(line)) {
      out.push(line);
      i += 1;
      continue;
    }
    // A top-level bullet plus its following indented sub-lines form one group; keep or remove them as a unit.
    let groupEnd = i + 1;
    while (groupEnd < end && /^\s+\S/.test(lines[groupEnd]!)) groupEnd += 1;

    const exact = DATE_SUFFIX_RE.exec(line);
    const plain = exact ? null : PLAIN_DATE_SUFFIX_RE.exec(line);
    const date = exact?.[1] ?? plain?.[1];
    if (date !== undefined && isRealDate(date)) {
      if (date >= cutoff) {
        // A line already in the current form is kept byte for byte; the shortened form is rewritten to it.
        const head = plain ? `${line.replace(PLAIN_DATE_SUFFIX_RE, "").trimEnd()} (${DATE_LABEL} ${date})` : line;
        out.push(head, ...lines.slice(i + 1, groupEnd));
      }
    } else {
      const stamped = `${line.replace(ANY_DATE_SUFFIX_RE, "").trimEnd()} (${DATE_LABEL} ${today})`;
      out.push(stamped, ...lines.slice(i + 1, groupEnd));
    }
    i = groupEnd;
  }
  out.push(...lines.slice(end));
  return out.join("\n");
}

function contentLines(doc: string): string[] {
  return doc
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Lines present only in the new document (not in the old one); these are the injection scan targets.
 * Compared after trim, so indentation and order changes do not count as new lines.
 * Returned in order of first appearance in the new document, with duplicates listed once.
 */
export function findInjectedLines(oldDoc: string, newDoc: string): string[] {
  const before = new Set(contentLines(oldDoc));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of contentLines(newDoc)) {
    if (before.has(line) || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

export type MemoryChange = { added: string[]; removed: string[] };

/**
 * Change summary: a line-by-line deterministic diff (no LLM call). Repeated lines are compared as a
 * multiset that includes counts, and an edit appears as a removal plus an addition. Pure reordering
 * and whitespace differences are not changes.
 */
export function summarizeMemoryChange(oldDoc: string, newDoc: string): MemoryChange {
  const counts = new Map<string, number>();
  for (const line of contentLines(oldDoc)) counts.set(line, (counts.get(line) ?? 0) + 1);

  const added: string[] = [];
  for (const line of contentLines(newDoc)) {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1);
    else added.push(line);
  }
  const removed: string[] = [];
  for (const line of contentLines(oldDoc)) {
    const left = counts.get(line) ?? 0;
    if (left > 0) {
      counts.set(line, left - 1);
      removed.push(line);
    }
  }
  return { added, removed };
}

/** Human-readable change summary file body, written under `memory/distill/`. */
export function renderChangeSummary(params: {
  at: string;
  change: MemoryChange;
  migration: boolean;
  snapshot?: string | undefined;
}): string {
  const bullets = (items: string[]): string =>
    items.length > 0 ? items.map((l) => `- ${l}`).join("\n") : "- (none)";
  return [
    `# memory.md distillation change summary (${params.at})`,
    "",
    ...(params.migration ? ["> First rewrite (reclassified into the 4-section structure) — environment and state items may have been dropped.", ""] : []),
    ...(params.snapshot ? [`Snapshot of the previous document: ${params.snapshot}`, ""] : []),
    `## Added (${String(params.change.added.length)})`,
    bullets(params.change.added),
    "",
    `## Removed (${String(params.change.removed.length)})`,
    bullets(params.change.removed),
    "",
  ].join("\n");
}
