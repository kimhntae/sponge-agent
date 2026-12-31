/**
 * providers/_common/picture-refusal.ts
 *
 * Models that refused a request because it carried pictures (T-1870), and how such a refusal is told apart.
 *
 * Two questions, answered by two different things (decided by the user on 2026-12-24, T-2254; it replaces the rule of
 * 2026-12-04 that the error's text is never read):
 *
 * **Is it worth sending again without the pictures?** The HTTP status says so: 400 for a tool's pictures, 400 or 404
 * for the user's own (T-2230). The run loop sends the same step again with the pictures replaced by text, and only when
 * that passes were the pictures the cause; refused again, the first error is thrown as it was. One status needs the
 * wording too: a 500 counts only when its text is one of `NO_PICTURES_WORDINGS` — a text-only Ollama model is refused
 * that way, while any other 500 is a fault of the server's own.
 *
 * **Is the model remembered?** The wording says so. A request can also be refused for one bad picture or for too many
 * of them, with the same status, and sending it again without pictures passes just the same. Remembering that would keep
 * every later picture from a model that can see, until the Gateway restarts. So only an error that says the *model*
 * takes no pictures is remembered; for any other wording just this run goes on with text. A wording missing from the
 * list, or changed by its server, therefore costs one more call in each run with pictures and never blinds a model —
 * which is why a hand-kept list is acceptable here and a hand-kept list of models is not.
 *
 * A model that took the user's pictures and then refuses a tool's in the same run is not remembered whatever the
 * wording: it can take pictures, and the memory would keep the user's next ones from it.
 *
 * **What a refusal that is not remembered leaves in the log** (decided by the user on 2026-12-24, T-2257): the error's
 * status, type and code, and the start of its message (`refusalForLog`). The call that follows passes, so without them
 * a wording missing from the list could never be learned from real use.
 *
 * **Who holds the memory.** The Gateway assembly makes one `PictureRefusalMemory` and hands it to every API executor
 * (no module state — architecture rule 7). It lives as long as the Gateway: a model whose server later learns to take
 * pictures gets them again after a restart.
 */
import { errorMessage } from "../../../contracts/errors.js";
import { isRecord } from "../../../contracts/parse.js";
import { maskCredentials } from "../../../core/security/credential-patterns.js";

/**
 * What servers say when the model takes no pictures, in lower case, matched as part of the error's message. No provider
 * documents its wording: these come from server source code and from errors quoted in other projects' issues, collected
 * in the project's research on picture capability. Only Gemini's was also seen in a live call. One list for every
 * provider, because a gateway may pass on the wording of the server behind it.
 *
 * Keep each entry about the model. A wording about one picture (its size, its format) or about their number must not
 * match. Groq's `content must be a string` is left out on purpose: it does not mention pictures.
 */
const NO_PICTURES_WORDINGS: readonly string[] = [
  // OpenRouter, 404 — eclipse-theia/theia issue 18541
  "no endpoints found that support image input",
  // OpenAI Chat Completions, 400 — zou-group/textgrad issue 210
  "image_url is only supported by certain models",
  // Gemini, 400 — ShishirPatil/gorilla PR 1141, googleapis/python-genai issue 2926; answered by its API on 2026-12-24
  "image input modality is not enabled",
  // DeepSeek, 400 — Wei-Shaw/sub2api issue 5519, Zoo-Code-Org/Zoo-Code PR 2977
  "unknown variant `image_url`, expected `text`",
  // Fireworks, 400 — NVIDIA-NeMo/Switchyard issue 598
  "model does not support image inputs",
  // vLLM, 400 — vllm/multimodal/registry.py
  "is not a multimodal model",
  // Ollama, 500 — read in its source
  "model does not support multimodal requests",
  // llama-server, which Ollama runs and whose status it passes on, 500 — read in its source
  "image input is not supported",
  // LM Studio, status unknown — lmstudio-ai/lmstudio-bug-tracker issue 362
  "model does not support images",
];

/**
 * Whether the error says that the model takes no pictures. The message is enough for all three SDKs: OpenAI's and
 * Anthropic's put the response body's text in it, Gemini's is the body itself.
 */
export function saysModelTakesNoPictures(error: unknown): boolean {
  const text = errorMessage(error).toLowerCase();
  return NO_PICTURES_WORDINGS.some((wording) => text.includes(wording));
}

/** Whether a thrown SDK or fetch error may be a model's refusal of the pictures a tool showed. */
export function isToolPictureRefusal(error: unknown): boolean {
  return hasStatus(error, 400) || (hasStatus(error, 500) && saysModelTakesNoPictures(error));
}

/**
 * Whether a thrown error may be a model's refusal of the user's own pictures, which ride on the turn's first request
 * (T-2230): the same, or HTTP 404 — OpenRouter is reported to answer 404 when no host of the model takes pictures. A
 * missing model answers 404 too; sent again without pictures it fails the same way, so nothing is remembered.
 */
export function isTurnPictureRefusal(error: unknown): boolean {
  return isToolPictureRefusal(error) || hasStatus(error, 404);
}

/** Keeps picture data or a long user text that the server quotes from going to the log whole. */
const LOGGED_TEXT_MAX = 200;

/**
 * The log fields that say what a refusal looked like. `type` and `code` are there only when the SDK's error has them:
 * Gemini's has neither, but its message is the response body, which names them.
 *
 * The logger masks nothing by itself, so key shapes are masked here, before the cut: cutting first could leave the start
 * of a key too short to be recognized. An error without a message gives an empty text instead of throwing: the run has
 * its answer by then.
 */
export function refusalForLog(error: unknown): {
  status?: string | number;
  type?: string | number;
  code?: string | number;
  error: string;
} {
  if (!isRecord(error)) return { error: loggedText(String(error)) };
  const status = loggedField(error["status"]);
  const type = loggedField(error["type"]);
  const code = loggedField(error["code"]);
  const message = error["message"];
  return {
    ...(status !== undefined ? { status } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(code !== undefined ? { code } : {}),
    error: typeof message === "string" ? loggedText(message) : "",
  };
}

/** Anything but a text or a number is left out: an object could carry what the length limit is there to keep out. */
function loggedField(value: unknown): string | number | undefined {
  if (typeof value === "number") return value;
  return typeof value === "string" ? loggedText(value) : undefined;
}

function loggedText(text: string): string {
  return maskCredentials(text).masked.slice(0, LOGGED_TEXT_MAX);
}

/** Whether a thrown SDK error carries this HTTP status. */
export function hasStatus(error: unknown, status: number): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { status?: unknown }).status === status;
}

/** Provider and model pairs that refused pictures in this Gateway's lifetime. */
export class PictureRefusalMemory {
  private readonly refused = new Set<string>();

  /** Whether this provider's model refused a request with pictures earlier. */
  refuses(provider: string, model: string): boolean {
    return this.refused.has(keyOf(provider, model));
  }

  /** Remembers that this provider's model cannot take pictures. */
  remember(provider: string, model: string): void {
    this.refused.add(keyOf(provider, model));
  }
}

/** A key two different pairs cannot share: the provider id never contains a newline. */
function keyOf(provider: string, model: string): string {
  return `${provider}\n${model}`;
}
