/**
 * app/skills/skill-new-turn.ts
 *
 * The user turn `/skills new <name> [purpose]` puts into the conversation: an instruction to draft that skill. It is
 * read by the model, not shown as UI copy, so it does not follow the display language.
 *
 * The purpose is the user's own text, so it stays out of the instruction: it goes last, after a line saying whose
 * words follow, and is added once every placeholder is filled — a `{{...}}` the user typed is left as typed.
 *
 * The sentence names the `skill_create` tool, and the name a model calls it by depends on the provider (the MCP
 * bridge's model knows only `mcp__sponge__skill_create`). The CLI does not know the provider, so it asks the Gateway
 * for the turn (`skill.new`) and the sentence is built here, filled with the provider's naming. Why it names the
 * tool at all: an instruction to write the file with bash leaves the model using bash even after the tool exists,
 * which skips the draft gate (and a direct write to the active path fails under InjectionWritePolicy).
 *
 * The provider is that of the run's first candidate. The CLI sends `/skills new` with no model, so that is the
 * default model. A failover inside the run keeps the first provider's names in this turn — an accepted limit:
 * the turn is stored as said, and refilling a user turn per attempt would rewrite what the conversation holds.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { errorMessage } from "../../contracts/errors.js";
import { toolNamingFor } from "../../core/mcp/tool-name.js";
import { normalizeModelRef } from "../../core/models/model-ref.js";
import { bareToolName, renderToolNames } from "../../core/tools/tool-name-placeholder.js";
import { fillTemplate } from "../../core/text/template.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/** Builds the `/skills new` turn for a skill name, with what the user wrote about the skill if anything. */
export type SkillNewTurn = (name: string, purpose?: string) => Promise<string>;

/** The sentence for one naming — pure, for callers that already know the provider. */
export function skillNewInstruction(name: string, naming = bareToolName): string {
  return renderToolNames(fillTemplate(MODEL_COPY.messages.skillNew.instruction, { name }), naming);
}

/** The whole turn when the user wrote a purpose: the filled instruction, then the user's text unchanged. */
export function skillNewMessage(instruction: string, purpose: string): string {
  return `${instruction}\n\n${MODEL_COPY.messages.skillNew.purpose}\n${purpose}`;
}

export function createSkillNewTurn(deps: {
  /** The default model's profile id (`provider/model`), or `undefined` when none is set. */
  resolveDefaultModelId: () => Promise<string | undefined>;
  logger: StructuredLogger;
}): SkillNewTurn {
  return async (name, purpose) => {
    let modelId: string | undefined;
    try {
      modelId = await deps.resolveDefaultModelId();
    } catch (error) {
      // The run resolves the same default and logs its own failure; the turn goes out with the internal names.
      deps.logger.warn("skill.new.default_model_resolve_failed", { reason: errorMessage(error) });
    }
    const naming = modelId !== undefined ? toolNamingFor(normalizeModelRef(modelId).provider) : bareToolName;
    const instruction = skillNewInstruction(name, naming);
    return purpose === undefined ? instruction : skillNewMessage(instruction, purpose);
  };
}
