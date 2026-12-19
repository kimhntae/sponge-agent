// T-1982 — Gemini SDK 는 원인 오류를 버린다. 남는 것은 클래스와 고정된 문구뿐이라 그 둘이 모두 정확히 맞을 때만 연결 실패로 본다.
import {
  GoogleGenerativeAIAbortError,
  GoogleGenerativeAIError,
  GoogleGenerativeAIFetchError,
} from "@google/generative-ai";
import { describe, expect, it } from "vitest";
import { asConnectionFailure } from "../../../../src/adapters/providers/gemini/connection-failure.js";
import { ProviderConnectionError } from "../../../../src/contracts/providers/connection-failure.js";

const URL_TEXT = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse";
const FAILED = `Error fetching from ${URL_TEXT}: fetch failed`;

describe("asConnectionFailure (T-1982)", () => {
  it("G1 fetch 자체의 실패는 원문 그대로의 ProviderConnectionError 가 된다", () => {
    const error = new GoogleGenerativeAIError(FAILED);
    const converted = asConnectionFailure(error);
    expect(converted).toBeInstanceOf(ProviderConnectionError);
    expect((converted as Error).message).toBe(error.message);
  });

  it.each<[string, unknown]>([
    ["G2 HTTP 오류", new GoogleGenerativeAIFetchError(FAILED, 500, "Internal Server Error")],
    ["G2 취소", new GoogleGenerativeAIAbortError(FAILED)],
    ["G3 잘못된 주소", new GoogleGenerativeAIError(`Error fetching from nonsense: Failed to parse URL from nonsense`)],
    ["G3 스트림 오류", new GoogleGenerativeAIError("Error reading from the stream")],
    ["G4 앞에 다른 글", new GoogleGenerativeAIError(`note: ${FAILED}`)],
    ["G4 뒤에 다른 글", new GoogleGenerativeAIError(`${FAILED} again`)],
    ["G4 뒤에 줄바꿈", new GoogleGenerativeAIError(`${FAILED}\n`)],
    ["G4 줄바꿈 뒤에 같은 글", new GoogleGenerativeAIError(`x\n[GoogleGenerativeAI Error]: ${FAILED}`)],
    ["G4 주소에만 같은 글", new GoogleGenerativeAIError("Error fetching from http://h/: fetch failed/x: other reason")],
    ["G5 일반 Error", new Error(`[GoogleGenerativeAI Error]: ${FAILED}`)],
    ["G5 status 가 있다", Object.assign(new GoogleGenerativeAIError(FAILED), { status: 503 })],
    ["G6 undefined", undefined],
    ["G6 문자열", FAILED],
    ["G6 객체", { message: FAILED }],
  ])("%s 는 그대로다", (_label, error) => {
    expect(asConnectionFailure(error)).toBe(error);
  });
});
