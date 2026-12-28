import { ProviderAuthError } from "../../../src/contracts/providers/auth-failure.js";
import { describe, it, expect } from "vitest";
import * as AnthropicSdk from "@anthropic-ai/sdk";
import * as OpenAISdk from "openai";
import { classifyError, isTimeoutError, type FailoverReason } from "../../../src/core/models/failover.js";
import { ContextOverflowError } from "../../../src/contracts/compaction/context-overflow.js";
import { ProviderConnectionError } from "../../../src/contracts/providers/connection-failure.js";
import { CredentialDetectedError } from "../../../src/contracts/security/monitor.js";
import { CredentialMonitor } from "../../../src/app/security/credential-monitor.js";

describe("isTimeoutError", () => {
  it("returns false for non-errors", () => {
    expect(isTimeoutError("string")).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
  });

  it("detects message containing 'timeout'", () => {
    expect(isTimeoutError(new Error("request timeout"))).toBe(true);
  });

  it("detects DOMException-style name=TimeoutError", () => {
    const err = Object.assign(new Error("aborted"), { name: "TimeoutError" });
    expect(isTimeoutError(err)).toBe(true);
  });

  it("detects abort reason with TimeoutError name", () => {
    const reason = Object.assign(new Error("timeout"), { name: "TimeoutError" });
    const err = Object.assign(new Error("signal aborted"), { reason });
    expect(isTimeoutError(err)).toBe(true);
  });

  it("returns false for plain AbortError without timeout", () => {
    const err = Object.assign(new Error("The user aborted a request."), { name: "AbortError" });
    expect(isTimeoutError(err)).toBe(false);
  });
});

describe("classifyError", () => {
  const cases: Array<[string, Error | { message: string; status?: number }, FailoverReason]> = [
    // --- existing regression cases (must keep passing) ---
    ["context_window_exceeded", new Error("context_window_exceeded"), "context_overflow"],
    ["prompt is too long", new Error("prompt is too long"), "context_overflow"],
    ["context_length_exceeded", new Error("context_length_exceeded"), "context_overflow"],
    ["billing", new Error("credit balance is insufficient"), "billing"],
    ["payment required", new Error("payment required"), "billing"],
    ["rate_limit message", new Error("rate limit exceeded"), "rate_limit"],
    ["429 status", Object.assign(new Error("Too Many Requests"), { status: 429 }), "rate_limit"],
    ["auth 401", Object.assign(new Error("Unauthorized"), { status: 401 }), "auth"],
    ["invalid api key", new Error("invalid api key provided"), "auth"],
    ["timeout", new Error("request timeout"), "timeout"],
    ["malformed json", new Error("malformed json in response"), "format"],
    ["unknown", new Error("something unexpected"), "unknown"],
    ["non-Error", "raw string" as unknown as Error, "unknown"],

    // --- Section A: HTTP status (classifyByStatus) ---
    ["HTTP 402", Object.assign(new Error("Payment Required"), { status: 402 }), "billing"],
    ["HTTP 403", Object.assign(new Error("Forbidden"), { status: 403 }), "auth"],
    ["HTTP 408", Object.assign(new Error("Request Timeout"), { status: 408 }), "timeout"],
    ["HTTP 400", Object.assign(new Error("Bad Request"), { status: 400 }), "format"],
    ["HTTP 500", Object.assign(new Error("Internal Server Error"), { status: 500 }), "unavailable"],
    ["HTTP 502", Object.assign(new Error("Bad Gateway"), { status: 502 }), "unavailable"],
    ["HTTP 503", Object.assign(new Error("Service Unavailable"), { status: 503 }), "unavailable"],
    ["HTTP 521 Cloudflare", Object.assign(new Error("Web server is down"), { status: 521 }), "unavailable"],

    // --- Section B: error.code (classifyByCode) ---
    ["ETIMEDOUT", Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }), "timeout"],
    ["ECONNRESET", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), "timeout"],
    ["ECONNABORTED", Object.assign(new Error("Request aborted"), { code: "ECONNABORTED" }), "timeout"],
    ["ESOCKETTIMEDOUT", Object.assign(new Error("Socket timeout"), { code: "ESOCKETTIMEDOUT" }), "timeout"],

    // --- Section C: JSON payload (classifyByPayload) ---
    ["overloaded_error payload", Object.assign(new Error("api error"), { error: { type: "overloaded_error" } }), "rate_limit"],
    ["rate_limit_error payload", Object.assign(new Error("api error"), { error: { type: "rate_limit_error" } }), "rate_limit"],
    ["authentication_error payload", Object.assign(new Error("api error"), { error: { type: "authentication_error" } }), "auth"],
    ["invalid_request_error payload", Object.assign(new Error("api error"), { error: { type: "invalid_request_error" } }), "format"],

    // --- Section D: extended message patterns ---
    ["insufficient credits", new Error("insufficient credits remaining"), "billing"],
    ["insufficient balance", new Error("Your account has insufficient balance"), "billing"],
    ["no api key found", new Error("no api key found in request"), "auth"],
    ["re-authenticate", new Error("Please re-authenticate to continue"), "auth"],
    ["HTML error page", new Error("<!DOCTYPE html><html><body>Error 520</body></html>"), "unavailable"],
    ["overloaded message", new Error("The API is currently overloaded"), "rate_limit"],

    // --- Section E: priority conflicts (structured signal must win) ---
    [
      "status wins over message: 429 + billing msg",
      Object.assign(new Error("billing plan quota exceeded too many requests"), { status: 429 }),
      "rate_limit",
    ],
    [
      "status wins over message: 402 + rate_limit msg",
      Object.assign(new Error("rate limit: payment required"), { status: 402 }),
      "billing",
    ],
    [
      "status wins over message: 500 + format msg",
      Object.assign(new Error("invalid json in response"), { status: 500 }),
      "unavailable",
    ],
    [
      "code wins over message: ECONNRESET + auth msg",
      Object.assign(new Error("unauthorized connection reset"), { code: "ECONNRESET" }),
      "timeout",
    ],

    // --- context_overflow stays highest priority even with a status code ---
    [
      "context_overflow wins over status 429",
      Object.assign(new Error("context_window_exceeded"), { status: 429 }),
      "context_overflow",
    ],
  ];

  it.each(cases)("%s → %s", (_label, error, expected) => {
    expect(classifyError(error)).toBe(expected);
  });
});

describe("classifyError — 문자열이 아닌 code·Error 가 아닌 값 (T-732 C6)", () => {
  it.each([
    ["숫자 code", Object.assign(new Error("x"), { code: 429 })],
    ["null code", Object.assign(new Error("x"), { code: null })],
  ])("%s 는 code 로 timeout 분류되지 않고 던지지 않는다", (_label, error) => {
    expect(() => classifyError(error)).not.toThrow();
    expect(classifyError(error)).not.toBe("timeout");
  });

  it.each([[null], ["ETIMEDOUT"], [{ code: "ETIMEDOUT" }]])("Error 가 아닌 값 %o 는 unknown", (value) => {
    expect(classifyError(value)).toBe("unknown");
  });
});

// T-1517 — classifyError uses the same overflow judgment as the compaction retry (type first, then the shared list).
describe("classifyError — 압축과 같은 초과 판정 (T-1517)", () => {
  const GEMINI_MESSAGE =
    "[400 Bad Request] The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).";

  it.each<[string, unknown]>([
    ["C6 status 400 인 ContextOverflowError(Gemini 문구)", Object.assign(new ContextOverflowError(GEMINI_MESSAGE), { status: 400 })],
    ["C8 공통 목록 문구 'context window'", new Error("context window is full")],
    ["C8 공통 목록 문구 'too many tokens'", new Error("too many tokens in prompt")],
    ["C9b status 429 + 'too many tokens'", Object.assign(new Error("too many tokens in request"), { status: 429 })],
    ["C9c status 429 인 ContextOverflowError", Object.assign(new ContextOverflowError(GEMINI_MESSAGE), { status: 429 })],
  ])("%s → context_overflow", (_label, error) => {
    expect(classifyError(error)).toBe("context_overflow");
  });
});

// T-1973 — a connection that was never made. The SDK errors are the SDKs' own classes: the class name is the signal.
describe("classifyError — 연결 실패 network (T-1973)", () => {
  const coded = (code: unknown, message = "x") => Object.assign(new Error(message), { code });
  const withCause = <E extends Error>(error: E, cause: unknown): E => Object.assign(error, { cause });
  const sdks = [
    ["anthropic", AnthropicSdk],
    ["openai", OpenAISdk],
  ] as const;

  it.each(sdks)("F1 %s SDK 의 APIConnectionError(원인 없음)는 network", (_label, sdk) => {
    const error = new sdk.APIConnectionError({ message: undefined });
    expect(error.message).toBe("Connection error.");
    expect(classifyError(error)).toBe("network");
  });

  it.each(sdks)("F2 %s SDK 의 APIConnectionError 는 원인이 ECONNRESET 이어도 network", (_label, sdk) => {
    const cause = withCause(new TypeError("fetch failed"), coded("ECONNRESET"));
    expect(classifyError(new sdk.APIConnectionError({ message: undefined, cause }))).toBe("network");
  });

  it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN"])(
    "F3 바로 붙은 code %s 는 network",
    (code) => {
      expect(classifyError(coded(code))).toBe("network");
    },
  );

  it("F4 두 단계 아래 원인의 code 도 읽는다", () => {
    const middle = withCause(new Error("connect"), coded("ENOTFOUND"));
    expect(classifyError(withCause(new TypeError("fetch failed"), middle))).toBe("network");
  });

  it("F5 payload·문구보다 앞선다", () => {
    const error = Object.assign(coded("ENOTFOUND", "invalid api key"), { error: { type: "rate_limit_error" } });
    expect(classifyError(error)).toBe("network");
  });

  it.each(sdks)("F6·F7 %s SDK 의 연결 시간 초과는 원인과 상관없이 timeout (T-1982)", (_label, sdk) => {
    expect(classifyError(new sdk.APIConnectionTimeoutError())).toBe("timeout");
    expect(classifyError(withCause(new sdk.APIConnectionTimeoutError(), coded("ENOTFOUND")))).toBe("timeout");
  });

  it.each(sdks)("F9 %s SDK 의 사용자 취소는 원인과 상관없이 unknown", (_label, sdk) => {
    expect(classifyError(new sdk.APIUserAbortError())).toBe("unknown");
    expect(classifyError(withCause(new sdk.APIUserAbortError(), coded("ECONNREFUSED")))).toBe("unknown");
  });

  it.each([
    [401, "auth"],
    [429, "rate_limit"],
    [500, "unavailable"],
    [418, "unknown"],
  ] as const)("F10·F11 HTTP %i 응답을 받았으면 원인에 연결 code 가 있어도 %s", (status, expected) => {
    expect(classifyError(withCause(Object.assign(new Error("x"), { status }), coded("ENOTFOUND")))).toBe(expected);
  });

  it("F12 컨텍스트 초과가 먼저이고, 문구만으로는 network 가 되지 않는다", () => {
    expect(classifyError(coded("ENOTFOUND", "prompt is too long"))).toBe("context_overflow");
    expect(classifyError(new Error("connection error in billing plan"))).toBe("billing");
  });

  it("F13 cause 가 순환해도 끝난다", () => {
    let reads = 0;
    const looping = (next: () => unknown) =>
      Object.defineProperty(new Error("x"), "cause", {
        get() {
          if (++reads > 100) throw new Error("cause read without end");
          return next();
        },
      });
    const self: Error = looping(() => self);
    const a: Error = looping(() => b);
    const b: Error = looping(() => a);
    expect(classifyError(self)).toBe("unknown");
    expect(classifyError(a)).toBe("unknown");
  });

  it.each([["문자열", "ENOTFOUND"], ["null", null], ["숫자 code", { code: 7 }]])(
    "F14 원인이 %s 이면 unknown",
    (_label, cause) => {
      expect(classifyError(withCause(new Error("x"), cause))).toBe("unknown");
    },
  );
});

// T-1982 — a provider that knows its server was not reached says so with a type, not with words.
describe("classifyError — provider 가 알린 연결 실패 (T-1982)", () => {
  const REFUSED = "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)";

  it("F15 ProviderConnectionError 는 network", () => {
    expect(classifyError(new ProviderConnectionError(REFUSED))).toBe("network");
  });

  it.each(["401 invalid api key", "429 rate limit", "402 credit balance", "503 overloaded", "request timeout", "ECONNRESET"])(
    "F16 메시지에 다른 종류의 낱말(%s)이 있어도 network",
    (message) => {
      expect(classifyError(new ProviderConnectionError(message))).toBe("network");
    },
  );

  it("F17 같은 글의 일반 Error 는 network 가 아니다", () => {
    expect(classifyError(new Error(REFUSED))).toBe("unknown");
  });

  it("F18 컨텍스트 초과가 먼저다", () => {
    expect(classifyError(new ContextOverflowError(REFUSED))).toBe("context_overflow");
    expect(classifyError(new ProviderConnectionError("prompt is too long"))).toBe("context_overflow");
  });
});

describe("isTimeoutError — SDK 의 시간 초과 (T-1982)", () => {
  it.each([
    ["anthropic", AnthropicSdk],
    ["openai", OpenAISdk],
  ] as const)("T1 %s SDK 는 클래스로 가른다", (_label, sdk) => {
    expect(isTimeoutError(new sdk.APIConnectionTimeoutError())).toBe(true);
    expect(isTimeoutError(new sdk.APIConnectionError({ message: undefined }))).toBe(false);
    expect(isTimeoutError(new sdk.APIUserAbortError())).toBe(false);
  });

  it("T1 글만 같은 일반 Error 는 시간 초과가 아니다", () => {
    expect(isTimeoutError(new Error("Request timed out."))).toBe(false);
  });
});

describe("classifyError — 없는 모델 (T-2042)", () => {
  it("HTTP 404 는 not_found", () => {
    expect(classifyError(Object.assign(new Error("404 not_found_error: model: claude-haiku-9"), { status: 404 }))).toBe("not_found");
  });
});

describe("classifyError — provider 가 알아본 인증 실패 (T-2119)", () => {
  it.each(["claude 실행 실패: Not logged in", "429 rate limit", "request timeout", "402 credit balance"])(
    "F1 ProviderAuthError 는 글이 무엇이든 auth 다: %s",
    (message) => {
      expect(classifyError(new ProviderAuthError(message))).toBe("auth");
    },
  );
});

describe("classifyError — 답에서 잡힌 키 모양 (T-2267)", () => {
  it("K1 실제 모니터가 던진 오류를 알아본다", () => {
    let thrown: unknown;
    try {
      new CredentialMonitor().scan(`${"sk" + "-ant-"}${"aB3x9Z".repeat(5)}`);
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CredentialDetectedError);
    expect(classifyError(thrown)).toBe("credential_in_answer");
  });

  it.each(["bearer_token", "aws_access_key", "telegram_bot_token"])("K1 패턴 이름과 무관하다: %s", (name) => {
    expect(classifyError(new CredentialDetectedError(name))).toBe("credential_in_answer");
  });

  it("K2 비슷한 글의 다른 오류는 이 종류가 아니다", () => {
    const text = "Credential pattern detected: invalid api key";
    expect(classifyError(Object.assign(new Error(text), { status: 401 }))).toBe("auth");
    expect(classifyError(new Error(text))).not.toBe("credential_in_answer");
  });
});
