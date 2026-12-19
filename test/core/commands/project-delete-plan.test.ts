/**
 * T-1240 — `/project delete` 의 다음 단계를 채널과 무관하게 정하는 순수 함수. Telegram 과 CLI 가 같이 쓴다.
 */
import { describe, expect, it } from "vitest";
import { planProjectDelete } from "../../../src/core/commands/project-delete-plan.js";

const row = (name: string, deletable: boolean) => ({ name, deletable });

describe("planProjectDelete (T-1240)", () => {
  it("P1 비대화형 + 이름 → 서비스로", () => {
    expect(planProjectDelete({ name: "a", interactive: false, rows: undefined })).toEqual({ kind: "done", name: "a" });
  });

  it("P2 비대화형 + 이름 없음 → 서비스로(사용법 답)", () => {
    expect(planProjectDelete({ name: undefined, interactive: false, rows: undefined })).toEqual({ kind: "done", name: undefined });
  });

  it("P3 대화형 + 지울 수 있는 이름 → 확인", () => {
    expect(planProjectDelete({ name: "a", interactive: true, rows: [row("a", true)] })).toEqual({ kind: "confirm", name: "a" });
  });

  it("P4 대화형 + 행을 못 읽음 → 묻지 않고 지우지 않도록 확인", () => {
    expect(planProjectDelete({ name: "a", interactive: true, rows: undefined })).toEqual({ kind: "confirm", name: "a" });
  });

  it("P5 대화형 + 지울 수 없는 이름 → 서비스로", () => {
    expect(planProjectDelete({ name: "a", interactive: true, rows: [row("a", false)] })).toEqual({ kind: "done", name: "a" });
  });

  it("P6 대화형 + 목록에 없는 이름 → 서비스로(거절 문구는 서비스가)", () => {
    expect(planProjectDelete({ name: "a", interactive: true, rows: [row("b", true)] })).toEqual({ kind: "done", name: "a" });
  });

  it("P7 대화형 + 이름 없음 → 지울 수 있는 행만 순서대로 후보, 입력은 그대로", () => {
    const rows = [row("a", true), row("b", false), row("c", true)];
    const before = structuredClone(rows);
    expect(planProjectDelete({ name: undefined, interactive: true, rows })).toEqual({ kind: "pick", candidates: [row("a", true), row("c", true)] });
    expect(rows).toEqual(before);
  });

  it("P8 대화형 + 지울 수 있는 행 0 → 빈 후보", () => {
    expect(planProjectDelete({ name: undefined, interactive: true, rows: [row("b", false)] })).toEqual({ kind: "pick", candidates: [] });
    expect(planProjectDelete({ name: undefined, interactive: true, rows: [] })).toEqual({ kind: "pick", candidates: [] });
  });
});
