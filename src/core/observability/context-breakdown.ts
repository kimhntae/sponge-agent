// ---------------------------------------------------------------------------
// Context breakdown — measures which sections take up how much of the context window.
//
// `context-usage.ts` answers "how full is it?" (one total-occupancy number), while this file
// answers **"what filled it?"**. The two are complementary views of the same window.
//
// Section boundaries are not arbitrary groupings; they mirror the assembly contract of
// `core/projects/assembly.ts`. The stable/variable split is the prompt-cache prefix contract, so
// showing the same boundaries also shows which reductions would break the cache.
//
// Pure function — no IO. Takes strings and returns numbers.
//
// Invariant: sections with 0 tokens produce no row, so the table directly shows that personal-layer parts
// are absent in a session whose output reaches third parties (trust-coordinate contract). Token
// estimation goes through `estimateTokens` alone, so it sees the same number as compaction decisions.
// ---------------------------------------------------------------------------
import type { Locale } from "../../contracts/config/locale.js";
import { estimateTokens } from "../compaction/token-estimate.js";
import { observabilityText } from "./observability-text.js";

/** Logical sections occupying the context. Part names from `assembly.ts` plus tools/history. */
export type ContextSectionId =
  | "runtimePrompt"
  | "skillsPrompt"
  | "userProfile"
  | "projectMd"
  | "structureMd"
  | "memoryMd"
  | "dailySummary"
  | "dailyLogs"
  | "todoMd"
  | "browserSites"
  | "projectHealth"
  | "tools"
  | "history";

/** stable = protected by the cache prefix. variable = may change on every run. */
export type ContextSectionGroup = "stable" | "variable" | "tools" | "history";

export type ContextSection = {
  id: ContextSectionId;
  group: ContextSectionGroup;
  /** Fixed human-readable label. Never holds the context **body text**. */
  label: string;
  tokens: number;
  /** Percentage of the total, 0..100, rounded. */
  percentOfTotal: number;
};

export type ContextBreakdown = {
  sections: ContextSection[];
  totalTokens: number;
  /** Model context window. 0 means unknown (no denominator). */
  windowTokens: number;
  /** Share of the window, 0..100. 0 when windowTokens is 0. */
  percentOfWindow: number;
};

/** Which group each section belongs to. Row names come from the copy file, keyed by the same id. */
const SECTION_GROUP: Record<ContextSectionId, ContextSectionGroup> = {
  runtimePrompt: "stable",
  skillsPrompt: "stable",
  userProfile: "stable",
  projectMd: "stable",
  structureMd: "stable",
  memoryMd: "stable",
  dailySummary: "stable",
  dailyLogs: "variable",
  todoMd: "variable",
  browserSites: "variable",
  projectHealth: "variable",
  tools: "tools",
  history: "history",
};

/** Section display order, kept the same as the assembly order (assembly.ts). */
const SECTION_ORDER: ContextSectionId[] = [
  "runtimePrompt",
  "skillsPrompt",
  "userProfile",
  "projectMd",
  "structureMd",
  "memoryMd",
  "dailySummary",
  "dailyLogs",
  "todoMd",
  "browserSites",
  "projectHealth",
  "tools",
  "history",
];

/**
 * Takes each section's raw text (or a precomputed token count) and builds the measurement.
 *
 * Sections with no value or 0 tokens **do not produce a row at all**, so that in a shared session the
 * absence of personal-layer parts is reflected automatically in the table (trust-coordinate contract).
 */
export function buildContextBreakdown(input: {
  /** Section text. If not provided or an empty string, the section is omitted. */
  texts?: Partial<Record<ContextSectionId, string | undefined>>;
  /** Sections whose token count is already known instead of text (e.g., an already summed history). */
  tokens?: Partial<Record<ContextSectionId, number | undefined>>;
  /** Model context window. If unknown, 0 or omitted. */
  windowTokens?: number;
  /** Display language of the row names. */
  locale: Locale;
}): ContextBreakdown {
  const labels = observabilityText(input.locale).contextSection;
  const measured = new Map<ContextSectionId, number>();

  for (const id of SECTION_ORDER) {
    const explicit = input.tokens?.[id];
    if (typeof explicit === "number") {
      if (explicit > 0) measured.set(id, explicit);
      continue;
    }
    const text = input.texts?.[id];
    if (typeof text !== "string" || text.length === 0) continue;
    const t = estimateTokens(text);
    if (t > 0) measured.set(id, t);
  }

  let totalTokens = 0;
  for (const t of measured.values()) totalTokens += t;

  const sections: ContextSection[] = [];
  for (const id of SECTION_ORDER) {
    const tokens = measured.get(id);
    if (tokens === undefined) continue;
    sections.push({
      id,
      group: SECTION_GROUP[id],
      label: labels[id],
      tokens,
      percentOfTotal: totalTokens === 0 ? 0 : Math.round((tokens / totalTokens) * 100),
    });
  }

  const windowTokens = input.windowTokens ?? 0;
  const percentOfWindow =
    windowTokens > 0 ? Math.min(100, Math.round((totalTokens / windowTokens) * 100)) : 0;

  return { sections, totalTokens, windowTokens, percentOfWindow };
}

/** Tokens taken up by tool definitions. Names, descriptions, and schemas all go into the prompt. */
export function estimateToolDefinitionTokens(
  tools: ReadonlyArray<{ name: string; description: string; inputSchema: unknown }>,
): number {
  let total = 0;
  for (const tool of tools) {
    total += estimateTokens(tool.name);
    total += estimateTokens(tool.description);
    total += estimateTokens(JSON.stringify(tool.inputSchema ?? {}));
  }
  return total;
}
