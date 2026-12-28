import { describe, it, expect } from "vitest";
import { isToolPictureRefusal, isTurnPictureRefusal, PictureRefusalMemory, refusalForLog, saysModelTakesNoPictures } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { maskCredentials } from "../../../../src/core/security/credential-patterns.js";
import { httpError, NO_PICTURES_MESSAGES, TOO_MANY_PICTURES } from "../../../helpers/picture-refusal-errors.js";

// T-1870 — 다시 보낼지는 숫자 status 가 정한다. T-2254 — 모델을 기억할지는 본문의 문구가 정하고, 문구가 있는 500 은 다시 보낸다.
// 기억은 provider·모델 쌍 단위.

describe("saysModelTakesNoPictures (T-2254)", () => {
  it.each(Object.entries(NO_PICTURES_MESSAGES))("P1 %s 의 거부 문구를 알아본다 — 대소문자 무관", (_server, message) => {
    expect(saysModelTakesNoPictures(httpError(400, message))).toBe(true);
    expect(saysModelTakesNoPictures(new Error(message.toUpperCase()))).toBe(true);
  });

  it.each([
    TOO_MANY_PICTURES,
    "Unable to process input image",
    "unsupported image format",
    "This model does not support image format image/heic",
    "image exceeds 5 MB maximum",
    "messages[2].content must be a string",
    "no such model",
    "API key not valid",
  ])("P2 모델에 대한 말이 아니면 거짓 — %s", (message) => {
    expect(saysModelTakesNoPictures(httpError(400, message))).toBe(false);
  });

  it("P2 글이 없는 값은 거짓", () => {
    for (const value of [null, undefined, "400", {}, { status: 400 }]) expect(saysModelTakesNoPictures(value)).toBe(false);
  });
});

describe.each([
  ["isToolPictureRefusal", isToolPictureRefusal, [400]],
  ["isTurnPictureRefusal", isTurnPictureRefusal, [400, 404]],
] as const)("%s 와 문구 (T-2254)", (_name, mayBeRefusal, always) => {
  const wording = NO_PICTURES_MESSAGES.ollama;

  it("P3·P4 정해진 번호는 문구와 무관하게, 500 은 문구가 있을 때만 참", () => {
    for (const status of always) {
      expect(mayBeRefusal(httpError(status, wording))).toBe(true);
      expect(mayBeRefusal(httpError(status, TOO_MANY_PICTURES))).toBe(true);
    }
    expect(mayBeRefusal(httpError(500, wording))).toBe(true);
    expect(mayBeRefusal(httpError(500, "internal error"))).toBe(false);
  });

  it("P3·P4 다른 번호는 문구가 있어도 거짓", () => {
    const others = [401, 403, 404, 413, 422, 429, 502, 503].filter((status) => !(always as readonly number[]).includes(status));
    for (const status of others) expect(mayBeRefusal(httpError(status, wording))).toBe(false);
    expect(mayBeRefusal(Object.assign(new Error(wording), { status: "500" }))).toBe(false);
    expect(mayBeRefusal(new Error(wording))).toBe(false);
  });
});

describe("isToolPictureRefusal", () => {
  it("R1 숫자 status 400 만 참", () => {
    expect(isToolPictureRefusal({ status: 400 })).toBe(true);
    expect(isToolPictureRefusal(Object.assign(new Error("Invalid content type. image_url is only supported by certain models."), { status: 400 }))).toBe(true);
  });

  it("R2 그 밖은 모두 거짓 — 다른 status·문자열 status·status 없는 오류·null·문자열", () => {
    for (const status of [401, 413, 422, 429, 500]) expect(isToolPictureRefusal({ status })).toBe(false);
    expect(isToolPictureRefusal({ status: "400" })).toBe(false);
    expect(isToolPictureRefusal(new Error("image input is not supported"))).toBe(false);
    expect(isToolPictureRefusal(null)).toBe(false);
    expect(isToolPictureRefusal(undefined)).toBe(false);
    expect(isToolPictureRefusal("400")).toBe(false);
  });
});

// T-2230 — 사용자 사진의 거부는 404 로도 온다(OpenRouter). 도구 그림의 판정은 400 그대로다.
describe("isTurnPictureRefusal", () => {
  it("C1 숫자 status 400·404 만 참", () => {
    for (const status of [400, 404]) expect(isTurnPictureRefusal({ status })).toBe(true);
    for (const status of [401, 403, 413, 422, 429, 500, "400", "404", undefined]) expect(isTurnPictureRefusal({ status })).toBe(false);
    for (const error of [null, undefined, "404", new Error("404 no image input")]) expect(isTurnPictureRefusal(error)).toBe(false);
    expect(isToolPictureRefusal({ status: 404 })).toBe(false);
  });
});

describe("PictureRefusalMemory", () => {
  it("R3 기억한 provider·모델 쌍만 거절로 읽는다", () => {
    const memory = new PictureRefusalMemory();
    expect(memory.refuses("ollama", "llama3")).toBe(false);
    memory.remember("ollama", "llama3");
    expect(memory.refuses("ollama", "llama3")).toBe(true);
    expect(memory.refuses("openai", "llama3")).toBe(false);
    expect(memory.refuses("ollama", "llama3.1")).toBe(false);
  });

  it("R4 두 기억은 서로 갈린다 — 조립마다 하나", () => {
    const a = new PictureRefusalMemory();
    const b = new PictureRefusalMemory();
    a.remember("ollama", "llama3");
    expect(b.refuses("ollama", "llama3")).toBe(false);
  });
});

// T-2257 — 기억하지 않은 거부가 로그에 남기는 칸. 케이스 ID 는 run 20261224_t2257-refused-picture-log 의 design §5.
describe("refusalForLog (T-2257)", () => {
  const BODY = "Ab3".repeat(14).slice(0, 40);
  const KEY = "sk" + "-" + BODY;
  const errorWith = (message: string, fields: object = {}) => Object.assign(new Error(message), { status: 400, ...fields });
  const varied = (length: number) => Array.from({ length }, (_, i) => String.fromCharCode(0xac00 + i)).join("");

  it("F1 업체의 칸과 메시지를 그대로 싣는다", () => {
    expect(refusalForLog(errorWith("m", { type: "invalid_request_error", code: "x" }))).toStrictEqual({
      status: 400, type: "invalid_request_error", code: "x", error: "m",
    });
  });

  it("F2 숫자 code 는 싣고 없는 칸은 만들지 않는다", () => {
    expect(refusalForLog(errorWith("m", { code: 400, type: null }))).toStrictEqual({ status: 400, code: 400, error: "m" });
  });

  it("K1 메시지의 키 모양을 가린다", () => {
    const message = `bad request with ${KEY} inside`;
    const { error } = refusalForLog(errorWith(message));
    expect(error).toBe(maskCredentials(message).masked);
    expect(error).not.toContain(BODY);
  });

  it("K2 200자 경계에 걸린 키도 조각이 남지 않는다", () => {
    const message = `${varied(190)}${KEY} tail`;
    const { error } = refusalForLog(errorWith(message));
    expect(error).not.toContain("sk" + "-");
    expect(error).toBe(maskCredentials(message).masked.slice(0, 200));
  });

  it("K3 type·code 의 키 모양도 가린다", () => {
    const logged = refusalForLog(errorWith("m", { type: KEY, code: KEY }));
    expect(logged).toMatchObject({ type: "[REDACTED:openai_api_key]", code: "[REDACTED:openai_api_key]" });
    expect(JSON.stringify(logged)).not.toContain(BODY);
  });

  it("C1 메시지는 앞 200자까지", () => {
    for (const length of [200, 201, 5000]) {
      const message = varied(length);
      expect(refusalForLog(errorWith(message)).error).toBe(message.slice(0, 200));
    }
  });

  it("C2 type·code 도 200자까지", () => {
    const logged = refusalForLog(errorWith("m", { type: varied(500), code: varied(500) }));
    expect([logged.type, logged.code].map((value) => String(value).length)).toEqual([200, 200]);
  });

  it("C3 문자열·숫자가 아닌 칸은 싣지 않는다", () => {
    const logged = refusalForLog({ status: { mark: "MARK" }, type: ["MARK"], code: true, message: { mark: "MARK" } });
    expect(Object.keys(logged)).toEqual(["error"]);
    expect(JSON.stringify(logged)).not.toContain("MARK");
  });

  it("E1 모양이 이상한 오류에도 던지지 않는다", () => {
    const odd = [null, undefined, "글", 42, {}, { status: 400 }, Object.assign(Object.create(null) as object, { status: 400 })];
    for (const value of odd) {
      const { error } = refusalForLog(value);
      expect(typeof error).toBe("string");
      expect(error.length).toBeLessThanOrEqual(200);
    }
  });
});
