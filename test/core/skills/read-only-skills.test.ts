/**
 * T-287 — 관리 목록(CLI `/skills list`·Telegram `/skills`)이 읽기 전용으로 보일 카탈로그 항목을 고르는 규칙.
 */
import { describe, expect, it } from "vitest";
import { readOnlySkills } from "../../../src/core/skills/read-only-skills.js";

describe("readOnlySkills (T-287)", () => {
  it("SL-04 공용·번들만 순서대로 — 프로젝트 항목은 빠진다", () => {
    const catalog = [
      { name: "a", source: "project" },
      { name: "b", source: "user" },
      { name: "c", source: "bundled" },
      { name: "d", source: "project" },
      { name: "e", source: "user" },
    ];
    expect(readOnlySkills(catalog)).toEqual([
      { name: "b", source: "user" },
      { name: "c", source: "bundled" },
      { name: "e", source: "user" },
    ]);
  });

  it("SL-05 빈 카탈로그·전부 프로젝트면 빈 배열", () => {
    expect(readOnlySkills([])).toEqual([]);
    expect(readOnlySkills([{ name: "a", source: "project" }])).toEqual([]);
  });

  it("SL-06 층을 모르는 항목(source 없음·엉뚱한 값)은 읽기 전용으로 넣지 않는다", () => {
    expect(readOnlySkills([{ name: "old" }, { name: "weird", source: "shared" }, { name: "s", source: "user" }])).toEqual([
      { name: "s", source: "user" },
    ]);
  });

  it("SL-07 입력을 바꾸지 않는다", () => {
    const catalog = [
      { name: "a", source: "project" },
      { name: "b", source: "bundled" },
    ];
    const copy = structuredClone(catalog);
    readOnlySkills(catalog);
    expect(catalog).toEqual(copy);
  });
});
