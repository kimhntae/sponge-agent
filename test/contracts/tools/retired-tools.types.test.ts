/**
 * T-1201 C1 — 대신 쓸 문구가 카탈로그에 없는 이름은 목록 항목이 될 수 없다(타입 검사가 막는다).
 * 이 파일의 판정은 `pnpm typecheck` 다 — 아래 `@ts-expect-error` 줄이 타입 오류가 아니면 typecheck 가 실패한다.
 */
import { describe, it } from "vitest";
import type { RetiredTool } from "../../../src/contracts/tools/retired-tools.js";

describe("T-1201 RetiredTool 이름은 문구 키로 묶인다", () => {
  it("C1 문구 없는 이름은 타입 오류, skill_run 은 통과", () => {
    // @ts-expect-error — no replacement sentence for this name in the catalogs.
    const missing: RetiredTool = { name: "no_such_tool", retiredOn: "2026-01-01", retiredBy: "T-1" };
    const known: RetiredTool = { name: "skill_run", retiredOn: "2026-11-09", retiredBy: "T-1179" };
    void [missing, known];
  });
});
