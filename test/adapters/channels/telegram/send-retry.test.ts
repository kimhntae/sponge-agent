import { describe, it, expect } from "vitest";
import { HttpError, GrammyError } from "grammy";
import {
  classifySendFailure,
  shouldRetryWithoutParseMode,
  decideSendRetry,
  type SendFailure,
} from "../../../../src/adapters/channels/telegram/send-retry.js";

// 이 파일은 vi.mock("grammy")를 쓰지 않는다 — 실물 클래스로 구조적 판별이
// 실제 shape과 일치하는지 확인하기 위해서다 (A-05).

describe("classifySendFailure (WARN-01 / D2)", () => {
  describe("api_error — Telegram이 응답한 오류", () => {
    it("A-01: Markdown 파싱 실패(400) → api_error + errorCode", () => {
      expect(
        classifySendFailure({ error_code: 400, description: "can't parse entities" }),
      ).toEqual({ kind: "api_error", errorCode: 400 });
    });

    it("A-02: rate limit(429) → api_error + errorCode", () => {
      expect(classifySendFailure({ error_code: 429 })).toEqual({
        kind: "api_error",
        errorCode: 429,
      });
    });

    it("A-03: forbidden(403) → api_error + errorCode", () => {
      expect(classifySendFailure({ error_code: 403 })).toEqual({
        kind: "api_error",
        errorCode: 403,
      });
    });

    it("실물 GrammyError → api_error (구조적 판별이 실제 shape과 일치)", () => {
      const err = new GrammyError(
        "Call to 'sendMessage' failed!",
        { ok: false, error_code: 400, description: "Bad Request" },
        "sendMessage",
        {},
      );
      expect(classifySendFailure(err)).toEqual({ kind: "api_error", errorCode: 400 });
    });
  });

  describe("transport — 요청이 도달하지 못한 오류", () => {
    it("A-04: name이 HttpError인 객체 → transport", () => {
      const err = Object.assign(new Error("network down"), { name: "HttpError" });
      expect(classifySendFailure(err)).toEqual({ kind: "transport" });
    });

    it("A-05: 실물 HttpError → transport (구조적 판별이 실제 shape과 일치)", () => {
      const err = new HttpError("Network request failed", new Error("ECONNRESET"));
      expect(classifySendFailure(err)).toEqual({ kind: "transport" });
    });
  });

  describe("unknown — 판별 불가", () => {
    it("A-06: 일반 Error → unknown", () => {
      expect(classifySendFailure(new Error("boom"))).toEqual({ kind: "unknown" });
    });

    it("A-07: null·undefined → unknown (throw 없음)", () => {
      expect(classifySendFailure(null)).toEqual({ kind: "unknown" });
      expect(classifySendFailure(undefined)).toEqual({ kind: "unknown" });
    });

    it("A-08: 원시값 → unknown", () => {
      expect(classifySendFailure("string error")).toEqual({ kind: "unknown" });
      expect(classifySendFailure(42)).toEqual({ kind: "unknown" });
    });

    it("A-09: error_code가 문자열이면 api_error가 아니다 (엄격 판정)", () => {
      expect(classifySendFailure({ error_code: "400" })).toEqual({ kind: "unknown" });
    });

    it("빈 객체 → unknown", () => {
      expect(classifySendFailure({})).toEqual({ kind: "unknown" });
    });
  });
});

describe("shouldRetryWithoutParseMode (D2)", () => {
  it("A-10: transport는 재시도하지 않는다 — 파서에 닿지 않았으므로 무의미", () => {
    expect(shouldRetryWithoutParseMode("transport")).toBe(false);
  });

  it("A-11: api_error·unknown은 재시도한다 — Markdown 파싱 실패일 수 있음", () => {
    expect(shouldRetryWithoutParseMode("api_error")).toBe(true);
    expect(shouldRetryWithoutParseMode("unknown")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// retryAfterMs 추출 (2026-08-20)
//
// Telegram은 429 응답에 parameters.retry_after(초)로 정확한 대기 시간을 알려준다.
// 지수 백오프로 추측할 이유가 없다.
// ---------------------------------------------------------------------------

describe("classifySendFailure — retryAfterMs", () => {
  it("U-01: 429 + parameters.retry_after → ms로 변환해 담는다", () => {
    expect(
      classifySendFailure({ error_code: 429, parameters: { retry_after: 30 } }),
    ).toEqual({ kind: "api_error", errorCode: 429, retryAfterMs: 30_000 });
  });

  it("U-02: parameters가 없으면 retryAfterMs 필드 자체가 없다", () => {
    const result = classifySendFailure({ error_code: 429 });
    expect(result).toEqual({ kind: "api_error", errorCode: 429 });
    expect("retryAfterMs" in result).toBe(false);
  });

  it("U-03: 429가 아닌 실패에는 붙지 않는다 (기존 호출부 보호)", () => {
    const result = classifySendFailure({ error_code: 400, description: "can't parse entities" });
    expect(result).toEqual({ kind: "api_error", errorCode: 400 });
    expect("retryAfterMs" in result).toBe(false);
  });

  it("U-04: retry_after가 문자열이면 채택하지 않는다 (엄격 판정)", () => {
    const result = classifySendFailure({ error_code: 429, parameters: { retry_after: "30" } });
    expect("retryAfterMs" in result).toBe(false);
  });

  it("U-05: 음수·NaN·Infinity는 채택하지 않는다 — 예산 계산이 무너진다", () => {
    for (const bad of [-1, NaN, Infinity, -Infinity]) {
      const result = classifySendFailure({ error_code: 429, parameters: { retry_after: bad } });
      expect("retryAfterMs" in result).toBe(false);
    }
  });

  it("U-06: 실물 GrammyError(429 + parameters)에서도 추출된다", () => {
    const err = new GrammyError(
      "Call to 'sendMessage' failed!",
      { ok: false, error_code: 429, description: "Too Many Requests: retry after 5", parameters: { retry_after: 5 } },
      "sendMessage",
      {},
    );
    expect(classifySendFailure(err)).toEqual({
      kind: "api_error",
      errorCode: 429,
      retryAfterMs: 5_000,
    });
  });
});

// ---------------------------------------------------------------------------
// decideSendRetry — 정책
// ---------------------------------------------------------------------------

describe("decideSendRetry", () => {
  const BUDGET = { remainingBudgetMs: 12_000, attempt: 1 };
  const api = (errorCode: number, retryAfterMs?: number): SendFailure => ({
    kind: "api_error",
    errorCode,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });

  describe("분류별 판정", () => {
    it("P-01: transport는 재시도하지 않는다 (중복 전송 방지 — 기존 규칙)", () => {
      expect(decideSendRetry({ kind: "transport" }, BUDGET)).toEqual({
        action: "give_up", reason: "transport",
      });
    });

    it("P-02: 403은 fatal — 재시도해도 절대 성공하지 않는다", () => {
      expect(decideSendRetry(api(403), BUDGET)).toEqual({ action: "give_up", reason: "fatal" });
    });

    it("P-03: 429는 서버가 준 retry_after를 그대로 쓴다", () => {
      expect(decideSendRetry(api(429, 3_000), BUDGET)).toEqual({
        action: "retry_after", waitMs: 3_000,
      });
    });

    it("P-04/P-05: retry_after가 없으면 지수 백오프로 폴백한다", () => {
      expect(decideSendRetry(api(429), { ...BUDGET, attempt: 1 })).toEqual({
        action: "retry_after", waitMs: 1_000,
      });
      expect(decideSendRetry(api(429), { ...BUDGET, attempt: 2 })).toEqual({
        action: "retry_after", waitMs: 2_000,
      });
    });

    it("P-07: 5xx는 짧은 대기 후 재시도한다", () => {
      for (const code of [500, 502, 503]) {
        expect(decideSendRetry(api(code), BUDGET)).toEqual({
          action: "retry_after", waitMs: 500,
        });
      }
    });

    it("P-08: 5xx는 1회만 — 두 번째 실패는 일시적 오류가 아니다", () => {
      expect(decideSendRetry(api(503), { ...BUDGET, attempt: 2 })).toEqual({
        action: "give_up", reason: "attempts_exhausted",
      });
    });

    it("P-09: 400은 plain 재시도 — 기존 동작 유지", () => {
      expect(decideSendRetry(api(400), BUDGET)).toEqual({ action: "retry_plain" });
    });

    it("P-10: unknown도 plain 재시도 — Markdown 파싱 실패일 수 있다", () => {
      expect(decideSendRetry({ kind: "unknown" }, BUDGET)).toEqual({ action: "retry_plain" });
    });

    it("P-11: 기타 api_error도 plain 재시도", () => {
      expect(decideSendRetry(api(404), BUDGET)).toEqual({ action: "retry_plain" });
    });

    it("T-202: threadGone 실패는 첫 실패에서도 plain 재시도 없이 thread_gone 으로 포기한다", () => {
      const gone = { kind: "api_error" as const, errorCode: 400, threadGone: true as const };
      expect(decideSendRetry(gone, BUDGET)).toEqual({ action: "give_up", reason: "thread_gone" });
      expect(decideSendRetry(gone, { remainingBudgetMs: 0, attempt: 1 })).toEqual({ action: "give_up", reason: "thread_gone" });
    });

    it("T-202: threadGone 이 없는 400 은 영향 없이 plain 재시도", () => {
      expect(decideSendRetry({ kind: "api_error", errorCode: 400 }, BUDGET)).toEqual({ action: "retry_plain" });
    });

    it("P-11b: plain으로 보냈는데 또 실패하면 더 시도하지 않는다", () => {
      expect(decideSendRetry(api(400), { ...BUDGET, attempt: 2 })).toEqual({
        action: "give_up", reason: "attempts_exhausted",
      });
    });
  });

  describe("예산 (C-1 하드 제약)", () => {
    it("P-12: 필요한 대기가 예산을 넘으면 재시도하지 않는다", () => {
      // 30초를 기다리면 15초 파이프라인이 이미 응답을 폐기한 뒤다 —
      // 재시도가 성공해도 그 결과를 아무도 받지 못한다.
      expect(decideSendRetry(api(429, 30_000), BUDGET)).toEqual({
        action: "give_up", reason: "budget_exceeded",
      });
    });

    it("P-13: 예산 안이면 재시도한다", () => {
      expect(decideSendRetry(api(429, 3_000), { remainingBudgetMs: 12_000, attempt: 1 })).toEqual({
        action: "retry_after", waitMs: 3_000,
      });
    });

    it("P-14: 예산이 줄면 같은 대기도 거부된다", () => {
      expect(decideSendRetry(api(429, 3_000), { remainingBudgetMs: 2_000, attempt: 1 })).toEqual({
        action: "give_up", reason: "budget_exceeded",
      });
    });

    it("P-15: 5xx의 짧은 대기도 예산 판정을 받는다", () => {
      expect(decideSendRetry(api(503), { remainingBudgetMs: 300, attempt: 1 })).toEqual({
        action: "give_up", reason: "budget_exceeded",
      });
    });

    it("P-16: 대기 없는 retry_plain은 예산 0에서도 허용된다", () => {
      // 시간을 쓰지 않으므로 막을 이유가 없다 — 예산 판정은 대기가 있는 분기에만 적용된다.
      expect(decideSendRetry(api(400), { remainingBudgetMs: 0, attempt: 1 })).toEqual({
        action: "retry_plain",
      });
    });

    it("P-17: 예산이 음수면 대기가 필요한 모든 분기가 막힌다", () => {
      expect(decideSendRetry(api(429, 1_000), { remainingBudgetMs: -5_000, attempt: 1 })).toEqual({
        action: "give_up", reason: "budget_exceeded",
      });
      expect(decideSendRetry(api(503), { remainingBudgetMs: -1, attempt: 1 })).toEqual({
        action: "give_up", reason: "budget_exceeded",
      });
    });
  });

  describe("시도 상한 · 순수성", () => {
    it("P-18: 시도 상한에 닿으면 분류와 무관하게 포기한다", () => {
      for (const failure of [api(429, 100), api(400), api(503), { kind: "unknown" } as SendFailure]) {
        expect(decideSendRetry(failure, { remainingBudgetMs: 12_000, attempt: 3 })).toEqual({
          action: "give_up", reason: "attempts_exhausted",
        });
      }
    });

    it("P-19: attempt가 0·음수여도 예외 없이 판정한다", () => {
      expect(() => decideSendRetry(api(429), { remainingBudgetMs: 12_000, attempt: 0 })).not.toThrow();
      expect(() => decideSendRetry(api(429), { remainingBudgetMs: 12_000, attempt: -1 })).not.toThrow();
    });

    it("P-20: 어떤 입력에도 던지지 않는다", () => {
      const failures: SendFailure[] = [
        { kind: "transport" }, { kind: "unknown" },
        api(400), api(403), api(429), api(500), api(999),
      ];
      for (const f of failures) {
        for (const budget of [-1, 0, 100, 999_999]) {
          for (const attempt of [-1, 0, 1, 2, 3, 99]) {
            expect(() => decideSendRetry(f, { remainingBudgetMs: budget, attempt })).not.toThrow();
          }
        }
      }
    });

    it("P-21: 순수 — 시계를 읽지 않으므로 Date.now를 바꿔도 결과가 같다", () => {
      const input = api(429, 3_000);
      const ctx = { remainingBudgetMs: 12_000, attempt: 1 };
      const first = decideSendRetry(input, ctx);

      const realNow = Date.now;
      Date.now = () => 0;
      const second = decideSendRetry(input, ctx);
      Date.now = () => 9_999_999_999;
      const third = decideSendRetry(input, ctx);
      Date.now = realNow;

      expect(second).toEqual(first);
      expect(third).toEqual(first);
    });
  });
});

// ---------------------------------------------------------------------------
// notModified — 편집 내용이 기존 메시지와 같다 (2026-09-28)
//
// 요청이 원하던 화면 상태는 이미 있으므로 호출부는 성공으로 본다. 출처(kind)는 그대로다.
// ---------------------------------------------------------------------------

describe("classifySendFailure — notModified", () => {
  const MARKER =
    "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message";

  it("N-01: 400 + message is not modified → api_error + notModified", () => {
    expect(classifySendFailure({ error_code: 400, description: MARKER })).toEqual({
      kind: "api_error",
      errorCode: 400,
      notModified: true,
    });
  });

  it("N-02: 400이 아니거나 문구가 없으면 필드 자체가 없다 (kind는 기존과 같다)", () => {
    const cases = [
      { error_code: 403, description: MARKER },
      { error_code: 429, description: MARKER },
      { error_code: 400 },
      { error_code: 400, description: "Bad Request" },
      { error_code: 400, description: "Bad Request: can't parse entities" },
    ];
    for (const err of cases) {
      const result = classifySendFailure(err);
      expect(result.kind).toBe("api_error");
      expect("notModified" in result).toBe(false);
    }
  });

  it("N-03: 실물 GrammyError의 description도 판별한다", () => {
    const err = new GrammyError(
      "Call to 'editMessageText' failed!",
      { ok: false, error_code: 400, description: MARKER },
      "editMessageText",
      {},
    );
    expect(classifySendFailure(err).notModified).toBe(true);
  });
});

// threadGone — 보내려던 토픽이 지워졌다 (T-164, 2026-10-23 실측)
// ---------------------------------------------------------------------------

describe("classifySendFailure — threadGone (T-164)", () => {
  const GONE = "Bad Request: message thread not found";

  it("R1 400 + message thread not found → api_error + threadGone", () => {
    expect(classifySendFailure({ error_code: 400, description: GONE })).toEqual({
      kind: "api_error",
      errorCode: 400,
      threadGone: true,
    });
    const real = new GrammyError("Call to 'sendMessage' failed!", { ok: false, error_code: 400, description: GONE }, "sendMessage", {});
    expect(classifySendFailure(real).threadGone).toBe(true);
  });

  it("R2 parse 실패 400 은 threadGone 이 아니고 parse_mode 없이 재시도 대상 그대로", () => {
    const parse = { error_code: 400, description: "Bad Request: can't parse entities: unexpected end tag" };
    const result = classifySendFailure(parse);
    expect("threadGone" in result).toBe(false);
    expect(result).toEqual({ kind: "api_error", errorCode: 400 });
    expect(shouldRetryWithoutParseMode(result.kind)).toBe(true);
  });

  it("R3 429·500·403·네트워크 오류는 threadGone 이 아니다", () => {
    for (const err of [
      { error_code: 429, description: GONE, parameters: { retry_after: 1 } },
      { error_code: 500, description: GONE },
      { error_code: 403, description: "Forbidden: bot was blocked by the user" },
      new HttpError("Network request failed", new Error("ECONNRESET")),
    ]) {
      expect("threadGone" in classifySendFailure(err)).toBe(false);
    }
  });
});

describe("decideSendRetry — 서식 없이 보낸 요청 (T-2014)", () => {
  it("T-2014 D8 D9 뺄 서식이 없으면 보통 글 재전송은 없고, 기다렸다 다시 보내는 재시도는 그대로다", () => {
    const ctx = { remainingBudgetMs: 10_000, attempt: 1, alreadyPlain: true };
    expect(decideSendRetry({ kind: "api_error", errorCode: 400 }, ctx)).toEqual({ action: "give_up", reason: "attempts_exhausted" });
    expect(decideSendRetry({ kind: "unknown" }, ctx)).toEqual({ action: "give_up", reason: "attempts_exhausted" });
    expect(decideSendRetry({ kind: "api_error", errorCode: 429, retryAfterMs: 5 }, ctx)).toEqual({ action: "retry_after", waitMs: 5 });
    expect(decideSendRetry({ kind: "api_error", errorCode: 503 }, ctx)).toMatchObject({ action: "retry_after" });
  });
});
