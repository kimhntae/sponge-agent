/**
 * T-2213 CS — 막 띄운 Chrome 을 기다리는 시간의 원본. Gateway 의 기동 대기와 CLI 의 `/browser login` 답 대기가 함께 쓴다.
 */
import { describe, expect, it } from "vitest";
import { CHROME_PORT_QUESTION_MS, CHROME_PORT_QUESTIONS, CHROME_START_WAIT_MS } from "../../../src/core/browser/chrome-start.js";

describe("Chrome 기동 대기 (T-2213)", () => {
  it("CS-1 한 번에 15초씩 네 번, 모두 60초", () => {
    expect(CHROME_PORT_QUESTION_MS).toBe(15_000);
    expect(CHROME_PORT_QUESTIONS).toBe(4);
    expect(CHROME_START_WAIT_MS).toBe(60_000);
  });
});
