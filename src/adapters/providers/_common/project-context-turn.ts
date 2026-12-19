/**
 * adapters/providers/_common/project-context-turn.ts
 *
 * Where the API providers (anthropic, openai, gemini) put the variable part of the system context: at the head of
 * this turn's user message, not in the system prompt. Their prompt caches are prefix caches (tools → system →
 * messages), so a variable that changes between turns (another channel's daily-log entry, a todo.md write) inside
 * the system prompt made every earlier message miss the cache — the whole history was written again each turn
 * (T-1366, measured). Placed on this turn only, the system prompt and the history stay byte-identical turn to turn.
 *
 * The history (`AttemptInput.history`) keeps the plain turns: the block is sent with this turn and never replayed,
 * so an old todo or log never piles up in later requests. claudecode builds its own block — its note speaks of the
 * flat `Human:` prompt and changes with its CLI-session path.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";

const PROJECT_CONTEXT_NOTE = MODEL_COPY.results.apiProviders.projectContextNote;

/** This turn's user text with the variable context block in front; the turn unchanged when there is no variable. */
export function turnWithProjectContext(turn: string, variable: string | undefined): string {
  const body = variable?.trim();
  if (!body) return turn;
  return `<project_context>\n${PROJECT_CONTEXT_NOTE}\n\n${body}\n</project_context>\n\n${turn}`;
}
