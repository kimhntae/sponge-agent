import { describe, expect, it } from "vitest";
import { resolveMaintenanceModel } from "../../../src/core/models/maintenance-model.js";

describe("resolveMaintenanceModel (T-1536)", () => {
  const profile = { model: "m-default" };

  it("MM-1 설정한 유지보수 모델이 있으면 그것을 쓴다", () => {
    expect(resolveMaintenanceModel({ projects: { maintenanceModel: "claude-haiku" } }, profile)).toBe("claude-haiku");
  });

  it.each([
    ["MM-2 숫자", { projects: { maintenanceModel: 42 } }],
    ["MM-3 빈 문자열", { projects: { maintenanceModel: "" } }],
    ["MM-4 설정 없음", {}],
    ["MM-4 빈 projects", { projects: {} }],
    ["MM-4 객체가 아닌 projects", { projects: "x" }],
  ])("%s 이면 기본 프로필의 모델이다", (_name, config) => {
    expect(resolveMaintenanceModel(config, profile)).toBe("m-default");
  });
});
