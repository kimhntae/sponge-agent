/**
 * 프로젝트 도구 입력 계약(T-818) — 모델 인자는 외부 입력이라 계약에서 걸러진다. 모르는 칸은 버리지 않고 거부한다.
 */
import { describe, expect, it } from "vitest";
import {
  parseProjectCreateInput,
  parseProjectDeleteInput,
  parseProjectListInput,
} from "../../../src/contracts/projects/project-admin.js";

describe("PRJ-IN project_create 입력", () => {
  it.each([[{ name: "stocks" }], [{ name: "stocks", purpose: "주식 메모" }]])("통과: %j", (input) => {
    const parsed = parseProjectCreateInput(input);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(input);
  });

  it.each([
    ["name 누락", {}],
    ["name 이 숫자", { name: 1 }],
    ["name 이 빈 문자열", { name: "" }],
    ["모르는 칸", { name: "a", tone: "x" }],
    ["purpose 가 숫자", { name: "a", purpose: 2 }],
    ["객체가 아님", "stocks"],
    ["undefined", undefined],
  ])("거부: %s", (_label, input) => {
    expect(parseProjectCreateInput(input).ok).toBe(false);
  });
});

describe("PRJ-IN project_delete 입력", () => {
  it("통과: name 하나", () => {
    expect(parseProjectDeleteInput({ name: "old" })).toEqual({ ok: true, value: { name: "old" } });
  });

  it.each([
    ["name 누락", {}],
    ["name 이 숫자", { name: 1 }],
    ["name 이 빈 문자열", { name: "" }],
    ["모르는 칸", { name: "a", force: true }],
  ])("거부: %s", (_label, input) => {
    expect(parseProjectDeleteInput(input).ok).toBe(false);
  });
});

describe("PRJ-IN project_list 입력", () => {
  it.each([[undefined], [{}]])("인자 없음·빈 객체 통과: %j", (input) => {
    expect(parseProjectListInput(input).ok).toBe(true);
  });

  it("인자가 있으면 거부", () => {
    expect(parseProjectListInput({ all: true }).ok).toBe(false);
  });
});
