// T-2119 — 업체가 오류 글에 되돌려 준 키를 지운다. 오류의 클래스와 status 는 분류가 읽으므로 그대로여야 한다.
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { withoutKeyEcho } from "../../../../src/adapters/providers/_common/key-echo.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const KEY = "hello";

/** Everything an error could put in a log: the fields JSON leaves out of an Error are added by hand. */
function logged(error: Error): string {
  const logger = new InMemoryStructuredLogger();
  const cause = error.cause as Error | undefined;
  const fields: unknown = JSON.parse(JSON.stringify({ ...error, message: error.message, stack: error.stack, cause: cause?.message }));
  logger.error("test.error", { error: fields });
  return JSON.stringify(logger.snapshot());
}

describe("withoutKeyEcho (T-2119)", () => {
  it("K1 나온 자리마다 모두 바꾼다", () => {
    const error = new Error(`Incorrect API key provided: ${KEY}. (${KEY})`);
    expect(withoutKeyEcho(error, KEY)).toBe(error);
    expect(error.message).toBe("Incorrect API key provided: ***. (***)");
  });

  it.each([
    ["OpenAI", () => new OpenAI.AuthenticationError(401, { message: `bad key ${KEY}`, code: "invalid_api_key" }, undefined, new Headers())],
    ["Anthropic", () => new Anthropic.AuthenticationError(401, { error: { type: "authentication_error", message: `bad key ${KEY}` } }, undefined, new Headers())],
  ] as const)("K2·K3 %s SDK 오류는 클래스·status·분류가 그대로이고 키는 어디에도 없다", (_name, make) => {
    const before = make();
    expect(logged(before)).toContain(KEY);
    const error = make();
    withoutKeyEcho(error, KEY);
    expect(error.constructor).toBe(before.constructor);
    expect(error.status).toBe(401);
    expect(classifyError(error)).toBe(classifyError(before));
    expect(logged(error)).not.toContain(KEY);
  });

  it("K3 cause 의 글과 stack 에서도 지우고, 도는 cause 사슬에서 끝난다", () => {
    const inner: Error = new Error(`inner ${KEY}`);
    const error = new Error(`outer ${KEY}`, { cause: inner });
    inner.cause = error;
    withoutKeyEcho(error, KEY);
    expect(`${error.message}${error.stack}${inner.message}${inner.stack}`).not.toContain(KEY);
  });

  it("K4 키는 글자 그대로만 찾는다", () => {
    const error = new Error("a.b*c$& aXbbc");
    withoutKeyEcho(error, "a.b*c$&");
    expect(error.message).toBe("*** aXbbc");
  });

  it("K5 키가 비었거나, 글에 없거나, 오류가 아닌 값이거나, 고칠 수 없는 오류면 그대로 두고 던지지 않는다", () => {
    for (const key of ["", undefined, "absent-key"]) {
      const error = new Error("some text");
      withoutKeyEcho(error, key);
      expect(error.message).toBe("some text");
    }
    for (const value of [KEY, null, undefined, 1]) expect(withoutKeyEcho(value, KEY)).toBe(value);
    expect(() => withoutKeyEcho(Object.freeze(new Error(KEY)), KEY)).not.toThrow();
  });
});
