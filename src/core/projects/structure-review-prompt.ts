/**
 * core/projects/structure-review-prompt.ts
 *
 * The prompt and the answer of the structure review's model call — pure, no IO. The sentences are in
 * `prompts/structure-review.md`, the fact headings and list markers in the model-copy catalog
 * (`messages.structureReview`); the call is in `app/projects/structure-proposer.ts`.
 *
 * File names and the body of `STRUCTURE.md` are text someone else may have written, and they go into
 * the prompt. Two things keep them from speaking as the instructions:
 *
 * - **Sections are opened and closed by marker lines**, and every inserted text has the marker
 *   characters and code fences replaced with look-alikes first. The number and order of the markers
 *   is the same whatever the files are called. A path changed this way no longer matches the survey,
 *   so an operation on it is dropped by the checks — the safe side.
 * - **Only names and one table are sent.** The bodies of `memory.md`, `todo.md`, `PROJECT.md` and of
 *   ordinary files never enter the prompt; the facts are derived from them by code.
 *
 * The answer must be one JSON object and nothing else. Prose around it, two objects or a cut-off
 * object mean "no proposal": digging a plan out of surrounding text would make the extraction rule
 * decide what the plan is.
 */
import {
  isStructurePlanPath,
  STRUCTURE_REVIEW_MAX_OPS,
  STRUCTURE_REVIEW_TEXT_MAX_CHARS,
} from "../../contracts/projects/structure-review.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { asRecord } from "../../contracts/parse.js";
import { parsePromptTemplate, type PromptTemplate, type PromptTemplateResult } from "../text/prompt-template.js";
import { fillTemplate } from "../text/template.js";
import { STRUCTURE_MAX_ROWS_PER_TABLE } from "./file-contracts.js";
import type { ReviewFacts } from "./structure-review.js";

/**
 * The placeholders of `prompts/structure-review.md`, each exactly once. `outputLanguage` names the language
 * of what the model writes for the person ("reason", "purpose") — the rule is `core/projects/output-language.ts`. The
 * last three are the limits the plan is checked against, so the prompt states the numbers the code enforces.
 */
const PLACEHOLDERS = ["facts", "structure", "paths", "outputLanguage", "textMaxChars", "maxOps", "maxRows"] as const;

/** The fact headings and list markers of the prompt (`messages.structureReview`). */
const COPY = MODEL_COPY.messages.structureReview;

/** Most paths listed in one prompt. */
export const STRUCTURE_REVIEW_PROMPT_MAX_PATHS = 400;

export type StructureReviewTemplate = PromptTemplate;

/** Takes the prompt file's text under the shared template rules (`parsePromptTemplate`). */
export function parseStructureReviewPrompt(text: string): PromptTemplateResult {
  return parsePromptTemplate(text, PLACEHOLDERS);
}

/** Replaces what could open or close a section, or a code block, with characters that cannot. */
export function neutralizePromptText(text: string): string {
  return text.replace(/<<</g, "‹‹‹").replace(/>>>/g, "›››").replace(/```/g, "'''");
}

function listLines(paths: readonly string[]): string {
  const safe = paths.filter(isStructurePlanPath).map(neutralizePromptText);
  return safe.length === 0 ? COPY.none : safe.join("\n");
}

function factsText(facts: ReviewFacts): string {
  return [
    `${COPY.staleFiles}\n${listLines(facts.staleFiles)}`,
    `${COPY.unlistedFolders}\n${listLines(facts.unlistedFolders)}`,
    `${COPY.missingFolders}\n${listLines(facts.missingFolders)}`,
    `${COPY.strayFiles}\n${listLines(facts.strayFiles)}`,
  ].join("\n\n");
}

/**
 * The prompt for one review. `paths` is the list of files and folders a plan may name; names that
 * are not plan paths (a line break in a file name, for example) are left out, so one path is one line.
 * `outputLanguage` is the language of the sentences the person reads (`outputLanguage()` in `output-language.ts`).
 */
export function buildStructureReviewPrompt(
  template: StructureReviewTemplate,
  input: {
    readonly facts: ReviewFacts;
    readonly structure: string | undefined;
    readonly paths: readonly string[];
    readonly outputLanguage: string;
  },
): string {
  const paths = input.paths.slice(0, STRUCTURE_REVIEW_PROMPT_MAX_PATHS);
  const more = input.paths.length - paths.length;
  const pathsText = more > 0 ? `${listLines(paths)}\n${fillTemplate(COPY.moreNotListed, { count: more })}` : listLines(paths);
  // One pass: an inserted text can neither expand `$&` nor introduce another placeholder.
  return fillTemplate(template.body, {
    facts: factsText(input.facts),
    structure: neutralizePromptText(input.structure ?? COPY.noStructure),
    paths: pathsText,
    outputLanguage: input.outputLanguage,
    textMaxChars: STRUCTURE_REVIEW_TEXT_MAX_CHARS,
    maxOps: STRUCTURE_REVIEW_MAX_OPS,
    maxRows: STRUCTURE_MAX_ROWS_PER_TABLE,
  });
}

/**
 * The model's answer as a JSON value, or `undefined` when the answer is not exactly one JSON object
 * (one ```json fence around it is allowed). Never throws.
 */
export function extractStructurePlanJson(reply: string): unknown {
  let text = reply.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1]!.trim();
  if (!text.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return asRecord(value);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
