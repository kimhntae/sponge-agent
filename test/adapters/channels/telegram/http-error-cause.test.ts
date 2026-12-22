/**
 * httpErrorCause — 연결 실패에서 로그에 남겨도 되는 두 칸(이름·코드)만 꺼낸다 (T-2138).
 *
 * 안쪽 오류의 문구·스택·cause 에는 봇 토큰이 든 주소가 있다. 토큰은 가짜 글자다.
 */
import { HttpError } from "grammy";
import { describe, expect, it } from "vitest";
import { httpErrorCause } from "../../../../src/adapters/channels/telegram/http-error-cause.js";
import { FAKE_TOKEN } from "../../../helpers/fake-telegram-api.js";

const URL_WITH_TOKEN = `https://api.telegram.org/bot${FAKE_TOKEN}/getUpdates`;
const httpError = (inner: unknown) => new HttpError("Network request for 'getUpdates' failed!", inner as Error);

describe("httpErrorCause", () => {
  it("안쪽 오류의 이름과 코드를 꺼낸다", () => {
    expect(httpErrorCause(httpError({ name: "FetchError", code: "ECONNRESET" }))).toEqual({ causeName: "FetchError", causeCode: "ECONNRESET" });
  });

  it("코드가 없는 중단(AbortError)은 이름만 있다", () => {
    expect(httpErrorCause(httpError({ name: "AbortError" }))).toStrictEqual({ causeName: "AbortError" });
  });

  it.each<[string, unknown]>([
    ["이름이 다른 오류", { name: "Error", error: { name: "FetchError", code: "ECONNRESET" } }],
    ["서버가 답한 오류", { name: "GrammyError", error_code: 409, description: "Conflict" }],
    ["일반 Error", new Error("x")],
    ["문자열", "HttpError"],
    ["숫자", 1],
    ["null", null],
    ["undefined", undefined],
  ])("HttpError 가 아니면 빈 값이다 — %s", (_name, err) => {
    expect(httpErrorCause(err)).toStrictEqual({});
  });

  it.each([undefined, null, "ECONNRESET", 7])("안쪽이 객체가 아니면 빈 값이다 — %s", (inner) => {
    expect(httpErrorCause(httpError(inner))).toStrictEqual({});
    expect(httpErrorCause({ name: "HttpError" })).toStrictEqual({});
  });

  it.each([7, { a: 1 }, ["x"], null, undefined])("문자열이 아닌 값은 그 칸만 빠진다 — %s", (value) => {
    expect(httpErrorCause(httpError({ name: value, code: "ENOTFOUND" }))).toStrictEqual({ causeCode: "ENOTFOUND" });
    expect(httpErrorCause(httpError({ name: "FetchError", code: value }))).toStrictEqual({ causeName: "FetchError" });
  });

  it("문구·스택·cause·주소에 토큰이 있어도 두 칸에는 없다", () => {
    const inner = Object.assign(new Error(`request to ${URL_WITH_TOKEN} failed`, { cause: new Error(URL_WITH_TOKEN) }), {
      name: "FetchError",
      code: "ETIMEDOUT",
      url: URL_WITH_TOKEN,
      config: { url: URL_WITH_TOKEN },
    });
    const outer = Object.assign(httpError(inner), { message: URL_WITH_TOKEN, stack: URL_WITH_TOKEN });
    expect(httpErrorCause(outer)).toStrictEqual({ causeName: "FetchError", causeCode: "ETIMEDOUT" });
  });

  it("읽을 때 던지는 칸이나 순환 참조가 있어도 던지지 않는다", () => {
    const throwing = { name: "HttpError", get error(): unknown { throw new Error(URL_WITH_TOKEN); } };
    expect(httpErrorCause(throwing)).toStrictEqual({});
    const circular: Record<string, unknown> = { name: "FetchError", code: "EPIPE" };
    circular["cause"] = circular;
    expect(httpErrorCause(httpError(circular))).toStrictEqual({ causeName: "FetchError", causeCode: "EPIPE" });
  });

  it("같은 입력이면 같은 결과이고 입력을 바꾸지 않는다", () => {
    const inner = Object.freeze({ name: "FetchError", code: "ECONNRESET" });
    const err = Object.freeze({ name: "HttpError", error: inner });
    expect(httpErrorCause(err)).toEqual(httpErrorCause(err));
    expect(err).toEqual({ name: "HttpError", error: { name: "FetchError", code: "ECONNRESET" } });
  });
});
