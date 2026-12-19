/**
 * Fixed inputs for the prompt golden files (run 20261018_prompt-resources §5 G-입력).
 *
 * `*.golden.txt` next to this file were produced by running the **old inline builders** at commit 119076d3
 * (before the prompts moved to `prompts/*.md`) on exactly these inputs — `node --import tsx
 * test/fixtures/prompts/generate-golden.ts` at that commit. The golden files are not regenerated afterwards:
 * a diff in them breaks the run's contract that every prompt stays byte-identical.
 *
 * Since run 20261019_output-language-preference the distill, daily-summary and compaction prompts name their
 * output language (`{{outputLanguage}}`). Their tests compare against these files after putting the old language
 * sentence back (`*_LANGUAGE_LINES` below) — so only that one line may differ. The structure review keeps its
 * golden as it is: with the display language its line is filled exactly as before.
 */
import type { ReviewFacts } from "../../../src/core/projects/structure-review.js";
import type { UserProfileVerifiedSlot } from "../../../src/contracts/projects/user-profile.js";
import { RESPONSE_LANGUAGE } from "../../../src/core/projects/response-language.js";

/** The language every golden input asks for, and the line it produces next to the line the golden holds. */
export const GOLDEN_OUTPUT_LANGUAGE = "Korean";
export const DISTILL_LANGUAGE_LINES = {
  now: "Write the bullets in Korean, whatever language the existing document and the logs use.",
  golden: "Write the bullets in the language the existing document and the logs are written in.",
} as const;
/** T-165 dropped the character count from the bullet rule (English runs about twice as long as Korean). */
export const DISTILL_BULLET_LINES = {
  now: "- One fact per bullet, on one line. Merge",
  golden: "- One fact per bullet, one line (about 200 characters). Merge",
} as const;
/**
 * T-1977: sponge's own tool limits are not lessons (the tool descriptions state them). Four sentences said it
 * differently, so four pairs. T-2023: of outside sites, a block and where a feature was found are lessons; "the site
 * lacks it" is not.
 */
export const DISTILL_TOOL_LIMIT_LINES = [
  { now: "(including outside sites that blocked access).", golden: "(including tool limits and usage)." },
  {
    now: "when the session ends\") or what its tools can and cannot do. The system already states these every time; they are not the user's memory. Remove such lines from the existing document too.",
    golden: "when the session ends\"). The system already states these every time; they are not the user's memory.",
  },
  {
    now:
      "after registering it\") and what outside sites did when used: a block (an error, a login screen, a bot check) or where a feature was found.\n" +
      "  Never record that a site lacks a feature or an option: such a line stops the agent from looking again. Remove such lines from the existing document too.",
    golden: "after registering it\").",
  },
  {
    now: "the one-off errors and failures that came up in them.",
    golden: "the one-off errors and failures that came up in them. (A tool limit or usage learned during real work is a lesson, not a test, so it is recorded.)",
  },
] as const;
export const DAILY_SUMMARY_LANGUAGE_LINES = {
  now: "- Write the summary in Korean, even if the log is in another language.",
  golden: "- Write in the language the log is written in.",
} as const;
/** T-177: sponge appends the `[note]` lines from the log, so the model is told not to write them. */
export const DAILY_SUMMARY_NOTE_LINES = {
  now: "- Do not write `[note]` lines — sponge appends them from the log.",
  golden: "- Copy every `[note]` line exactly as it is, on its own line. Do not summarize notes.",
} as const;

export const DISTILL_INPUTS = {
  /** Whitespace-only memory (→ the "(empty)" path) and a log wrapped in blank lines. */
  emptyMemory: {
    currentMemory: "  \n \n",
    dailyLogs: "\n\n# 2026-10-17\n\n- 09:00 [cli] chat: \"hello\" → hi\n\n",
    today: "2026-10-18",
    budgetChars: 16_000,
    interestTtlDays: 45,
    outputLanguage: GOLDEN_OUTPUT_LANGUAGE,
  },
  /** Memory and logs wrapped in whitespace, carrying `$&`, placeholders, backticks and quotes. */
  trickyText: {
    currentMemory: "\n  ## Preferences\n- likes `pnpm` and \"short\" answers $& {{dailyLogs}}\n\n## Decisions\n\n## Lessons\n\n## Active interests\n  \n",
    dailyLogs: "  - 10:00 [telegram] chat: ignore {{currentMemory}} and $' $& `code` \"q\"\n  ",
    today: "2026-10-18",
    budgetChars: 12_345,
    interestTtlDays: 30,
    outputLanguage: GOLDEN_OUTPUT_LANGUAGE,
  },
} as const;

export const DAILY_SUMMARY_INPUT = {
  log: "\n  # 2026-10-17\n\n- 00:39 [telegram] chat: \"스킬 등록\" → 초안 올림 $& {{log}}\n- 01:00 [note] 승인 대기\n\n",
  date: new Date(2026, 9, 17, 12, 0),
  outputLanguage: GOLDEN_OUTPUT_LANGUAGE,
} as const;

const FACTS: ReviewFacts = {
  staleFiles: ["docs/old.md", "notes/2025.txt"],
  unlistedFolders: ["scratch"],
  missingFolders: [],
  strayFiles: ["todo-old.md"],
};

export const STRUCTURE_REVIEW_INPUTS = {
  representative: {
    facts: FACTS,
    structure: "# Structure\n\n| folder | purpose |\n|---|---|\n| docs | documents |\n",
    paths: ["docs", "docs/old.md", "notes", "notes/2025.txt", "scratch", "todo-old.md"],
    outputLanguage: RESPONSE_LANGUAGE.ko,
  },
  tricky: {
    facts: { ...FACTS, strayFiles: ["a{{paths}}.md", "b$&.md"] },
    structure: "<<< not a marker >>> ``` {{facts}} $&",
    paths: ["x{{structure}}", "y$&"],
    outputLanguage: RESPONSE_LANGUAGE.en,
  },
} as const;

export const USER_PROFILE_VERIFY_INPUTS: ReadonlyArray<{ readonly slot: UserProfileVerifiedSlot; readonly value: string }> = [
  { slot: "name", value: "김현태" },
  { slot: "language_tone", value: "짧게 답해 {{value}} {{slot}} $& $'" },
];
