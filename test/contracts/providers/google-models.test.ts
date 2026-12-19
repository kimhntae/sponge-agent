/**
 * Google `ListModels` 응답 계약 (T-1547) — gemini 실시간 모델 목록이 `as` 로 읽던 외부 응답.
 */
import { describe, expect, it } from "vitest";
import { parseGoogleListModels } from "../../../src/contracts/providers/google-models.js";

describe("parseGoogleListModels", () => {
  it("G1 읽는 칸이 맞으면 통과, 모르는 칸은 남는다", () => {
    const raw = {
      models: [{ name: "models/gemini-x", inputTokenLimit: 1, supportedGenerationMethods: ["generateContent"], extra: true }],
      nextPageToken: "t",
    };
    expect(parseGoogleListModels(raw).ok).toBe(true);
  });

  it("G2 models 가 없어도 통과", () => {
    expect(parseGoogleListModels({})).toEqual({ ok: true, value: {} });
  });

  it.each([[{ models: [{}] }], [{ models: "x" }], [null]])("G3 모양이 다르면 거부 — %j", (raw) => {
    expect(parseGoogleListModels(raw).ok).toBe(false);
  });

  it("G4 inputTokenLimit 이 숫자가 아니면 거부", () => {
    expect(parseGoogleListModels({ models: [{ name: "models/gemini-x", inputTokenLimit: "1" }] }).ok).toBe(false);
  });
});
