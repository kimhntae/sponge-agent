/**
 * adapters/providers/_common/turn-pictures.ts
 *
 * What a turn looks like when its model does not get the user's pictures (T-2229): the pictures are gone and the turn
 * ends with a note that says so. Three places decide that, each knowing something the others do not, and all take the
 * shape from here: the router (the provider takes no pictures at all), an executor before it builds the conversation
 * (the model refused pictures earlier — only the executor knows which model a request without one uses), and the tool
 * loop (the model refuses them now, `run-loop.ts`).
 */
import type { AttemptInput } from "../../../contracts/execution.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { composeTurn, unseenPicturesNote } from "../../../core/sessions/turn-input.js";
import type { PictureRefusalMemory } from "./picture-refusal.js";

/** Whether the attempt carries pictures of the user's. */
export function hasTurnPictures(input: Pick<AttemptInput, "pictures">): boolean {
  return input.pictures !== undefined && input.pictures.length > 0;
}

/** The turn's text for a model that does not get its pictures. The text itself when there are none. */
export function turnWithoutPictures(input: Pick<AttemptInput, "turn" | "pictures">): string {
  const count = input.pictures?.length ?? 0;
  return count === 0 ? input.turn : composeTurn({ said: input.turn, unseenPictures: unseenPicturesNote(count) });
}

/**
 * The attempt without the user's pictures: the model is told in the turn, the runtime through `onPicturesUnseen`. An
 * attempt that carries none passes unchanged.
 */
export function withoutTurnPictures(input: AttemptInput): AttemptInput {
  if (!hasTurnPictures(input)) return input;
  const { pictures: _pictures, ...rest } = input;
  input.onPicturesUnseen?.("model-takes-none");
  return { ...rest, turn: turnWithoutPictures(input) };
}

/**
 * The attempt as this model can take it: without the user's pictures when it refused pictures earlier. Executors ask
 * before they build the conversation, so the request and its debug record agree.
 */
export function forModelSight(
  input: AttemptInput,
  target: {
    provider: string;
    model: string;
    refusals?: PictureRefusalMemory | undefined;
    logger?: StructuredLogger | undefined;
  },
): AttemptInput {
  const { provider, model, refusals, logger } = target;
  if (!hasTurnPictures(input) || !refusals?.refuses(provider, model)) return input;
  logger?.debug("provider.pictures_as_text", { provider, model, sessionKey: input.sessionKey });
  return withoutTurnPictures(input);
}
