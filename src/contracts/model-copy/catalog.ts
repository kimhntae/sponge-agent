/**
 * contracts/model-copy/catalog.ts — Every short sentence sent to the model, in one place.
 *
 * Location rule (run 20261019_model-sentence-location, T-116): a model-facing sentence of one paragraph
 * or less — a denial reason, guidance inside a tool result, a tool description — lives in one of the
 * JSON files next to this module. Multi-paragraph bodies live in `prompts/*.md` and are loaded at boot.
 * `test/tooling/model-copy-location.test.ts` fails when an instruction literal appears anywhere else.
 *
 * What stays out (run 20261019_model-copy-labels, T-110): a purely factual label inside a tool result or
 * error — `unknown tool "x"`, `cannot read file — ENOENT`, `No matches found.` — stays next to the branch
 * that produces it, because it changes when that branch changes. A sentence that tells the model what to
 * do next ("pass recursive: true") is guidance and lives here, even when the rest of its file is labels.
 *
 * Model copy is English only (one set, not per language — unlike `contracts/copy/`). When the same fact
 * is told to the user and to the model, the model's sentence is here and the user's is in the display
 * catalog, even while the English words are equal: tidying a screen text must not change model input.
 *
 * A sentence that carries a value names it as a `{{name}}` placeholder; the code that builds the sentence
 * fills it with `fillTemplate` (`core/text/template.ts`), the one placeholder syntax shared with the display
 * catalogs and the prompt files. A sentence that names another tool writes `{{tool:<internal name>}}`, never the
 * bare name: the model on the MCP bridge calls tools as `mcp__sponge__<name>`, so the provider boundary fills it
 * (`core/tools/tool-name-placeholder.ts`) and `fillTemplate` leaves it alone. `test/tooling/model-copy-tool-names.test.ts`
 * fails on a bare tool name. Each namespace is one kind of sentence, so a change to one kind opens one file:
 *   - `deny`           — denial reasons and the guidance attached to them
 *   - `tools`          — tool descriptions (the Does / Use when / Limits text)
 *   - `fields`         — input schema field descriptions, `{tool: {field: text}}`; a schema two tools share
 *                        is keyed by the contract (`skill_write` for skill_create and skill_update)
 *   - `results`        — notices and instructions inside tool results
 *   - `project-health` — `LintFinding.detail` and write-guard details shown in `<project_health>`
 *   - `messages`       — short instructions sent as a whole turn or sub-model prompt
 *
 * One meaning, one sentence (run 20261113_t125-model-copy-merge, T-125): when the same instruction is given at
 * several moments — "do not work around a refusal", "skills only through the skill tools", how the owner approves
 * a skill, tidying the daily logs, reporting a failure as it is, not retrying a block — its sentence lives once in
 * `shared.json`, and each place that says it writes `{{shared:<key>}}`. Fragments are expanded here, once, when the
 * catalog loads (and by `platform/prompts/loader.ts` for the prompt files), so consumers read finished text and
 * never see the placeholder. A fragment may carry `{{name}}` or `{{tool:x}}`; those stay for the consumer to fill.
 * An unknown fragment key throws at load: a typo must not reach the model as `{{shared:x}}`.
 *
 * Why a sentence says what it says (and which rule picks it) stays as a comment where it is used:
 * JSON holds no comments, and the reason belongs with the decision.
 */
import deny from "./deny.json" with { type: "json" };
import fields from "./fields.json" with { type: "json" };
import messages from "./messages.json" with { type: "json" };
import projectHealth from "./project-health.json" with { type: "json" };
import results from "./results.json" with { type: "json" };
import shared from "./shared.json" with { type: "json" };
import tools from "./tools.json" with { type: "json" };

const SHARED_RE = /\{\{shared:([A-Za-z0-9_]+)\}\}/g;
const FRAGMENTS: Readonly<Record<string, string>> = shared;

/** Replaces every `{{shared:<key>}}` in `text` with its fragment from `shared.json`. Throws on an unknown key. */
export function expandSharedCopy(text: string): string {
  return text.replace(SHARED_RE, (_whole, key: string) => {
    const fragment = FRAGMENTS[key];
    if (fragment === undefined) throw new Error(`unknown model-copy fragment: {{shared:${key}}}`);
    return fragment;
  });
}

function expandLeaves(value: unknown): unknown {
  if (typeof value === "string") return expandSharedCopy(value);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, expandLeaves(child)]));
  }
  return value;
}

/** Same shape as the JSON file, every string leaf expanded. The cast restates the JSON import's own type. */
function expanded<T>(namespace: T): T {
  return expandLeaves(namespace) as T;
}

export const MODEL_COPY = {
  deny: expanded(deny),
  tools: expanded(tools),
  fields: expanded(fields),
  results: expanded(results),
  projectHealth: expanded(projectHealth),
  messages: expanded(messages),
} as const;
