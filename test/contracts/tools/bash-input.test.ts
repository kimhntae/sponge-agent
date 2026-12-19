/**
 * bash 입력 계약 — 광고·깔때기·본문이 함께 쓰는 TypeBox 스키마 (T-1258 §5 B1~B3).
 */
import { describe, expect, it } from "vitest";
import { BashInputSchema, parseBashInput } from "../../../src/contracts/tools/bash-input.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";

describe("BashInputSchema", () => {
  it("B1 필드 설명은 MODEL_COPY 의 bash 필드 문구 그대로", () => {
    expect(BashInputSchema.properties.command.description).toBe(MODEL_COPY.fields.bash.command);
    expect(BashInputSchema.properties.timeout.description).toBe(MODEL_COPY.fields.bash.timeout);
    expect(BashInputSchema.required).toEqual(["command"]);
  });

  it("B1 맞는 입력은 타입 객체로 통과", () => {
    expect(parseBashInput({ command: "ls" })).toEqual({ ok: true, value: { command: "ls" } });
    expect(parseBashInput({ command: "ls", timeout: 5 })).toEqual({ ok: true, value: { command: "ls", timeout: 5 } });
  });

  it.each([
    [{ command: 1 }, "/command"],
    [{}, "/command"],
    [{ command: "ls", timeout: "5" }, "/timeout"],
  ])("B2 %j → 실패, issues 에 %s", (input, path) => {
    const parsed = parseBashInput(input);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.map((i) => i.path)).toContain(path);
  });

  it("B3 여분 필드는 거부하지 않는다 — additionalProperties 없음", () => {
    expect(parseBashInput({ command: "ls", extra: 1 }).ok).toBe(true);
    expect("additionalProperties" in BashInputSchema).toBe(false);
  });
});
