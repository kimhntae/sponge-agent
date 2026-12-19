import { describe, it, expect } from "vitest";
import { parseSkillStatusInput } from "../../../src/contracts/skills/skill-tool-input.js";

describe("parseSkillStatusInput (T-1183)", () => {
  it("ST-10 이름이 없거나 다른 필드가 끼면 거절한다", () => {
    expect(parseSkillStatusInput({}).ok).toBe(false);
    expect(parseSkillStatusInput({ name: 3 }).ok).toBe(false);
    expect(parseSkillStatusInput({ name: "collect", command: "rm -rf /" }).ok).toBe(false);
  });

  it("ST-11 이름 하나면 통과한다", () => {
    const parsed = parseSkillStatusInput({ name: "collect" });
    expect(parsed.ok && parsed.value.name).toBe("collect");
  });
});
