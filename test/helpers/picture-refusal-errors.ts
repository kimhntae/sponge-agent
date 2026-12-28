/**
 * 서버가 사진 요청을 거부하며 주는 글(T-2254). 문구마다의 출처는 `picture-refusal.ts` 의 목록에 있다.
 * 이슈와 소스에서 옮긴 것이다. 실제 호출로 본 것은 `GEMINI_REFUSAL_BODY` 하나다.
 */

/** "이 모델은 사진을 못 받는다" — 서버가 주는 문장 그대로(모델 이름 포함). */
export const NO_PICTURES_MESSAGES = {
  openrouter: "No endpoints found that support image input",
  openai: "Invalid content type. image_url is only supported by certain models.",
  gemini: "Image input modality is not enabled for models/gemini-x",
  deepseek: "Failed to deserialize the JSON body into the target type: messages[1]: unknown variant `image_url`, expected `text` at line 1 column 90",
  fireworks: "This model does not support image inputs",
  vllm: "text-only-8b is not a multimodal model",
  ollama: "Multimodal data provided, but model does not support multimodal requests.",
  llamaServer: "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj",
  lmstudio: "Model does not support images. Please use a model that does.",
} as const;

/**
 * 2026-12-24 에 Gemini 가 실제로 준 거부의 본문.
 * Gemini SDK 는 문장만이 아니라 이 본문 JSON 전체를 `message` 로 싣는다.
 */
export const GEMINI_REFUSAL_BODY = JSON.stringify({
  error: { code: 400, message: "Image input modality is not enabled for this model", status: "INVALID_ARGUMENT" },
});

/** 모델이 아니라 이번 사진들의 문제 — 아는 문구가 아니다. */
export const TOO_MANY_PICTURES = "At most 4 image(s) may be provided in one prompt.";

/** SDK 오류 모양: 숫자 `status` 와 본문의 문장이 든 `message`. */
export const httpError = (status: number, message: string) => Object.assign(new Error(`${String(status)} ${message}`), { status });
