/**
 * T-155 P01·P02 — `models.list` params: `refreshLocal` is an optional boolean; no params at all stays valid
 * (an older client), and unknown keys are ignored (D9).
 */
import { describe, expect, it } from "vitest";
import { parseModelsListParams } from "../../../src/contracts/gateway/params.js";

describe("parseModelsListParams", () => {
  it("T-155 P01 undefined·{}·{refreshLocal:true|false} 는 모두 통과하고 refreshLocal 을 true 일 때만 켠다", () => {
    expect(parseModelsListParams(undefined)).toEqual({ ok: true, value: { refreshLocal: false } });
    expect(parseModelsListParams({})).toEqual({ ok: true, value: { refreshLocal: false } });
    expect(parseModelsListParams({ refreshLocal: true })).toEqual({ ok: true, value: { refreshLocal: true } });
    expect(parseModelsListParams({ refreshLocal: false })).toEqual({ ok: true, value: { refreshLocal: false } });
  });

  it("T-155 P01 D9 모르는 키는 무시한다", () => {
    expect(parseModelsListParams({ future: 1 })).toEqual({ ok: true, value: { refreshLocal: false } });
    expect(parseModelsListParams({ refreshLocal: true, future: "x" })).toEqual({ ok: true, value: { refreshLocal: true } });
  });

  it.each([["true"], [1], [null]])("T-155 P02 refreshLocal=%j 는 거부한다", (value) => {
    expect(parseModelsListParams({ refreshLocal: value }).ok).toBe(false);
  });
});
