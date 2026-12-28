// T-1982·T-2109 — Node `fetch` 의 "fetch failed" 만 연결 실패다. 원인 코드는 문장에 붙어 로그에 남는다.
import { ApiError } from "@google/genai";
import { describe, expect, it } from "vitest";
import { asConnectionFailure } from "../../../../src/adapters/providers/gemini/connection-failure.js";
import { ProviderConnectionError } from "../../../../src/contracts/providers/connection-failure.js";

const failed = (cause?: unknown) => new TypeError("fetch failed", { cause });

describe("asConnectionFailure (T-1982)", () => {
  it.each<[string, unknown, string]>([
    ["원인 코드가 있다", failed(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "fetch failed (ECONNREFUSED)"],
    ["코드 없는 원인", failed(new Error("bad port")), "fetch failed"],
    ["원인이 없다", failed(), "fetch failed"],
  ])("E1 %s → ProviderConnectionError", (_label, error, message) => {
    const converted = asConnectionFailure(error);
    expect(converted).toBeInstanceOf(ProviderConnectionError);
    expect((converted as Error).message).toBe(message);
  });

  it.each<[string, unknown]>([
    ["받는 중 끊김", new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } })],
    ["잘못된 주소", new TypeError("Invalid URL")],
    ["HTTP 오류", new ApiError({ message: "fetch failed", status: 503 })],
    ["status 가 있다", Object.assign(failed(), { status: 503 })],
    ["취소", new DOMException("fetch failed", "AbortError")],
    ["일반 Error", new Error("fetch failed")],
    ["앞에 다른 글", new TypeError("note: fetch failed")],
    ["뒤에 줄바꿈", new TypeError("fetch failed\n")],
    ["undefined", undefined],
    ["문자열", "fetch failed"],
    ["객체", { message: "fetch failed" }],
  ])("E10 %s 는 그대로다", (_label, error) => {
    expect(asConnectionFailure(error)).toBe(error);
  });
});
