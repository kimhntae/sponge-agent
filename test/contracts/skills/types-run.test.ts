import { describe, it, expect } from "vitest";
import * as types from "../../../src/contracts/skills/types.js";
import { isSkillMetadata } from "../../../src/contracts/skills/types.js";

const meta = (sponge: Record<string, unknown>) => ({ sponge });

describe("sponge 스키마 — 옛 run·files·exec 칸은 선언하지 않는다 (T-081 → T-1161 → T-1731)", () => {
  it("LR-C01 스키마는 옛 run·files·exec 를 모른다", () => {
    expect(isSkillMetadata(meta({ run: "x" }))).toBe(false);
    expect(isSkillMetadata(meta({ files: ["/a"] }))).toBe(false);
    expect(isSkillMetadata(meta({ run: "x", files: ["/a"] }))).toBe(false);
    expect(isSkillMetadata(meta({ requires: { bins: ["gh"] } }))).toBe(true);
    expect(isSkillMetadata(meta({ exec: [{ id: "fetch", run: "curl x" }] }))).toBe(false);
    expect(types).not.toHaveProperty("SkillRunFilesSchema");
  });

  it("SR1-F09 sponge 안의 모르는 키는 거부 (additionalProperties:false 유지)", () => {
    expect(isSkillMetadata(meta({ run: "echo", extra: 1 }))).toBe(false);
  });

});
