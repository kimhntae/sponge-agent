/**
 * adapters/providers/openai-responses/models.ts
 *
 * Live model listing for OpenAI's own endpoint. The call itself is the one every OpenAI-shaped server answers
 * (`openai/models.ts`); this file only says which of OpenAI's catalog can hold a conversation here.
 *
 * `/v1/models` lists everything OpenAI sells under one account and does not say what a model can do, so the name
 * decides. The names come from the model pages (https://developers.openai.com/api/docs/models/all, read 2026-12-19):
 *   - the speech, realtime, live, transcription, image and search-preview models, `o1-mini` and `o1-preview` are
 *     marked "Not supported" for the Responses API, and the `instruct` models only complete text;
 *   - `gpt-image-1` and the deep-research models are marked supported but take no function calls, and sponge's tools
 *     go with every request.
 * An unknown new name stays in the list: leaving out a usable model is worse than listing one that answers an error.
 */
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import type { ListModelsInput } from "../_common/list-models.js";
import { listOpenAIModels, type ListedModel } from "../openai/models.js";

/** A whole word of the name, so a date or size suffix (`-2024-12-17`, `-mini`) does not hide it. */
const NOT_A_CHAT_MODEL = /(?:^|-)(?:audio|realtime|live|tts|transcribe|image|search|instruct|deep-research)(?:-|$)/;
const NO_RESPONSES_API = /^o1-(?:mini|preview)(?:-|$)/;

export function isResponsesChatModel(model: ListedModel): boolean {
  return (
    model.owned_by === "openai" &&
    /^(?:gpt-|o\d)/.test(model.id) &&
    !NOT_A_CHAT_MODEL.test(model.id) &&
    !NO_RESPONSES_API.test(model.id)
  );
}

export function listOpenAIResponsesModels(input: ListModelsInput): Promise<ModelProfileEntry[]> {
  return listOpenAIModels(input, isResponsesChatModel);
}
