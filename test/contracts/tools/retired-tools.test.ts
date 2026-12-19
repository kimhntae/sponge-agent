/**
 * T-1201 — 없어진 도구 목록의 첫 항목과, 항목마다 두 언어의 대신 쓸 문구가 있다.
 */
import { describe, expect, it } from "vitest";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import { RETIRED_TOOLS } from "../../../src/contracts/tools/retired-tools.js";

describe("T-1201 RETIRED_TOOLS", () => {
  it("C2 skill_run(2026-11-09, T-1179) 이 있고 날짜 형식이 맞다", () => {
    expect(RETIRED_TOOLS).toContainEqual({ name: "skill_run", retiredOn: "2026-11-09", retiredBy: "T-1179" });
    for (const tool of RETIRED_TOOLS) {
      expect(tool.retiredOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(tool.retiredBy).toMatch(/^T-\d+$/);
    }
  });

  it("C2 항목마다 ko·en 대신 쓸 문구가 비어 있지 않다 — en 의 skill_run 문구는 skill_view·bash 를 말한다", () => {
    for (const tool of RETIRED_TOOLS) {
      for (const locale of ["ko", "en"] as const) {
        expect(CATALOGS[locale].sponge.doctor.replacements[tool.name].trim(), `${locale}/${tool.name}`).not.toBe("");
      }
    }
    expect(CATALOGS.en.sponge.doctor.replacements.skill_run).toMatch(/skill_view/);
    expect(CATALOGS.en.sponge.doctor.replacements.skill_run).toMatch(/bash/);
  });
});
